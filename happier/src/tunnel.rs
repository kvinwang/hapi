// Tunnel data transport
//
// Three modes, in order of preference:
//
// 1. Pool WS (best): Runner pre-establishes an idle WebSocket to the hub.
//    When a tunnel is created, the hub assigns the idle WS immediately —
//    zero additional handshake latency. Binary frames, no encoding overhead.
//
// 2. Per-tunnel WS: Runner opens a new WebSocket per tunnel after TCP connect.
//    Still binary, but adds ~200-400ms for the WS handshake. Used when the
//    hub doesn't advertise wsPool capability (old hub).
//
// 3. Socket.IO fallback: Base64-encoded data over Socket.IO events.
//    +33% bandwidth overhead, higher latency. Used when all WS paths fail.
//
// Pool WS lifecycle:
//   Runner connect → Hub sends hub:hello { wsPool: true }
//   → Runner opens WS to /tunnel/pool (with ping keepalive every 20s)
//   → Hub stores in idle pool
//   → tunnel:ready arrives → Hub sends {"assign":"<tunnelId>"} on the WS
//   → Runner wires WS ↔ stream, immediately opens a replacement idle WS
//
// Architecture: connection type (TCP, built-in SSH) is decoupled from
// relay transport (pool WS, per-tunnel WS, Socket.IO). `handle_tunnel_open`
// produces a `(read_half, write_half)` stream pair, then `setup_relay`
// wires the appropriate transport.

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use std::collections::HashMap;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::{timeout, Duration};
use tokio_tungstenite::{connect_async, tungstenite::Message};

use crate::connection::SocketEvent;
use crate::socket::SocketClient;

/// How long to wait for the initial pool WS connection to the hub.
const POOL_WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Ping interval for idle pool WS to prevent server-side idle timeout.
const POOL_WS_PING_INTERVAL: Duration = Duration::from_secs(20);
/// Max silence on an idle pool WS before treating it as half-open.
const POOL_WS_READ_TIMEOUT: Duration = Duration::from_secs(45);
/// How long to wait for pool WS assignment before falling back to Socket.IO.
const POOL_WS_ASSIGN_TIMEOUT: Duration = Duration::from_secs(5);
/// Maximum backoff for pool WS reconnection attempts.
const POOL_WS_MAX_BACKOFF: Duration = Duration::from_secs(30);
/// How long to wait for a per-tunnel WS upgrade (non-pool mode).
const PER_TUNNEL_WS_TIMEOUT: Duration = Duration::from_secs(3);
/// Ping interval for active tunnel WS to detect half-open connections.
const TUNNEL_WS_PING_INTERVAL: Duration = Duration::from_secs(20);
/// Max silence on a tunnel WS before treating it as half-open.
const TUNNEL_WS_READ_TIMEOUT: Duration = Duration::from_secs(60);

type WsSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct TunnelHandle {
    /// Send decoded bytes to the write task.
    write_tx: mpsc::Sender<Vec<u8>>,
    /// All spawned tasks for this tunnel (aborted on drop).
    tasks: Vec<JoinHandle<()>>,
    /// True if WebSocket binary transport is active (skip Socket.IO data).
    has_ws: bool,
    /// Held until pool WS is assigned or timeout triggers Socket.IO fallback.
    pending_read: Option<Box<dyn AsyncRead + Unpin + Send>>,
}

