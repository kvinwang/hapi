import { afterEach, describe, expect, it } from 'bun:test'
import { randomBytes, randomUUID } from 'node:crypto'
import { io as connectSocket, type Socket } from 'socket.io-client'
import { Store } from '../store'
import { AuthService } from '../auth/authService'
import { RevocationCache } from '../auth/revocationCache'
import { createSocketServer } from './server'
import { createCliRoutes } from '../web/routes/cli'
import { MAX_ANONYMOUS_POOL_WS } from './anonymousMachineRegistry'
import { hashApiKey, extractKeyPrefix } from '../utils/apiKey'
import { SyncEngine } from '../sync/syncEngine'
import { SSEManager } from '../sse/sseManager'
import { VisibilityTracker } from '../visibility/visibilityTracker'
import type { Permission } from '../store/types'
import type { Server as BunServer, ServerWebSocket } from 'bun'
import type { WebSocketData } from '@socket.io/bun-engine'
import type { PoolWsData, TunnelWsData } from '../web/tunnelRelay'

function waitEvent<T = unknown>(socket: Socket, event: string, timeoutMs = 5000): Promise<T> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for event: ${event}`)), timeoutMs)
        socket.once(event, (payload: T) => {
            clearTimeout(timer)
            resolve(payload)
        })
    })
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
    while (cleanups.length) {
        await cleanups.pop()?.()
    }
})

async function createTestHub(options?: { anonymousMachineQuota?: number }) {
    const store = new Store(':memory:')
    const legacyToken = 'legacy-admin-token'
    const revocationCache = new RevocationCache(store.accessTokens, store.apiKeys)
    const jwtSecret = new TextEncoder().encode('test-jwt-secret-key-at-least-32-bytes')
    const authService = new AuthService(store, revocationCache, jwtSecret, legacyToken)

    const socketServer = createSocketServer({
        store,
        authService,
        corsOrigins: [],
        anonymousMachineQuota: options?.anonymousMachineQuota
    })
    const sseManager = new SSEManager(30_000, new VisibilityTracker())
    const syncEngine = new SyncEngine(store, socketServer.io, socketServer.rpcRegistry, sseManager)
    const cliRoutes = createCliRoutes(() => syncEngine, authService, undefined, undefined, socketServer.anonymousMachines)

    const socketHandler = socketServer.engine.handler()
    const { tunnelRelay, tunnelRegistry, anonymousMachines } = socketServer

    const server: BunServer<WebSocketData | TunnelWsData | PoolWsData> = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        websocket: {
            open(ws) {
                if ('_pool' in ws.data) {
                    tunnelRelay.addPoolWs(ws as ServerWebSocket<PoolWsData>)
                } else if ('_tunnel' in ws.data) {
                    tunnelRelay.onOpen(ws as ServerWebSocket<TunnelWsData>)
                } else {
                    socketHandler.websocket.open(ws as ServerWebSocket<WebSocketData>)
                }
            },
            message(ws, message) {
                if ('_pool' in ws.data) {
                    tunnelRelay.onPoolMessage(ws as ServerWebSocket<PoolWsData>, message)
                } else if ('_tunnel' in ws.data) {
                    tunnelRelay.onMessage(ws as ServerWebSocket<TunnelWsData>, message)
                } else {
                    socketHandler.websocket.message(ws as ServerWebSocket<WebSocketData>, message)
                }
            },
            close(ws, code, message) {
                if ('_pool' in ws.data) {
                    tunnelRelay.removePoolWs(ws as ServerWebSocket<PoolWsData>)
                } else if ('_tunnel' in ws.data) {
                    tunnelRelay.onClose(ws as ServerWebSocket<TunnelWsData>)
                } else {
                    socketHandler.websocket.close(ws as ServerWebSocket<WebSocketData>, code, message)
                }
            }
        },
        fetch(req, srv) {
            const url = new URL(req.url)
            if (url.pathname === '/tunnel/pool') {
                const token = url.searchParams.get('token')
                const machineId = url.searchParams.get('machineId')
                if (!token || !machineId) return new Response('Bad request', { status: 400 })
                const authResult = authService.authenticateCliToken(token)
                if (!authResult) {
                    const anon = anonymousMachines.verifyTunnelToken(machineId, token)
                    if (!anon) return new Response('Unauthorized', { status: 401 })
                    if (tunnelRelay.getPoolCount(machineId) >= MAX_ANONYMOUS_POOL_WS) {
                        return new Response('Too many pool connections', { status: 429 })
                    }
                    srv.upgrade(req, { data: { _tunnel: true, _pool: true, machineId, tunnelId: null } as PoolWsData })
                    return undefined as unknown as Response
                }
                srv.upgrade(req, { data: { _tunnel: true, _pool: true, machineId, tunnelId: null } as PoolWsData })
                return undefined as unknown as Response
            }

            if (url.pathname.startsWith('/tunnel/ws/')) {
                const tunnelId = url.pathname.slice('/tunnel/ws/'.length)
                const token = url.searchParams.get('token')
                const role = url.searchParams.get('role')
                if (!tunnelId || !token || (role !== 'connect' && role !== 'runner')) {
                    return new Response('Bad request', { status: 400 })
                }
                const authResult = authService.authenticateCliToken(token)
                if (!authResult) {
                    if (role !== 'runner') return new Response('Unauthorized', { status: 401 })
                    const entry = tunnelRegistry.get(tunnelId)
                    if (!entry) return new Response('Unauthorized', { status: 401 })
                    const anon = anonymousMachines.verifyTunnelToken(entry.machineId, token)
                    if (!anon || anon.socketId !== entry.runnerSocketId) {
                        return new Response('Unauthorized', { status: 401 })
                    }
                    srv.upgrade(req, { data: { _tunnel: true as const, tunnelId, role: 'runner' } as TunnelWsData })
                    return undefined as unknown as Response
                }
                const entry = tunnelRegistry.get(tunnelId)
                if (!entry) return new Response('Tunnel not found', { status: 404 })
                srv.upgrade(req, { data: { _tunnel: true as const, tunnelId, role } as TunnelWsData })
                return undefined as unknown as Response
            }

            if (url.pathname.startsWith('/socket.io/')) {
                return socketHandler.fetch(req, srv as unknown as Parameters<typeof socketHandler.fetch>[1])
            }
            if (url.pathname.startsWith('/cli')) {
                const subReq = new Request(new URL(url.pathname.slice('/cli'.length) || '/', url.origin).toString(), req)
                return cliRoutes.fetch(subReq)
            }
            return new Response('Not found', { status: 404 })
        }
    })

    const baseUrl = `http://127.0.0.1:${server.port}`
    const sockets: Socket[] = []

    cleanups.push(async () => {
        for (const s of sockets) s.disconnect()
        syncEngine.stop()
        sseManager.stop()
        server.stop(true)
    })

    const createKey = (permissions: Permission[], namespace = 'default') => {
        const raw = `hapi_test_${randomUUID()}`
        store.apiKeys.createApiKey({
            id: randomUUID(),
            name: 'test-key',
            keyHash: hashApiKey(raw),
            keyPrefix: extractKeyPrefix(raw),
            namespace,
            permissions
        })
        return raw
    }

    const openSocket = (auth: Record<string, unknown>) => {
        const client = connectSocket(`${baseUrl}/cli`, {
            transports: ['websocket'],
            reconnection: false,
            auth
        })
        sockets.push(client)
        return client
    }

    return {
        baseUrl,
        store,
        legacyToken,
        socketServer,
        createKey,
        openSocket
    }
}

