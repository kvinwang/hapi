import type { ModelMode, PermissionMode } from '@hapi/protocol/types'
import type { Store, StoredMachine, StoredSession } from '../../../store'
import type { RpcRegistry } from '../../rpcRegistry'
import type { SyncEvent } from '../../../sync/syncEngine'
import type { TerminalRegistry } from '../../terminalRegistry'
import type { TunnelRegistry } from '../../tunnelRegistry'
import {
    hasRegisteredMachineNameConflict,
    sanitizeAnonymousMetadata,
    type AnonymousMachineRegistry
} from '../../anonymousMachineRegistry'
import type { CliSocketWithData, SocketServer } from '../../socketTypes'
import type { AccessErrorReason, AccessResult } from './types'
import { hasPermission } from '../../../auth/permissions'
import type { TunnelRelay } from '../../../web/tunnelRelay'
import { registerMachineHandlers } from './machineHandlers'
import { registerRpcHandlers } from './rpcHandlers'
import { registerSessionHandlers } from './sessionHandlers'
import { cleanupTerminalHandlers, registerTerminalHandlers } from './terminalHandlers'
import { cleanupTunnelHandlers, registerTunnelHandlers } from './tunnelHandlers'
import type { SessionConnections } from '../../sessionConnections'

type SessionAlivePayload = {
    sid: string
    time: number
    thinking?: boolean
    mode?: 'local' | 'remote'
    permissionMode?: PermissionMode
    modelMode?: ModelMode
}

type SessionEndPayload = {
    sid: string
    time: number
}

type MachineAlivePayload = {
    machineId: string
    time: number
}

export type CliHandlersDeps = {
    io: SocketServer
    store: Store
    rpcRegistry: RpcRegistry
    terminalRegistry: TerminalRegistry
    tunnelRegistry: TunnelRegistry
    tunnelRelay: TunnelRelay
    anonymousMachines?: AnonymousMachineRegistry
    sessionConnections: SessionConnections
    onSessionAlive?: (payload: SessionAlivePayload) => void
    onSessionEnd?: (payload: SessionEndPayload) => void
    onMachineAlive?: (payload: MachineAlivePayload) => void
    onWebappEvent?: (event: SyncEvent) => void
}