impl Drop for TunnelHandle {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

/// Internal event for pool WS assignment from hub.
enum PoolEvent {
    Assigned {
        tunnel_id: String,
        ws: WsSocket,
    },
    /// Pool WS assignment timed out — fall back to Socket.IO for read.
    Timeout { tunnel_id: String },
}

/// Pending pool WS assignment that arrived before the tunnel was created.
struct PendingPoolAssignment {
    ws: WsSocket,
}

/// Stream pair produced by the connection step (TCP or built-in SSH).
struct StreamPair {
    read_half: Box<dyn AsyncRead + Unpin + Send>,
    write_half: Box<dyn AsyncWrite + Unpin + Send>,
    /// Extra background tasks to keep alive (e.g. SSH server).
    background_tasks: Vec<JoinHandle<()>>,
}

pub async fn run(
    mut event_rx: mpsc::Receiver<SocketEvent>,
    client: SocketClient,
    machine_id: String,
    api_url: String,
    mut token: String,
    data_dir: String,
) {
    let mut tunnels: HashMap<String, TunnelHandle> = HashMap::new();
    let mut pool_active = false;
    let (pool_tx, mut pool_rx) = mpsc::channel::<PoolEvent>(16);
    let mut pool_task: Option<JoinHandle<()>> = None;
    let mut pending_pool: HashMap<String, PendingPoolAssignment> = HashMap::new();

    loop {
        tokio::select! {
            event = event_rx.recv() => {
                let Some(event) = event else { break };
                match event {
                    SocketEvent::TunnelOpen {
                        tunnel_id,
                        host,
                        port,
                    } => {
                        let target_host = host.as_deref().unwrap_or("127.0.0.1");
                        log::info!("Tunnel open: {} -> {}:{}", tunnel_id, target_host, port);
                        handle_tunnel_open()
                            .tunnels(&mut tunnels)
                            .client(&client)
                            .tunnel_id(tunnel_id)
                            .host(target_host)
                            .port(port)
                            .api_url(&api_url)
                            .token(&token)
                            .pool_active(pool_active)
                            .pool_tx(&pool_tx)
                            .pending_pool(&mut pending_pool)
                            .data_dir(&data_dir)
                            .call()
                            .await;
                    }
                    SocketEvent::TunnelData { tunnel_id, data } => {
                        if let Some(handle) = tunnels.get(&tunnel_id) {
                            if handle.has_ws {
                                continue; // WS active, ignore Socket.IO data
                            }
                            match B64.decode(&data) {
                                Ok(bytes) => {
                                    if handle.write_tx.send(bytes).await.is_err() {
                                        log::debug!("Tunnel {} write channel closed", tunnel_id);
                                        tunnels.remove(&tunnel_id);
                                    }
                                }
                                Err(e) => {
                                    log::warn!("Tunnel {} base64 decode error: {}", tunnel_id, e);
                                }
                            }
                        }
                    }
                    SocketEvent::TunnelClose { tunnel_id } => {
                        log::info!("Tunnel close from hub: {}", tunnel_id);
                        tunnels.remove(&tunnel_id); // Drop triggers abort
                    }
                    SocketEvent::RpcRequest {
                        ack_id,
                        method,
                        params,
                    } => {
                        log::info!("RPC request: {} (ack_id={})", method, ack_id);
                        let response = handle_rpc(&method, &params, &machine_id);
                        let ack_data = serde_json::Value::String(response);
                        if let Err(e) = client.send_ack(ack_id, ack_data).await {
                            log::warn!("Failed to send RPC ack: {}", e);
                        }
                    }
                    SocketEvent::HubHello {
                        ws_pool,
                        anonymous_tunnel_token,
                        anonymous_machine_id,
                    } => {
                        log::info!("Hub hello: wsPool={}", ws_pool);
                        if let Some(anon_token) = anonymous_tunnel_token {
                            token = anon_token;
                        }
                        if let Some(anon_mid) = anonymous_machine_id {
                            log::info!("Anonymous tunnel ready! Connect from an authorized CLI:");
                            log::info!("  SSH:     hapi ssh {}", anon_mid);
                            log::info!("  Forward: hapi connect {} <port>", anon_mid);
                        }
                        if ws_pool && !pool_active && !token.is_empty() {
                            pool_active = true;
                            spawn_pool_ws(
                                &api_url,
                                &token,
                                &machine_id,
                                pool_tx.clone(),
                                &mut pool_task,
                            );
                        }
                    }
                    SocketEvent::Replaced { reason } => {
                        log::error!("*** REPLACED by another runner: {} ***", reason);
                        log::error!("*** This runner will NOT reconnect. Exiting. ***");
                        std::process::exit(1);
                    }
                    SocketEvent::Disconnected => {
                        log::warn!("Socket.IO disconnected, closing {} tunnels", tunnels.len());
                        tunnels.clear();
                        pending_pool.clear();
                        if let Some(task) = pool_task.take() {
                            task.abort();
                        }
                        return; // Let main loop handle reconnect
                    }
                }
            }
            Some(pool_event) = pool_rx.recv() => {
                match pool_event {
                    PoolEvent::Assigned { tunnel_id, ws } => {
                        log::info!("Pool WS assigned to tunnel {}", tunnel_id);
                        if tunnels.contains_key(&tunnel_id) {
                            attach_pool_ws(&mut tunnels, &client, &tunnel_id, ws);
                        } else {
                            log::info!("Tunnel {} not yet created, buffering pool WS", tunnel_id);
                            pending_pool.insert(tunnel_id, PendingPoolAssignment { ws });
                        }
                        // Replenish pool WS
                        spawn_pool_ws(
                            &api_url,
                            &token,
                            &machine_id,
                            pool_tx.clone(),
                            &mut pool_task,
                        );
                    }
                    PoolEvent::Timeout { tunnel_id } => {
                        // Pool WS assignment timed out — fall back to Socket.IO
                        if let Some(handle) = tunnels.get_mut(&tunnel_id) {
                            if !handle.has_ws {
                                if let Some(read_half) = handle.pending_read.take() {
                                    log::warn!("Tunnel {} pool WS timeout, falling back to Socket.IO", tunnel_id);
                                    let read_client = client.clone();
                                    let read_tid = tunnel_id.clone();
                                    let read_task = tokio::spawn(async move {
                                        socketio_read_loop(read_half, &read_client, &read_tid).await;
                                    });
                                    handle.tasks.push(read_task);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

// ── Connection step: produce a stream pair ─────────────────────────────

/// Connect to the target and return a bidirectional stream pair.
/// Port 0 = built-in SSH server (in-memory duplex).
/// Other ports = TCP connect to host:port.
async fn connect_target(host: &str, port: u16, data_dir: &str) -> Result<StreamPair, String> {
    if port == 0 {
        let (ssh_stream, tunnel_stream) = tokio::io::duplex(64 * 1024);
        let (read_half, write_half) = tokio::io::split(tunnel_stream);
        let dd = data_dir.to_string();
        let ssh_task = tokio::spawn(async move {
            crate::ssh_server::serve(ssh_stream, &dd).await;
        });
        Ok(StreamPair {
            read_half: Box::new(read_half),
            write_half: Box::new(write_half),
            background_tasks: vec![ssh_task],
        })
    } else {
        let stream = TcpStream::connect((host, port))
            .await
            .map_err(|e| format!("connect ECONNREFUSED {}:{}: {}", host, port, e))?;
        let (read_half, write_half) = stream.into_split();
        Ok(StreamPair {
            read_half: Box::new(read_half),
            write_half: Box::new(write_half),
            background_tasks: vec![],
        })
    }
}

// ── Relay setup: wire stream pair to transport ─────────────────────────

/// Set up data relay for a connected tunnel.
/// Chooses pool WS, per-tunnel WS, or Socket.IO based on availability.
#[bon::builder]
fn setup_relay(
    tunnels: &mut HashMap<String, TunnelHandle>,
    client: &SocketClient,
    tunnel_id: String,
    stream: StreamPair,
    api_url: &str,
    token: &str,
    pool_active: bool,
    pool_tx: &mpsc::Sender<PoolEvent>,
    pending_pool: &mut HashMap<String, PendingPoolAssignment>,
) {
    let (write_tx, write_rx) = mpsc::channel::<Vec<u8>>(256);

    // Write task: relay bytes → stream write half
    let write_task = tokio::spawn(async move {
        write_loop(stream.write_half, write_rx).await;
    });

    let mut tasks: Vec<JoinHandle<()>> = stream.background_tasks;
    tasks.push(write_task);

    if pool_active {
        // Pool mode: hold read half, wait for pool WS assignment
        log::info!("Tunnel {} waiting for pool WS assignment", tunnel_id);
        let timeout_tx = pool_tx.clone();
        let timeout_tid = tunnel_id.clone();
        let timeout_task = tokio::spawn(async move {
            tokio::time::sleep(POOL_WS_ASSIGN_TIMEOUT).await;
            if timeout_tx
                .send(PoolEvent::Timeout {
                    tunnel_id: timeout_tid.clone(),
                })
                .await
                .is_err()
            {
                log::warn!(
                    "Tunnel {} pool WS timeout event lost (channel closed)",
                    timeout_tid
                );
            }
        });
        tasks.push(timeout_task);
        tunnels.insert(
            tunnel_id.clone(),
            TunnelHandle {
                write_tx,
                tasks,
                has_ws: false,
                pending_read: Some(stream.read_half),
            },
        );
        // Check if pool WS assignment arrived before this tunnel was created
        if let Some(pending) = pending_pool.remove(&tunnel_id) {
            log::info!("Tunnel {} attaching buffered pool WS", tunnel_id);
            attach_pool_ws(
                tunnels,
                client,
                &tunnel_id,
                pending.ws,
            );
        }
    } else {
        // No pool: try per-tunnel WS, then fall back to Socket.IO
        setup_non_pool_relay()
            .tunnels(tunnels)
            .client(client)
            .tunnel_id(tunnel_id)
            .read_half(stream.read_half)
            .write_tx(write_tx)
            .tasks(tasks)
            .api_url(api_url)
            .token(token)
            .call();
    }
}

/// Non-pool relay: try per-tunnel WS upgrade, fall back to Socket.IO.
#[bon::builder]
fn setup_non_pool_relay(
    tunnels: &mut HashMap<String, TunnelHandle>,
    client: &SocketClient,
    tunnel_id: String,
    read_half: Box<dyn AsyncRead + Unpin + Send>,
    write_tx: mpsc::Sender<Vec<u8>>,
    mut tasks: Vec<JoinHandle<()>>,
    api_url: &str,
    token: &str,
) {
    let ws_url = build_tunnel_ws_url(api_url, &tunnel_id, token);
    let read_client = client.clone();
    let read_tid = tunnel_id.clone();

    if let Some(url) = ws_url {
        // Try per-tunnel WS in a background task
        let write_tx2 = write_tx.clone();
        let tid2 = tunnel_id.clone();
        let client2 = client.clone();
        let ws_task = tokio::spawn(async move {
            match timeout(PER_TUNNEL_WS_TIMEOUT, connect_async(url.as_str())).await {
                Ok(Ok((ws, _))) => {
                    log::info!("Tunnel {} upgraded to WebSocket binary", tid2);
                    ws_relay(read_half, write_tx2, ws, &client2, &tid2).await;
                }
                _ => {
                    log::info!("Tunnel {} WebSocket upgrade failed, using Socket.IO", tid2);
                    socketio_read_loop(read_half, &read_client, &read_tid).await;
                }
            }
        });
        tunnels.insert(
            tunnel_id,
            TunnelHandle {
                write_tx,
                tasks: {
                    tasks.push(ws_task);
                    tasks
                },
                has_ws: true, // optimistic — WS task handles fallback internally
                pending_read: None,
            },
        );
    } else {
        // No WS URL available, straight to Socket.IO
        let read_task = tokio::spawn(async move {
            socketio_read_loop(read_half, &read_client, &read_tid).await;
        });
        tasks.push(read_task);
        tunnels.insert(
            tunnel_id,
            TunnelHandle {
                write_tx,
                tasks,
                has_ws: false,
                pending_read: None,
            },
        );
    }
}

// ── Main handler ───────────────────────────────────────────────────────

#[bon::builder]
async fn handle_tunnel_open(
    tunnels: &mut HashMap<String, TunnelHandle>,
    client: &SocketClient,
    tunnel_id: String,
    host: &str,
    port: u16,
    api_url: &str,
    token: &str,
    pool_active: bool,
    pool_tx: &mpsc::Sender<PoolEvent>,
    pending_pool: &mut HashMap<String, PendingPoolAssignment>,
    data_dir: &str,
) {
    // Step 1: Connect to target (TCP or built-in SSH)
    let stream = match connect_target(host, port, data_dir).await {
        Ok(s) => s,
        Err(msg) => {
            log::error!("Tunnel {} connect failed: {}", tunnel_id, msg);
            if let Err(e) = client
                .emit(
                    "tunnel:error",
                    json!({"tunnelId": &tunnel_id, "message": msg}),
                )
                .await
            {
                log::debug!(
                    "Tunnel {} failed to notify hub of connect error: {}",
                    tunnel_id,
                    e
                );
            }
            return;
        }
    };

    // Notify hub that connection is ready
    if let Err(e) = client
        .emit("tunnel:ready", json!({ "tunnelId": &tunnel_id }))
        .await
    {
        log::error!("Failed to emit tunnel:ready: {}", e);
        return;
    }

    // Step 2: Set up data relay (pool WS, per-tunnel WS, or Socket.IO)
    setup_relay()
        .tunnels(tunnels)
        .client(client)
        .tunnel_id(tunnel_id)
        .stream(stream)
        .api_url(api_url)
        .token(token)
        .pool_active(pool_active)
        .pool_tx(pool_tx)
        .pending_pool(pending_pool)
        .call();
}

// ── Pool WS management ────────────────────────────────────────────────

fn spawn_pool_ws(
    api_url: &str,
    token: &str,
    machine_id: &str,
    pool_tx: mpsc::Sender<PoolEvent>,
    current_task: &mut Option<JoinHandle<()>>,
) {
    if let Some(task) = current_task.take() {
        task.abort();
    }

    let ws_url = match build_pool_ws_url(api_url, token, machine_id) {
        Some(url) => url,
        None => {
            log::warn!("Failed to build pool WS URL");
            return;
        }
    };

    let task = tokio::spawn(async move {
        let mut backoff = 1u64;
        loop {
            log::info!("Connecting pool WS...");
            let ws_result = timeout(POOL_WS_CONNECT_TIMEOUT, connect_async(ws_url.as_str())).await;
            let ws_stream = match ws_result {
                Ok(Ok((stream, _))) => {
                    backoff = 1;
                    stream
                }
                Ok(Err(e)) => {
                    log::warn!("Pool WS connect failed: {}, retry in {}s", e, backoff);
                    tokio::time::sleep(Duration::from_secs(backoff)).await;
                    backoff = (backoff * 2).min(POOL_WS_MAX_BACKOFF.as_secs());
                    continue;
                }
                Err(_) => {
                    log::warn!("Pool WS connect timed out, retry in {}s", backoff);
                    tokio::time::sleep(Duration::from_secs(backoff)).await;
                    backoff = (backoff * 2).min(POOL_WS_MAX_BACKOFF.as_secs());
                    continue;
                }
            };
            log::info!("Pool WS connected, waiting for assignment...");

            let (mut ws_sink, mut ws_read) = ws_stream.split();
            let mut ping_interval = tokio::time::interval(POOL_WS_PING_INTERVAL);
            ping_interval.tick().await;
            // A half-open WS (e.g. after sleep/network drop) never yields a
            // close frame; treat prolonged silence as a dead connection.
            let mut read_deadline = tokio::time::Instant::now() + POOL_WS_READ_TIMEOUT;

            loop {
                tokio::select! {
                    msg = ws_read.next() => {
                        read_deadline = tokio::time::Instant::now() + POOL_WS_READ_TIMEOUT;
                        match msg {
                            Some(Ok(Message::Text(text))) => {
                                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                                    if let Some(tunnel_id) = val["assign"].as_str() {
                                        let tunnel_id = tunnel_id.to_string();
                                        log::info!("Pool WS assigned: {}", tunnel_id);
                                        // Reunite the split halves before sending
                                        let ws = ws_read.reunite(ws_sink)
                                            .expect("reunite pool WS halves");
                                        if pool_tx
                                            .send(PoolEvent::Assigned {
                                                tunnel_id: tunnel_id.clone(),
                                                ws,
                                            })
                                            .await
                                            .is_err()
                                        {
                                            log::warn!("Pool WS assignment for {} lost (channel closed)", tunnel_id);
                                        }
                                        return; // main loop will replenish
                                    }
                                }
                            }
                            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                                log::info!("Pool WS closed while idle, reconnecting in {}s", backoff);
                                break;
                            }
                            _ => {}
                        }
                    }
                    _ = ping_interval.tick() => {
                        if ws_sink.send(Message::Ping(vec![])).await.is_err() {
                            log::info!("Pool WS ping failed, reconnecting");
                            break;
                        }
                    }
                    _ = tokio::time::sleep_until(read_deadline) => {
                        log::info!("Pool WS read timed out, reconnecting");
                        break;
                    }
                }
            }

            tokio::time::sleep(Duration::from_secs(backoff)).await;
            backoff = (backoff * 2).min(POOL_WS_MAX_BACKOFF.as_secs());
        }
    });

    *current_task = Some(task);
}

fn attach_pool_ws(
    tunnels: &mut HashMap<String, TunnelHandle>,
    client: &SocketClient,
    tunnel_id: &str,
    ws: WsSocket,
) {
    let handle = match tunnels.get_mut(tunnel_id) {
        Some(h) => h,
        None => {
            log::warn!("Pool WS assigned to unknown tunnel {}", tunnel_id);
            return;
        }
    };

    let read_half = match handle.pending_read.take() {
        Some(r) => r,
        None => {
            log::warn!("Tunnel {} has no pending read for pool WS", tunnel_id);
            return;
        }
    };

    handle.has_ws = true;
    log::info!("Tunnel {} pool WS attached, starting relay", tunnel_id);

    let write_tx = handle.write_tx.clone();
    let read_client = client.clone();
    let tid = tunnel_id.to_string();
    let relay_task = tokio::spawn(async move {
        ws_relay(read_half, write_tx, ws, &read_client, &tid).await;
    });

    handle.tasks.push(relay_task);
}

// ── Data relay loops ───────────────────────────────────────────────────

/// Bidirectional WebSocket relay: stream ↔ WS.
///
/// Uses a single task to own the WebSocket (no split/BiLock) and an mpsc
/// channel to ferry outbound data from the stream reader.  This avoids the
/// BiLock contention deadlock that occurs with tokio-tungstenite's split()
/// when using tokio::io::duplex (built-in SSH).
async fn ws_relay(
    mut read_half: Box<dyn AsyncRead + Unpin + Send>,
    write_tx: mpsc::Sender<Vec<u8>>,
    mut ws: WsSocket,
    client: &SocketClient,
    tunnel_id: &str,
) {
    // Channel for stream→WS direction (read_half → ws.send).
    // Bounded to provide backpressure without unbounded memory growth.
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<OutboundMsg>(64);

    // Task: read from stream, push chunks to the WS owner via channel.
    let read_client = client.clone();
    let read_tid = tunnel_id.to_string();
    let outbound_tx2 = outbound_tx.clone();
    let read_task = tokio::spawn(async move {
        let mut buf = [0u8; 16384];
        loop {
            match read_half.read(&mut buf).await {
                Ok(0) => {
                    log::info!("Tunnel {} stream EOF", read_tid);
                    if let Err(e) = read_client
                        .emit("tunnel:close", json!({"tunnelId": &read_tid}))
                        .await
                    {
                        log::debug!("Tunnel {} close notify failed: {}", read_tid, e);
                    }
                    let _ = outbound_tx2.send(OutboundMsg::Close).await;
                    break;
                }
                Ok(n) => {
                    if outbound_tx2
                        .send(OutboundMsg::Data(buf[..n].to_vec()))
                        .await
                        .is_err()
                    {
                        break; // WS owner gone
                    }
                }
                Err(e) => {
                    log::warn!("Tunnel {} stream read error: {}", read_tid, e);
                    if let Err(emit_err) = read_client
                        .emit(
                            "tunnel:error",
                            json!({"tunnelId": &read_tid, "message": e.to_string()}),
                        )
                        .await
                    {
                        log::debug!("Tunnel {} error notify failed: {}", read_tid, emit_err);
                    }
                    break;
                }
            }
        }
        drop(outbound_tx2);
    });

    drop(outbound_tx); // Don't keep the original sender alive

    // Single-owner WS loop: drives both send and recv without BiLock.
    let ws_tid = tunnel_id.to_string();
    let ws_task = tokio::spawn(async move {
        let mut read_deadline = tokio::time::Instant::now() + TUNNEL_WS_READ_TIMEOUT;
        let mut ping_interval = tokio::time::interval(TUNNEL_WS_PING_INTERVAL);
        ping_interval.tick().await;
        loop {
            tokio::select! {
                _ = ping_interval.tick() => {
                    if ws.send(Message::Ping(vec![])).await.is_err() {
                        log::info!("Tunnel {} WS ping failed", ws_tid);
                        break;
                    }
                }
                maybe_chunk = outbound_rx.recv() => {
                    match maybe_chunk {
                        Some(OutboundMsg::Data(data)) => {
                            if ws.send(Message::Binary(data)).await.is_err() {
                                log::warn!("Tunnel {} WS sink send failed", ws_tid);
                                break;
                            }
                        }
                        Some(OutboundMsg::Close) | None => {
                            let _ = ws.close(None).await;
                            break;
                        }
                    }
                }
                maybe_msg = ws.next() => {
                    read_deadline = tokio::time::Instant::now() + TUNNEL_WS_READ_TIMEOUT;
                    match maybe_msg {
                        Some(Ok(Message::Binary(data))) => {
                            if write_tx.send(data).await.is_err() {
                                log::warn!("Tunnel {} write channel closed", ws_tid);
                                break;
                            }
                        }
                        Some(Ok(Message::Ping(p))) => {
                            let _ = ws.send(Message::Pong(p)).await;
                        }
                        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                            log::info!("Tunnel {} WS closed", ws_tid);
                            break;
                        }
                        _ => {}
                    }
                }
                _ = tokio::time::sleep_until(read_deadline) => {
                    log::info!("Tunnel {} WS read timed out", ws_tid);
                    break;
                }
            }
        }
    });

    // Wait for both tasks
    tokio::select! {
        _ = read_task => {}
        _ = ws_task => {}
    }
}

/// Outbound message from stream reader to WS owner task.
enum OutboundMsg {
    Data(Vec<u8>),
    Close,
}

/// Socket.IO fallback: reads from stream, base64-encodes, emits tunnel:data.
async fn socketio_read_loop(
    mut read_half: impl AsyncRead + Unpin,
    client: &SocketClient,
    tunnel_id: &str,
) {
    let mut buf = [0u8; 16384];
    loop {
        match read_half.read(&mut buf).await {
            Ok(0) => {
                log::debug!("Tunnel {} stream EOF", tunnel_id);
                if let Err(e) = client
                    .emit("tunnel:close", json!({ "tunnelId": tunnel_id }))
                    .await
                {
                    log::debug!("Tunnel {} close notify failed: {}", tunnel_id, e);
                }
                break;
            }
            Ok(n) => {
                let b64 = B64.encode(&buf[..n]);
                if let Err(e) = client
                    .emit("tunnel:data", json!({"tunnelId": tunnel_id, "data": b64}))
                    .await
                {
                    log::warn!("Tunnel {} failed to emit data: {}", tunnel_id, e);
                    break;
                }
            }
            Err(e) => {
                log::debug!("Tunnel {} stream read error: {}", tunnel_id, e);
                if let Err(emit_err) = client
                    .emit(
                        "tunnel:error",
                        json!({"tunnelId": tunnel_id, "message": e.to_string()}),
                    )
                    .await
                {
                    log::debug!("Tunnel {} error notify failed: {}", tunnel_id, emit_err);
                }
                break;
            }
        }
    }
}

/// Write loop: receives bytes from channel, writes to stream.
async fn write_loop(
    mut write_half: impl AsyncWrite + Unpin,
    mut write_rx: mpsc::Receiver<Vec<u8>>,
) {
    while let Some(bytes) = write_rx.recv().await {
        if let Err(e) = write_half.write_all(&bytes).await {
            log::debug!("Write error: {}", e);
            break;
        }
    }
}

// ── URL builders ───────────────────────────────────────────────────────

fn build_pool_ws_url(api_url: &str, token: &str, machine_id: &str) -> Option<String> {
    if token.is_empty() {
        return None;
    }
    let base = api_url.replacen("http", "ws", 1);
    let mut url = url::Url::parse(&format!("{}/tunnel/pool", base)).ok()?;
    url.query_pairs_mut()
        .append_pair("token", token)
        .append_pair("machineId", machine_id);
    Some(url.to_string())
}

fn build_tunnel_ws_url(api_url: &str, tunnel_id: &str, token: &str) -> Option<String> {
    if token.is_empty() {
        return None;
    }
    let base = api_url.replacen("http", "ws", 1);
    let mut url = url::Url::parse(&format!("{}/tunnel/ws/{}", base, tunnel_id)).ok()?;
    url.query_pairs_mut()
        .append_pair("token", token)
        .append_pair("role", "runner");
    Some(url.to_string())
}

// ── RPC handler ────────────────────────────────────────────────────────

fn handle_rpc(method: &str, _params_json: &str, machine_id: &str) -> String {
    let suffix = method
        .strip_prefix(machine_id)
        .and_then(|s| s.strip_prefix(':'))
        .unwrap_or(method);

    log::warn!("Unknown RPC method: {}", suffix);
    json!({"error": "Method not found"}).to_string()
}
