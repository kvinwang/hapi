import { Server as Engine } from '@socket.io/bun-engine'
import { Server, type DefaultEventsMap } from 'socket.io'
import type { Store } from '../store'
import { configuration } from '../configuration'
import type { AuthService } from '../auth/authService'
import { hasPermission } from '../auth/permissions'
import { registerCliHandlers } from './handlers/cli'
import { registerTerminalHandlers } from './handlers/terminal'
import { registerOmniHandlers } from './handlers/omni'
import { RpcRegistry } from './rpcRegistry'
import type { SyncEvent } from '../sync/syncEngine'
import { TerminalRegistry } from './terminalRegistry'
import { TunnelRegistry } from './tunnelRegistry'
import { TunnelRelay } from '../web/tunnelRelay'
import {
    ANONYMOUS_MACHINE_ID_RE,
    AnonymousMachineRegistry,
    DEFAULT_ANONYMOUS_MACHINE_QUOTA,
    hasRegisteredMachineNameConflict,
    parseAnonymousSecret,
    sanitizeAnonymousMetadata
} from './anonymousMachineRegistry'
import type { CliSocketWithData, SocketData, SocketServer, SocketWithData } from './socketTypes'
import { SessionConnections } from './sessionConnections'

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000
const DEFAULT_MAX_TERMINALS = 4

