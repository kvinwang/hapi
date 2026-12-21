use serde_json::json;
use std::time::Duration;
use tokio::sync::mpsc;

use crate::config::Config;
use crate::metadata::MachineMetadata;
use crate::socket::SocketClient;

/// Events forwarded from Socket.IO to the main loop.
#[derive(Debug)]
pub enum SocketEvent {
    TunnelOpen {
        tunnel_id: String,
        host: Option<String>,
        port: u16,
    },
    TunnelData {
        tunnel_id: String,
        data: String,
    },
    TunnelClose {
        tunnel_id: String,
    },
    RpcRequest {
        ack_id: i64,
        method: String,
        params: String,
    },
    HubHello {
        ws_pool: bool,
        anonymous_tunnel_token: Option<String>,
        anonymous_machine_id: Option<String>,
    },
    Replaced {
        reason: String,
    },
    Disconnected,
}

pub async fn connect(
    config: &Config,
    metadata: &MachineMetadata,
    event_tx: mpsc::Sender<SocketEvent>,
) -> Result<SocketClient, Box<dyn std::error::Error>> {
    let username = std::env::var("USER")
        .or_else(|_| std::env::var("LOGNAME"))
        .unwrap_or_else(|_| "unknown".to_string());
    let auth = if config.anonymous {
        json!({
            "anonymous": true,
            "clientType": "machine-scoped",
            "machineId": config.machine_id,
            "secret": config.anonymous_secret.as_deref().unwrap_or(""),
            "username": username,
            "metadata": {
                "host": metadata.host,
                "platform": metadata.platform,
                "happyCliVersion": metadata.happy_cli_version,
                "displayName": metadata.display_name,
            },
            "capabilities": { "wsTunnel": true, "builtinSsh": true },
        })
    } else {
        json!({
            "token": config.token.as_deref().unwrap_or(""),
            "clientType": "machine-scoped",
            "machineId": config.machine_id,
            "username": username,
            "capabilities": { "wsTunnel": true, "builtinSsh": true },
        })
    };

    let tx = event_tx.clone();
    let client = SocketClient::connect(
        &config.api_url,
        "/cli",
        auth,
        move |event, data, ack_id, _client| {
            let tx = tx.clone();
            let socket_event = match event.as_str() {
                "tunnel:open" => {
                    let tunnel_id = data["tunnelId"].as_str().unwrap_or("").to_string();
                    let port = data["port"].as_u64().unwrap_or(0) as u16;
                    let host = data["host"].as_str().map(|s| s.to_string());
                    if tunnel_id.is_empty() {
                        return;
                    }
                    SocketEvent::TunnelOpen {
                        tunnel_id,
                        host,
                        port,
                    }
                }
                "tunnel:data" => {
                    let tunnel_id = data["tunnelId"].as_str().unwrap_or("").to_string();
                    let data = data["data"].as_str().unwrap_or("").to_string();
                    if tunnel_id.is_empty() {
                        return;
                    }
                    SocketEvent::TunnelData { tunnel_id, data }
                }
                "tunnel:close" => {
                    let tunnel_id = data["tunnelId"].as_str().unwrap_or("").to_string();
                    if tunnel_id.is_empty() {
                        return;
                    }
                    SocketEvent::TunnelClose { tunnel_id }
                }
                "rpc-request" => {
                    let Some(ack_id) = ack_id else {
                        log::warn!("rpc-request without ack ID, ignoring");
                        return;
                    };
                    let method = data["method"].as_str().unwrap_or("").to_string();
                    let params = data["params"].as_str().unwrap_or("{}").to_string();
                    if method.is_empty() {
                        return;
                    }
                    SocketEvent::RpcRequest {
                        ack_id,
                        method,
                        params,
                    }
                }
                "hub:hello" => {
                    let caps = &data["capabilities"];
                    let ws_pool = caps["wsPool"].as_bool().unwrap_or(false);
                    let anon = &data["anonymous"];
                    let anonymous_tunnel_token =
                        anon["tunnelToken"].as_str().map(|s| s.to_string());
                    let anonymous_machine_id = anon["machineId"].as_str().map(|s| s.to_string());
                    SocketEvent::HubHello {
                        ws_pool,
                        anonymous_tunnel_token,
                        anonymous_machine_id,
                    }
                }
                "replaced" => {
                    let reason = data["reason"]
                        .as_str()
                        .unwrap_or("replaced by new runner")
                        .to_string();
                    SocketEvent::Replaced { reason }
                }
                _ => return,
            };
            if let Err(e) = tx.try_send(socket_event) {
                log::warn!("Event channel full or closed, dropping event: {e}");
            }
        },
    )
    .await?;

    // Handle disconnection — forward to event loop
    let dc_notify = client.on_disconnect();
    let dc_tx = event_tx.clone();
    tokio::spawn(async move {
        dc_notify.notified().await;
        if dc_tx.send(SocketEvent::Disconnected).await.is_err() {
            log::debug!("Disconnect event not delivered (event loop already exited)");
        }
    });

    Ok(client)
}

pub async fn emit_initial_state(
    client: &SocketClient,
    machine_id: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    let _ack = client
        .emit_with_ack(
            "machine-update-state",
            json!({
                "machineId": machine_id,
                "runnerState": {
                    "status": "running",
                    "startedAt": now,
                },
                "expectedVersion": 0,
            }),
            10,
        )
        .await?;

    log::info!("Emitted initial runner state");
    Ok(())
}

pub async fn keep_alive(client: SocketClient, machine_id: String) {
    let mut interval = tokio::time::interval(Duration::from_secs(20));
    loop {
        interval.tick().await;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;

        if let Err(e) = client
            .emit(
                "machine-alive",
                json!({
                    "machineId": machine_id,
                    "time": now,
                }),
            )
            .await
        {
            log::warn!("Failed to send keep-alive: {}", e);
        }
    }
}