function registerAnonymousCliHandlers(socket: CliSocketWithData, deps: CliHandlersDeps): void {
    const { io, store, tunnelRegistry, tunnelRelay, anonymousMachines } = deps
    const cliNamespace = io.of('/cli')
    const machineId = socket.data.anonymousMachineId
    const secret = socket.data.anonymousSecret
    delete socket.data.anonymousSecret

    if (!anonymousMachines || !machineId || !secret) {
        socket.emit('error', { message: 'Anonymous connections are unavailable' })
        socket.disconnect(true)
        return
    }

    if (store.machines.getMachine(machineId)) {
        socket.emit('error', { message: 'Machine ID unavailable', code: 'access-denied', scope: 'machine', id: machineId })
        socket.disconnect(true)
        return
    }

    const activeAnonymous = anonymousMachines.get(machineId)
    if (!activeAnonymous && (cliNamespace.adapter.rooms.get(`machine:${machineId}`)?.size ?? 0) > 0) {
        socket.emit('error', { message: 'Machine ID unavailable', code: 'access-denied', scope: 'machine', id: machineId })
        socket.disconnect(true)
        return
    }

    const auth = socket.handshake.auth as Record<string, unknown> | undefined
    const metadata = sanitizeAnonymousMetadata(auth?.metadata)
    const conflictingName = hasRegisteredMachineNameConflict(store.machines.getMachines(), metadata)
    if (conflictingName) {
        socket.emit('error', {
            message: `Machine name "${conflictingName}" conflicts with a registered machine`,
            code: 'access-denied',
            scope: 'machine',
            id: machineId
        })
        socket.disconnect(true)
        return
    }

    if (!store.anonymousMachines.canAuthenticate(machineId, secret).ok) {
        socket.emit('error', { message: 'Invalid anonymous machine secret', code: 'access-denied', scope: 'machine', id: machineId })
        socket.disconnect(true)
        return
    }

    if (!activeAnonymous && anonymousMachines.count() >= anonymousMachines.quota) {
        const message = anonymousMachines.quota <= 0
            ? 'Anonymous connections are disabled'
            : 'Anonymous machine quota exceeded'
        socket.emit('error', { message })
        socket.disconnect(true)
        return
    }

    if (!store.anonymousMachines.registerOrVerify(machineId, secret, metadata, anonymousMachines.activeMachineIds())) {
        socket.emit('error', { message: 'Invalid anonymous machine secret', code: 'access-denied', scope: 'machine', id: machineId })
        socket.disconnect(true)
        return
    }

    const username = typeof auth?.username === 'string' && auth.username.trim()
        ? auth.username.trim().slice(0, 64)
        : undefined

    const registration = anonymousMachines.register({
        machineId,
        socketId: socket.id,
        metadata,
        username,
        replaceExisting: true
    })

    if (!registration.ok) {
        const message = registration.reason === 'quota-exceeded'
            ? 'Anonymous machine quota exceeded'
            : registration.reason === 'disabled'
                ? 'Anonymous connections are disabled'
                : 'Machine ID unavailable'
        socket.emit('error', { message })
        socket.disconnect(true)
        return
    }

    if (registration.replacedSocketId && registration.replacedSocketId !== socket.id) {
        const existingSocket = cliNamespace.sockets.get(registration.replacedSocketId)
        tunnelRelay.removeAllPoolWs(machineId)
        if (existingSocket) {
            void existingSocket.leave(`machine:${machineId}`)
            existingSocket.emit('replaced', { reason: 'Another runner connected for this machine' })
            existingSocket.disconnect(true)
        }
    }

    socket.join(`machine:${machineId}`)
    if (username) {
        ;(socket.data as any).username = username
    }

    socket.emit('hub:hello', {
        capabilities: { wsPool: true },
        anonymous: {
            machineId,
            tunnelToken: registration.entry.tunnelToken
        }
    })

    // Anonymous runners can ONLY serve inbound tunnels to their own machine.
    registerTunnelHandlers(socket, {
        tunnelRegistry,
        tunnelRelay,
        cliNamespace,
        resolveMachineAccess: () => ({ ok: false, reason: 'access-denied' }),
        emitAccessError: () => {},
        runnerOnly: true
    })

    socket.on('machine-alive', (data: MachineAlivePayload) => {
        if (!data || data.machineId !== machineId || typeof data.time !== 'number') {
            return
        }
        anonymousMachines.touch(machineId, data.time)
    })

    socket.on('machine-update-state', (data, cb) => {
        if (!data || data.machineId !== machineId) {
            cb({ result: 'error', reason: 'access-denied' })
            return
        }
        anonymousMachines.touch(machineId)
        cb({ result: 'success', version: 1, runnerState: null })
    })

    socket.on('ping', (callback: () => void) => {
        callback()
    })

    let cleanedUp = false
    const cleanup = () => {
        if (cleanedUp) return
        cleanedUp = true
        const removed = anonymousMachines.unregisterBySocketId(socket.id)
        cleanupTunnelHandlers(socket, { tunnelRegistry, tunnelRelay, cliNamespace })
        if (removed) {
            tunnelRelay.removeAllPoolWs(machineId)
        }
    }

    socket.on('disconnect', cleanup)
    if (!socket.connected) {
        cleanup()
    }
}