function resolveEnvNumber(name: string, fallback: number): number {
    const raw = process.env[name]
    if (!raw) {
        return fallback
    }
    const parsed = Number.parseInt(raw, 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export type SocketServerDeps = {
    store: Store
    authService: AuthService
    corsOrigins?: string[]
    anonymousMachineQuota?: number
    getSession?: (sessionId: string) => { active: boolean; namespace: string } | null
    onWebappEvent?: (event: SyncEvent) => void
    onSessionAlive?: (payload: { sid: string; time: number; thinking?: boolean; mode?: 'local' | 'remote' }) => void
    onSessionEnd?: (payload: { sid: string; time: number }) => void
    onMachineAlive?: (payload: { machineId: string; time: number }) => void
}

export function createSocketServer(deps: SocketServerDeps): {
    io: SocketServer
    engine: Engine
    rpcRegistry: RpcRegistry
    tunnelRegistry: TunnelRegistry
    tunnelRelay: TunnelRelay
    anonymousMachines: AnonymousMachineRegistry
} {
    const corsOrigins = (deps.corsOrigins ?? configuration.corsOrigins)
        .filter(o => o !== '*')
    const hasCors = corsOrigins.length > 0
    const corsOptions = hasCors
        ? { origin: corsOrigins, methods: ['GET', 'POST'], credentials: true }
        : undefined

    const io = new Server<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>({
        cors: corsOptions
    })

    const engine = new Engine({
        path: '/socket.io/',
        cors: corsOptions,
        allowRequest: async (req) => {
            if (!hasCors) return
            const origin = req.headers.get('origin')
            if (!origin || corsOrigins.includes(origin)) {
                return
            }
            throw 'Origin not allowed'
        }
    })
    io.bind(engine)

    const rpcRegistry = new RpcRegistry()
    const sessionConnections = new SessionConnections()
    const anonymousMachines = new AnonymousMachineRegistry(
        deps.anonymousMachineQuota ?? DEFAULT_ANONYMOUS_MACHINE_QUOTA,
        deps.store.anonymousMachines
    )
    const idleTimeoutMs = resolveEnvNumber('HAPI_TERMINAL_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS)
    const maxTerminals = resolveEnvNumber('HAPI_TERMINAL_MAX_TERMINALS', DEFAULT_MAX_TERMINALS)
    const maxTerminalsPerSocket = maxTerminals
    const maxTerminalsPerSession = maxTerminals
    const cliNs = io.of('/cli')
    const terminalNs = io.of('/terminal')
    const terminalRegistry = new TerminalRegistry({
        idleTimeoutMs,
        onIdle: (entry) => {
            for (const socketId of entry.socketIds) {
                const terminalSocket = terminalNs.sockets.get(socketId)
                terminalSocket?.emit('terminal:error', {
                    terminalId: entry.terminalId,
                    message: 'Terminal closed due to inactivity.'
                })
            }
            const cliSocket = cliNs.sockets.get(entry.cliSocketId)
            cliSocket?.emit('terminal:close', {
                sessionId: entry.sessionId,
                terminalId: entry.terminalId
            })
        }
    })

    const tunnelIdleTimeoutMs = resolveEnvNumber('HAPI_TUNNEL_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS)
    const tunnelRegistry = new TunnelRegistry({
        idleTimeoutMs: tunnelIdleTimeoutMs,
        onIdle: (entry) => {
            const connectSocket = cliNs.sockets.get(entry.connectSocketId)
            connectSocket?.emit('tunnel:close', { tunnelId: entry.tunnelId })
            const runnerSocket = cliNs.sockets.get(entry.runnerSocketId)
            runnerSocket?.emit('tunnel:close', { tunnelId: entry.tunnelId })
        }
    })

    const tunnelRelay = new TunnelRelay(tunnelRegistry, (tunnelId, senderRole, data) => {
        // Bridge WebSocket data to Socket.IO when the other side hasn't upgraded
        const entry = tunnelRegistry.get(tunnelId)
        if (!entry) return
        const targetSocketId = senderRole === 'connect' ? entry.runnerSocketId : entry.connectSocketId
        const targetSocket = cliNs.sockets.get(targetSocketId)
        if (!targetSocket) return
        const buf = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data as ArrayBuffer)
        targetSocket.emit('tunnel:data', { tunnelId, data: buf.toString('base64') })
    })

    cliNs.use((socket, next) => {
        const auth = socket.handshake.auth as Record<string, unknown> | undefined
        const token = typeof auth?.token === 'string' && auth.token.length > 0 ? auth.token : null
        if (!token) {
            if (auth?.anonymous === true) {
                if (anonymousMachines.quota <= 0) {
                    return next(new Error('Anonymous connections are disabled'))
                }
                if (auth.clientType !== 'machine-scoped') {
                    return next(new Error('Anonymous connections only support machine-scoped clients'))
                }
                const machineId = typeof auth.machineId === 'string' ? auth.machineId : ''
                if (!ANONYMOUS_MACHINE_ID_RE.test(machineId)) {
                    return next(new Error('Invalid machine ID'))
                }
                const secret = parseAnonymousSecret(auth.secret)
                if (!secret) {
                    return next(new Error('Anonymous machine secret is required (32-256 characters)'))
                }
                if (deps.store.machines.getMachine(machineId)) {
                    return next(new Error('Machine ID unavailable'))
                }
                const secretCheck = deps.store.anonymousMachines.canAuthenticate(machineId, secret)
                if (!secretCheck.ok) {
                    return next(new Error('Invalid anonymous machine secret'))
                }
                const activeAnonymous = anonymousMachines.get(machineId)
                if (!activeAnonymous && (cliNs.adapter.rooms.get(`machine:${machineId}`)?.size ?? 0) > 0) {
                    return next(new Error('Machine ID unavailable'))
                }
                const metadata = sanitizeAnonymousMetadata(auth.metadata)
                const conflictingName = hasRegisteredMachineNameConflict(deps.store.machines.getMachines(), metadata)
                if (conflictingName) {
                    return next(new Error(`Machine name "${conflictingName}" conflicts with a registered machine`))
                }
                if (!activeAnonymous && anonymousMachines.count() >= anonymousMachines.quota) {
                    return next(new Error('Anonymous machine quota exceeded'))
                }
                socket.data.anonymous = true
                socket.data.anonymousMachineId = machineId
                socket.data.anonymousSecret = secret
                socket.data.permissions = []
                return next()
            }
            return next(new Error('Invalid token'))
        }
        const result = deps.authService.authenticateCliToken(token)
        if (!result) {
            return next(new Error('Invalid token'))
        }
        socket.data.namespace = result.namespace
        socket.data.permissions = result.permissions
        socket.data.apiKeyId = result.apiKeyId
        socket.data.accessTokenId = result.accessTokenId
        next()
    })
    cliNs.on('connection', (socket) => registerCliHandlers(socket as CliSocketWithData, {
        io,
        store: deps.store,
        rpcRegistry,
        terminalRegistry,
        tunnelRegistry,
        tunnelRelay,
        anonymousMachines,
        sessionConnections,
        onSessionAlive: deps.onSessionAlive,
        onSessionEnd: deps.onSessionEnd,
        onMachineAlive: deps.onMachineAlive,
        onWebappEvent: deps.onWebappEvent
    }))

    const authenticateWebSocket = async (socket: SocketWithData, next: (err?: Error) => void) => {
        const auth = socket.handshake.auth as Record<string, unknown> | undefined
        const token = typeof auth?.token === 'string' ? auth.token : null
        if (!token) {
            return next(new Error('Missing token'))
        }

        const result = await deps.authService.verifyJwt(token)
        if (!result) {
            return next(new Error('Invalid token'))
        }
        socket.data.userId = result.userId
        socket.data.namespace = result.namespace
        socket.data.permissions = result.permissions
        socket.data.apiKeyId = result.apiKeyId
        socket.data.accessTokenId = result.accessTokenId
        // Terminals feed sessions, so they require sessions:write
        if (!hasPermission(result.permissions, 'sessions:write')) {
            return next(new Error('Insufficient permissions'))
        }
        next()
    }
    terminalNs.use(authenticateWebSocket)
    terminalNs.on('connection', (socket) => registerTerminalHandlers(socket, {
        io,
        getSession: (sessionId) => {
            return deps.getSession?.(sessionId) ?? deps.store.sessions.getSession(sessionId)
        },
        terminalRegistry,
        maxTerminalsPerSocket,
        maxTerminalsPerSession
    }))

    const omniNs = io.of('/omni')
    omniNs.use(authenticateWebSocket)
    omniNs.on('connection', (socket) => registerOmniHandlers(socket, {
        getApiKey: (namespace) => deps.store.preferences.get(namespace, 'dashscopeApiKey')
    }))

    for (const namespace of [cliNs, terminalNs, omniNs]) {
        namespace.on('connection', socket => {
            if (!socket.data.apiKeyId) return
            const release = deps.authService.trackConnection(socket.data.apiKeyId, socket.data.accessTokenId, () => socket.disconnect())
            socket.once('disconnect', release)
            if (!socket.connected) release()
        })
    }

    return { io, engine, rpcRegistry, tunnelRegistry, tunnelRelay, anonymousMachines }
}