function makeSecret(): string {
    return randomBytes(32).toString('base64url')
}

describe('anonymous happier connections', () => {
    it('enforces configurable quota and frees slots on disconnect', async () => {
        const hub = await createTestHub({ anonymousMachineQuota: 2 })

        const mid1 = randomUUID()
        const s1 = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: mid1,
            secret: makeSecret(),
            metadata: { host: 'anon-1', platform: 'linux', happyCliVersion: 'happier/1.4.0' },
            capabilities: { wsTunnel: true, builtinSsh: true }
        })
        const hello1 = await waitEvent<{ capabilities: { wsPool: boolean }; anonymous: { machineId: string; tunnelToken: string } }>(s1, 'hub:hello')
        expect(hello1.capabilities.wsPool).toBe(true)
        expect(hello1.anonymous.machineId).toBe(mid1)
        expect(hello1.anonymous.tunnelToken.length).toBeGreaterThan(20)

        const mid2 = randomUUID()
        const s2 = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: mid2,
            secret: makeSecret(),
            metadata: { host: 'anon-2', platform: 'darwin', happyCliVersion: 'happier/1.4.0' },
            capabilities: { wsTunnel: true, builtinSsh: true }
        })
        await waitEvent(s2, 'hub:hello')
        expect(hub.socketServer.anonymousMachines.count()).toBe(2)

        // 3rd connection exceeds quota
        const s3 = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: randomUUID(),
            secret: makeSecret(),
            capabilities: { wsTunnel: true, builtinSsh: true }
        })
        const err3 = await waitEvent<Error>(s3, 'connect_error')
        expect(err3.message).toContain('quota exceeded')

        // Disconnect 1st connection — slot is freed
        s1.disconnect()
        await new Promise((r) => setTimeout(r, 50))
        expect(hub.socketServer.anonymousMachines.count()).toBe(1)

        const mid4 = randomUUID()
        const s4 = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: mid4,
            secret: makeSecret(),
            capabilities: { wsTunnel: true, builtinSsh: true }
        })
        await waitEvent(s4, 'hub:hello')
        expect(hub.socketServer.anonymousMachines.count()).toBe(2)

        // Anonymous machines must never be persisted to the registered machines table
        expect(hub.store.machines.getMachines()).toEqual([])
    })

    it('rejects anonymous connections when quota is 0', async () => {
        const hub = await createTestHub({ anonymousMachineQuota: 0 })
        const s = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: randomUUID(),
            secret: makeSecret()
        })
        const err = await waitEvent<Error>(s, 'connect_error')
        expect(err.message).toContain('disabled')
    })

    it('binds machine UUID to client-generated secret (TOFU) and authenticates reconnects', async () => {
        const hub = await createTestHub({ anonymousMachineQuota: 1 })
        const mid = randomUUID()
        const secret = makeSecret()

        // Missing or short secret is rejected
        const noSecret = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: mid
        })
        const noSecretErr = await waitEvent<Error>(noSecret, 'connect_error')
        expect(noSecretErr.message).toContain('secret is required')

        const shortSecret = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: mid,
            secret: 'too-short'
        })
        const shortSecretErr = await waitEvent<Error>(shortSecret, 'connect_error')
        expect(shortSecretErr.message).toContain('secret is required')

        // First connection binds (mid -> hash(secret))
        const first = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: mid,
            secret,
            metadata: { host: 'tofu-box' },
            capabilities: { wsTunnel: true, builtinSsh: true }
        })
        await waitEvent(first, 'hub:hello')
        const stored = hub.store.anonymousMachines.get(mid)
        expect(stored).not.toBeNull()
        expect(stored?.secretHash).not.toBe(secret)

        // Attacker with wrong secret cannot connect or kick active owner
        const attackerOnline = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: mid,
            secret: makeSecret()
        })
        const attackerOnlineErr = await waitEvent<Error>(attackerOnline, 'connect_error')
        expect(attackerOnlineErr.message).toContain('Invalid anonymous machine secret')
        expect(first.connected).toBe(true)

        // Legitimate owner reconnecting with matching secret replaces existing socket without exceeding quota=1
        const replacedPromise = waitEvent<{ reason: string }>(first, 'replaced')
        const replacement = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: mid,
            secret,
            metadata: { host: 'tofu-box' },
            capabilities: { wsTunnel: true, builtinSsh: true }
        })
        await waitEvent(replacement, 'hub:hello')
        await replacedPromise
        expect(hub.socketServer.anonymousMachines.count()).toBe(1)

        // After disconnect, wrong secret is STILL rejected while matching secret succeeds
        replacement.disconnect()
        await new Promise((r) => setTimeout(r, 50))
        expect(hub.socketServer.anonymousMachines.count()).toBe(0)

        const attackerOffline = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: mid,
            secret: makeSecret()
        })
        const attackerOfflineErr = await waitEvent<Error>(attackerOffline, 'connect_error')
        expect(attackerOfflineErr.message).toContain('Invalid anonymous machine secret')

        const reconnected = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: mid,
            secret,
            metadata: { host: 'tofu-box', displayName: 'tofu-guest' }
        })
        await waitEvent(reconnected, 'hub:hello')
        expect(hub.socketServer.anonymousMachines.count()).toBe(1)

        // Disconnect again: machine remains listed as offline with persisted metadata and can be deleted
        reconnected.disconnect()
        await new Promise((r) => setTimeout(r, 50))
        const managedAfter = hub.socketServer.anonymousMachines.listAsManagedMachines()
        expect(managedAfter).toHaveLength(1)
        expect(managedAfter[0]).toMatchObject({
            id: mid,
            active: false,
            anonymous: true,
            metadata: expect.objectContaining({ host: 'tofu-box', displayName: 'tofu-guest' })
        })
        expect(hub.socketServer.anonymousMachines.deleteOffline(mid)).toEqual({ ok: true })
        expect(hub.socketServer.anonymousMachines.listAsManagedMachines()).toEqual([])
    })

    it('prevents anonymous clients from accessing or hijacking other resources', async () => {
        const hub = await createTestHub({ anonymousMachineQuota: 5 })

        // Create a real machine and session in SQLite
        const realMachineId = randomUUID()
        hub.store.machines.getOrCreateMachine(realMachineId, { host: 'prod-box' }, null, 'default')
        const realSession = hub.store.sessions.getOrCreateSession('secret-session', { path: '/secret' }, null, 'default')

        // Cannot connect anonymously with a real machine's ID
        const hijack = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: realMachineId,
            secret: makeSecret()
        })
        const hijackErr = await waitEvent<Error>(hijack, 'connect_error')
        expect(hijackErr.message).toContain('unavailable')

        // Cannot connect anonymously as a tunnel client
        const tunnelClient = hub.openSocket({
            anonymous: true,
            clientType: 'tunnel',
            machineId: randomUUID(),
            secret: makeSecret()
        })
        const tunnelClientErr = await waitEvent<Error>(tunnelClient, 'connect_error')
        expect(tunnelClientErr.message).toContain('machine-scoped')

        // Connect a valid anonymous happier
        const anonId = randomUUID()
        const anon = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: anonId,
            secret: makeSecret(),
            capabilities: { wsTunnel: true, builtinSsh: true }
        })
        const hello = await waitEvent<{ anonymous: { tunnelToken: string } }>(anon, 'hub:hello')
        const anonToken = hello.anonymous.tunnelToken

        // Anonymous tunnelToken is rejected on HTTP /cli/* routes
        const machinesRes = await fetch(`${hub.baseUrl}/cli/machines`, {
            headers: { Authorization: `Bearer ${anonToken}` }
        })
        expect(machinesRes.status).toBe(401)
        const sessionsRes = await fetch(`${hub.baseUrl}/cli/sessions`, {
            headers: { Authorization: `Bearer ${anonToken}` }
        })
        expect(sessionsRes.status).toBe(401)

        // Anonymous socket cannot initiate tunnel:request to any machine
        const tunnelErrPromise = waitEvent<{ tunnelId: string; message: string }>(anon, 'tunnel:error')
        anon.emit('tunnel:request', { tunnelId: 't-evil', machineId: realMachineId, port: 22 })
        const tunnelErr = await tunnelErrPromise
        expect(tunnelErr.tunnelId).toBe('t-evil')
        expect(tunnelErr.message).toContain('cannot initiate tunnels')

        // Anonymous socket cannot register RPC methods or write to sessions
        anon.emit('rpc-register', { method: `${realMachineId}:spawn-happy-session` })
        anon.emit('rpc-register', { method: `${realSession.id}:killSession` })
        anon.emit('message', { sid: realSession.id, message: { role: 'user', content: 'pwn' } })
        await anon.emitWithAck('ping')

        expect(hub.socketServer.rpcRegistry.getSocketIdForMethod(`${realMachineId}:spawn-happy-session`)).toBeNull()
        expect(hub.socketServer.rpcRegistry.getSocketIdForMethod(`${realSession.id}:killSession`)).toBeNull()
        expect(hub.store.messages.getMaxSeq(realSession.id)).toBe(0)

        // Anonymous tunnelToken cannot attach a pool WS to another machine
        const badPoolRes = await fetch(
            `${hub.baseUrl}/tunnel/pool?token=${encodeURIComponent(anonToken)}&machineId=${encodeURIComponent(realMachineId)}`
        )
        expect(badPoolRes.status).toBe(401)

        // Another anonymous client with a different secret cannot kick an active anonymous machine
        const dup = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: anonId,
            secret: makeSecret()
        })
        const dupErr = await waitEvent<Error>(dup, 'connect_error')
        expect(dupErr.message).toContain('Invalid anonymous machine secret')
    })

    it('rejects anonymous connections whose name conflicts with a registered machine', async () => {
        const hub = await createTestHub({ anonymousMachineQuota: 5 })

        const realMachineId = randomUUID()
        hub.store.machines.getOrCreateMachine(
            realMachineId,
            { host: 'prod-host', displayName: 'prod-box' },
            null,
            'default'
        )

        // Conflicts with registered machine displayName
        const conflictDisplay = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: randomUUID(),
            secret: makeSecret(),
            metadata: { host: 'other-host', displayName: 'prod-box' }
        })
        const errDisplay = await waitEvent<Error>(conflictDisplay, 'connect_error')
        expect(errDisplay.message).toContain('conflicts with a registered machine')

        // Conflicts with registered machine host via displayName
        const conflictHostViaDisplay = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: randomUUID(),
            secret: makeSecret(),
            metadata: { host: 'other-host', displayName: 'prod-host' }
        })
        const errHostViaDisplay = await waitEvent<Error>(conflictHostViaDisplay, 'connect_error')
        expect(errHostViaDisplay.message).toContain('conflicts with a registered machine')

        // Conflicts with registered machine host when no displayName is provided
        const conflictHost = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: randomUUID(),
            secret: makeSecret(),
            metadata: { host: 'prod-host' }
        })
        const errHost = await waitEvent<Error>(conflictHost, 'connect_error')
        expect(errHost.message).toContain('conflicts with a registered machine')

        // Allowed when explicit non-conflicting displayName is provided on the same host
        const allowedWithCustomName = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: randomUUID(),
            secret: makeSecret(),
            metadata: { host: 'prod-host', displayName: 'guest-temp' }
        })
        await waitEvent(allowedWithCustomName, 'hub:hello')
        expect(hub.socketServer.anonymousMachines.count()).toBe(1)
    })

    it('allows authorized clients to forward ports and built-in sshd with existing permission rules', async () => {
        const hub = await createTestHub({ anonymousMachineQuota: 5 })

        const anonId = randomUUID()
        const anon = hub.openSocket({
            anonymous: true,
            clientType: 'machine-scoped',
            machineId: anonId,
            secret: makeSecret(),
            metadata: { host: 'bore-box', displayName: 'guest-laptop', platform: 'linux', happyCliVersion: 'happier/1.4.0' },
            capabilities: { wsTunnel: true, builtinSsh: true }
        })
        const hello = await waitEvent<{ anonymous: { tunnelToken: string } }>(anon, 'hub:hello')
        const anonToken = hello.anonymous.tunnelToken

        // Authorized user with machines:read sees anonymous machine in GET /cli/machines
        const listRes = await fetch(`${hub.baseUrl}/cli/machines`, {
            headers: { Authorization: `Bearer ${hub.legacyToken}` }
        })
        expect(listRes.status).toBe(200)
        const listJson = await listRes.json() as { machines: Array<{ id: string; anonymous?: boolean; metadata?: { displayName?: string } }> }
        expect(listJson.machines).toHaveLength(1)
        expect(listJson.machines[0].id).toBe(anonId)
        expect(listJson.machines[0].anonymous).toBe(true)
        expect(listJson.machines[0].metadata?.displayName).toBe('guest-laptop')

        // Open pool WS using anonymous tunnelToken (and verify cap)
        const wsBase = hub.baseUrl.replace(/^http/, 'ws')
        const poolWs = new WebSocket(`${wsBase}/tunnel/pool?token=${encodeURIComponent(anonToken)}&machineId=${encodeURIComponent(anonId)}`)
        poolWs.binaryType = 'arraybuffer'
        await new Promise<void>((resolve, reject) => {
            poolWs.addEventListener('open', () => resolve(), { once: true })
            poolWs.addEventListener('error', () => reject(new Error('pool ws error')), { once: true })
        })
        cleanups.push(async () => poolWs.close())

        // Client WITHOUT machines:connect is rejected
        const readOnlyToken = hub.createKey(['machines:read'])
        const readOnlyClient = hub.openSocket({ token: readOnlyToken, clientType: 'tunnel', machineId: anonId })
        await waitEvent(readOnlyClient, 'connect')
        // machines:read-only sockets do not even get tunnel handlers, so verify via machines:connect-only vs admin
        const connectOnlyToken = hub.createKey(['machines:connect'])
        const connectOnlyClient = hub.openSocket({ token: connectOnlyToken, clientType: 'tunnel', machineId: anonId })
        await waitEvent(connectOnlyClient, 'connect')

        // connect-only requesting port 0 (built-in sshd) falls back to port 22 (same as regular machines)
        const openFallbackPromise = waitEvent<{ tunnelId: string; port: number }>(anon, 'tunnel:open')
        connectOnlyClient.emit('tunnel:request', { tunnelId: 't-fallback', machineId: anonId, port: 0 })
        const openFallback = await openFallbackPromise
        expect(openFallback.port).toBe(22)
        connectOnlyClient.emit('tunnel:close', { tunnelId: 't-fallback' })
        await waitEvent(anon, 'tunnel:close')

        // Admin (has machines:connect + machines:shell) requesting port 0 reaches built-in sshd (port 0)
        // and exchanges binary data through the WebSocket relay
        const adminClient = hub.openSocket({
            token: hub.legacyToken,
            clientType: 'tunnel',
            machineId: anonId,
            capabilities: { wsTunnel: true }
        })
        await waitEvent(adminClient, 'connect')

        const tunnelId = randomUUID()
        const openBuiltinPromise = waitEvent<{ tunnelId: string; port: number }>(anon, 'tunnel:open')
        const poolAssignPromise = new Promise<string>((resolve) => {
            poolWs.addEventListener('message', (ev) => {
                if (typeof ev.data === 'string') {
                    resolve(ev.data)
                }
            }, { once: true })
        })

        adminClient.emit('tunnel:request', { tunnelId, machineId: anonId, port: 0 })
        const openBuiltin = await openBuiltinPromise
        expect(openBuiltin.tunnelId).toBe(tunnelId)
        expect(openBuiltin.port).toBe(0)

        const readyPromise = waitEvent<{ tunnelId: string }>(adminClient, 'tunnel:ready')
        anon.emit('tunnel:ready', { tunnelId })
        await readyPromise

        const assignMsg = JSON.parse(await poolAssignPromise) as { assign: string }
        expect(assignMsg.assign).toBe(tunnelId)

        // Anonymous token must NOT be accepted for role=connect WS
        const badConnectWs = await fetch(
            `${hub.baseUrl}/tunnel/ws/${tunnelId}?token=${encodeURIComponent(anonToken)}&role=connect`
        )
        expect(badConnectWs.status).toBe(401)

        // Authorized client connects WS and exchanges binary frames with anonymous runner's pool WS
        const clientWs = new WebSocket(`${wsBase}/tunnel/ws/${tunnelId}?token=${encodeURIComponent(hub.legacyToken)}&role=connect`)
        clientWs.binaryType = 'arraybuffer'
        await new Promise<void>((resolve, reject) => {
            clientWs.addEventListener('open', () => resolve(), { once: true })
            clientWs.addEventListener('error', () => reject(new Error('client ws error')), { once: true })
        })
        cleanups.push(async () => clientWs.close())

        const runnerGotBinary = new Promise<string>((resolve) => {
            poolWs.addEventListener('message', (ev) => {
                if (typeof ev.data !== 'string') {
                    resolve(Buffer.from(ev.data as ArrayBuffer).toString('utf8'))
                }
            }, { once: true })
        })
        clientWs.send(Buffer.from('SSH-2.0-client'))
        expect(await runnerGotBinary).toBe('SSH-2.0-client')

        const clientGotBinary = new Promise<string>((resolve) => {
            clientWs.addEventListener('message', (ev) => {
                resolve(Buffer.from(ev.data as ArrayBuffer).toString('utf8'))
            }, { once: true })
        })
        poolWs.send(Buffer.from('SSH-2.0-happier'))
        expect(await clientGotBinary).toBe('SSH-2.0-happier')
    })
})