export function registerCliHandlers(socket: CliSocketWithData, deps: CliHandlersDeps): void {
    if (socket.data.anonymous) {
        registerAnonymousCliHandlers(socket, deps)
        return
    }

    const { io, store, rpcRegistry, terminalRegistry, tunnelRegistry, tunnelRelay, anonymousMachines, sessionConnections, onSessionAlive, onSessionEnd, onMachineAlive, onWebappEvent } = deps
    const terminalNamespace = io.of('/terminal')
    const namespace = typeof socket.data.namespace === 'string' ? socket.data.namespace : null

    const resolveSessionAccess = (sessionId: string): AccessResult<StoredSession> => {
        if (!namespace) {
            return { ok: false, reason: 'namespace-missing' }
        }
        const session = store.sessions.getSessionByNamespace(sessionId, namespace)
        if (session) {
            return { ok: true, value: session }
        }
        if (store.sessions.getSession(sessionId)) {
            return { ok: false, reason: 'access-denied' }
        }
        return { ok: false, reason: 'not-found' }
    }

    const resolveMachineAccess = (machineId: string): AccessResult<StoredMachine> => {
        if (!namespace) {
            return { ok: false, reason: 'namespace-missing' }
        }
        const machine = store.machines.getMachineByNamespace(machineId, namespace)
        if (machine) {
            return { ok: true, value: machine }
        }
        if (store.machines.getMachine(machineId)) {
            return { ok: false, reason: 'access-denied' }
        }
        return { ok: false, reason: 'not-found' }
    }

    const permissions = socket.data.permissions ?? []
    const canWriteSessions = hasPermission(permissions, 'sessions:write')
    const canWriteMachines = hasPermission(permissions, 'machines:write')
    const canConnect = hasPermission(permissions, 'machines:connect')

    const auth = socket.handshake.auth as Record<string, unknown> | undefined
    const sessionId = typeof auth?.sessionId === 'string' ? auth.sessionId : null
    if (sessionId && canWriteSessions && resolveSessionAccess(sessionId).ok) {
        // A resumed session reuses its HAPI session id. Record the newest
        // connection before joining so a late session-end from the process it
        // replaced cannot mark the resumed process inactive.
        sessionConnections.claim(sessionId, socket.id)
        socket.use((_packet, next) => {
            if (sessionConnections.isCurrent(sessionId, socket.id)) next()
        })
        const cliNamespace = io.of('/cli')
        const room = `session:${sessionId}`
        for (const existingId of cliNamespace.adapter.rooms.get(room) ?? []) {
            const existing = cliNamespace.sockets.get(existingId)
            if (!existing || existing.id === socket.id) continue
            // Stop delivery and RPC routing before the outgoing process starts asynchronous cleanup.
            void existing.leave(room)
            rpcRegistry.unregisterAll(existing)
            void existing.timeout(5_000).emitWithAck('rpc-request', {
                method: `${sessionId}:killSession`,
                params: '{}'
            }).catch(() => {}).finally(() => existing.disconnect(true))
        }
        socket.join(room)
    }

    const machineId = typeof auth?.machineId === 'string' ? auth.machineId : null
    const clientType = typeof auth?.clientType === 'string' ? auth.clientType : null
    // Only runners (machine-scoped) join the machine room — tunnel clients must not,
    // otherwise tunnel:open may be emitted to the wrong socket.
    if (machineId && canWriteMachines && clientType !== 'tunnel' && resolveMachineAccess(machineId).ok) {
        // Kick any existing runner for this machine to prevent routing ambiguity
        const cliNs = io.of('/cli')
        const room = cliNs.adapter.rooms.get(`machine:${machineId}`)
        if (room) {
            for (const existingSid of room) {
                if (existingSid !== socket.id) {
                    const existingSocket = cliNs.sockets.get(existingSid)
                    if (existingSocket) {
                        existingSocket.emit('replaced', { reason: 'Another runner connected for this machine' })
                        existingSocket.disconnect(true)
                    }
                }
            }
        }
        socket.join(`machine:${machineId}`)
        // Store username from auth handshake
        const username = typeof auth?.username === 'string' ? auth.username : null
        if (username) {
            ;(socket.data as any).username = username
        }
        // Declare hub capabilities so runner can start pool WS connections
        socket.emit('hub:hello', { capabilities: { wsPool: true } })
    }

    const emitAccessError = (scope: 'session' | 'machine', id: string, reason: AccessErrorReason) => {
        const message = reason === 'access-denied'
            ? `${scope} access denied`
            : reason === 'not-found'
                ? `${scope} not found`
                : 'Namespace missing'
        socket.emit('error', { message, code: reason, scope, id })
    }

    // RPC handlers are unconditional — RPC is a generic transport used by
    // sessions (spawn-happy-session), machines (import-ssh-key), etc.
    registerRpcHandlers(socket, rpcRegistry)

    // Session-related handlers require sessions:write
    if (canWriteSessions) {
        registerSessionHandlers(socket, {
            store,
            resolveSessionAccess,
            emitAccessError,
            onSessionAlive,
            onSessionEnd: (payload) => {
                if (!sessionConnections.isCurrent(payload.sid, socket.id)) {
                    return
                }
                onSessionEnd?.(payload)
            },
            onWebappEvent
        })
        registerTerminalHandlers(socket, {
            terminalRegistry,
            terminalNamespace,
            resolveSessionAccess,
            emitAccessError
        })
    }

    // Machine-related handlers require machines:write
    if (canWriteMachines) {
        registerMachineHandlers(socket, {
            store,
            resolveMachineAccess,
            emitAccessError,
            onMachineAlive,
            onWebappEvent
        })
    }

    const cliNamespace = io.of('/cli')
    // Tunnel handlers: machines:write for runners, machines:connect for initiating connections
    if (canWriteMachines || canConnect) {
        registerTunnelHandlers(socket, {
            tunnelRegistry,
            tunnelRelay,
            cliNamespace,
            resolveMachineAccess,
            emitAccessError,
            anonymousMachines
        })
    }

    socket.on('ping', (callback: () => void) => {
        callback()
    })

    socket.on('disconnect', () => {
        if (sessionId) {
            sessionConnections.release(sessionId, socket.id)
        }
        rpcRegistry.unregisterAll(socket)
        cleanupTerminalHandlers(socket, { terminalRegistry, terminalNamespace })
        cleanupTunnelHandlers(socket, { tunnelRegistry, tunnelRelay, cliNamespace })
        if (machineId && canWriteMachines) {
            tunnelRelay.removeAllPoolWs(machineId)
        }
    })
}
