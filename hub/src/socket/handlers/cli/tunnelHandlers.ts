import {
    TunnelRequestPayloadSchema,
    TunnelReadyPayloadSchema,
    TunnelDataPayloadSchema,
    TunnelClosePayloadSchema,
    TunnelErrorPayloadSchema
} from '@hapi/protocol'
import type { StoredMachine, Permission } from '../../../store'
import { hasPermission } from '../../../auth/permissions'
import type { TunnelRegistry } from '../../tunnelRegistry'
import type { AnonymousMachineRegistry } from '../../anonymousMachineRegistry'
import { type TunnelRelay } from '../../../web/tunnelRelay'
import type { CliSocketWithData, SocketServer } from '../../socketTypes'
import type { AccessErrorReason, AccessResult } from './types'

type SocketNamespace = ReturnType<SocketServer['of']>

export type TunnelHandlersDeps = {
    tunnelRegistry: TunnelRegistry
    tunnelRelay: TunnelRelay
    cliNamespace: SocketNamespace
    resolveMachineAccess: (machineId: string) => AccessResult<StoredMachine>
    emitAccessError: (scope: 'session' | 'machine', id: string, reason: AccessErrorReason) => void
    anonymousMachines?: AnonymousMachineRegistry
    runnerOnly?: boolean
}

export function registerTunnelHandlers(
    socket: CliSocketWithData,
    deps: TunnelHandlersDeps
): void {
    const { tunnelRegistry, tunnelRelay, cliNamespace, resolveMachineAccess, emitAccessError, anonymousMachines, runnerOnly } = deps

    socket.on('tunnel:request', (data: unknown) => {
        const parsed = TunnelRequestPayloadSchema.safeParse(data)
        if (!parsed.success) return

        const { tunnelId, machineId, port, host } = parsed.data

        if (runnerOnly) {
            socket.emit('tunnel:error', { tunnelId, message: 'Anonymous connections cannot initiate tunnels' })
            return
        }

        // Initiating a tunnel connection requires machines:connect
        const permissions = socket.data.permissions ?? [] as Permission[]
        if (!hasPermission(permissions, 'machines:connect')) {
            socket.emit('tunnel:error', { tunnelId, message: 'Insufficient permissions: machines:connect required' })
            return
        }

        const machineAccess = resolveMachineAccess(machineId)
        if (!machineAccess.ok) {
            const isAnonymousMachine = machineAccess.reason === 'not-found' && Boolean(anonymousMachines?.get(machineId))
            if (!isAnonymousMachine) {
                emitAccessError('machine', machineId, machineAccess.reason)
                socket.emit('tunnel:error', { tunnelId, message: `Machine ${machineAccess.reason}` })
                return
            }
        }

        // Find runner socket via machine room
        const room = cliNamespace.adapter.rooms.get(`machine:${machineId}`)
        if (!room || room.size === 0) {
            socket.emit('tunnel:error', { tunnelId, message: 'Runner not connected' })
            return
        }

        // Pick a runner socket (not ourselves)
        let runnerSocketId: string | null = null
        for (const sid of room) {
            if (sid !== socket.id) {
                runnerSocketId = sid
                break
            }
        }

        if (!runnerSocketId) {
            socket.emit('tunnel:error', { tunnelId, message: 'Runner not connected' })
            return
        }

        const runnerSocket = cliNamespace.sockets.get(runnerSocketId)
        if (!runnerSocket) {
            socket.emit('tunnel:error', { tunnelId, message: 'Runner socket not found' })
            return
        }

        // Ports 0-9 are reserved (built-in SSH, browser shell, etc.)
        // and require machines:shell permission.
        // Port 0 without builtinSsh capability falls back to port 22 (system sshd).
        let resolvedPort = port
        if (port < 10) {
            if (!hasPermission(permissions, 'machines:shell')) {
                if (port === 0) {
                    resolvedPort = 22
                } else {
                    socket.emit('tunnel:error', { tunnelId, message: 'Insufficient permissions: machines:shell required' })
                    return
                }
            } else if (port === 0) {
                const caps = (runnerSocket.handshake?.auth as any)?.capabilities
                if (!caps?.builtinSsh) {
                    resolvedPort = 22
                }
            }
        }

        const entry = tunnelRegistry.register(tunnelId, machineId, resolvedPort, socket.id, runnerSocketId)
        if (!entry) {
            socket.emit('tunnel:error', { tunnelId, message: 'Tunnel ID already in use' })
            return
        }

        runnerSocket.emit('tunnel:open', { tunnelId, port: resolvedPort, ...(host ? { host } : {}) })
    })

    socket.on('tunnel:ready', (data: unknown) => {
        const parsed = TunnelReadyPayloadSchema.safeParse(data)
        if (!parsed.success) return

        const entry = tunnelRegistry.get(parsed.data.tunnelId)
        if (!entry || entry.runnerSocketId !== socket.id) return

        const connectSocket = cliNamespace.sockets.get(entry.connectSocketId)
        connectSocket?.emit('tunnel:ready', parsed.data)
        tunnelRegistry.markActivity(parsed.data.tunnelId)

        // Try to assign a pool WS for the runner side (async, fire-and-forget)
        const tunnelId = parsed.data.tunnelId
        void (async () => {
            const poolWs = await tunnelRelay.acquirePoolWs(entry.machineId)
            if (poolWs) {
                tunnelRelay.assignPoolWs(poolWs, tunnelId)
            }
        })()
    })

    socket.on('tunnel:data', (data: unknown) => {
        const parsed = TunnelDataPayloadSchema.safeParse(data)
        if (!parsed.success) return

        const entry = tunnelRegistry.get(parsed.data.tunnelId)
        if (!entry) return

        if (socket.id === entry.runnerSocketId) {
            tunnelRegistry.markActivity(parsed.data.tunnelId)
            const connectSocket = cliNamespace.sockets.get(entry.connectSocketId)
            connectSocket?.emit('tunnel:data', parsed.data)
        } else if (!runnerOnly && socket.id === entry.connectSocketId) {
            tunnelRegistry.markActivity(parsed.data.tunnelId)
            const runnerSocket = cliNamespace.sockets.get(entry.runnerSocketId)
            runnerSocket?.emit('tunnel:data', parsed.data)
        }
    })

    socket.on('tunnel:close', (data: unknown) => {
        const parsed = TunnelClosePayloadSchema.safeParse(data)
        if (!parsed.success) return

        const entry = tunnelRegistry.get(parsed.data.tunnelId)
        if (!entry) return

        const isRunner = socket.id === entry.runnerSocketId
        const isConnect = !runnerOnly && socket.id === entry.connectSocketId
        if (!isRunner && !isConnect) return

        const targetSocketId = isConnect
            ? entry.runnerSocketId
            : entry.connectSocketId
        const targetSocket = cliNamespace.sockets.get(targetSocketId)
        targetSocket?.emit('tunnel:close', parsed.data)

        tunnelRegistry.remove(parsed.data.tunnelId)
        tunnelRelay.cleanup(parsed.data.tunnelId)
    })

    socket.on('tunnel:error', (data: unknown) => {
        const parsed = TunnelErrorPayloadSchema.safeParse(data)
        if (!parsed.success) return

        const entry = tunnelRegistry.get(parsed.data.tunnelId)
        if (!entry) return

        const isRunner = socket.id === entry.runnerSocketId
        const isConnect = !runnerOnly && socket.id === entry.connectSocketId
        if (!isRunner && !isConnect) return

        if (isRunner) {
            const connectSocket = cliNamespace.sockets.get(entry.connectSocketId)
            connectSocket?.emit('tunnel:error', parsed.data)
        }

        tunnelRegistry.remove(parsed.data.tunnelId)
        tunnelRelay.cleanup(parsed.data.tunnelId)
    })
}

export function cleanupTunnelHandlers(
    socket: CliSocketWithData,
    deps: { tunnelRegistry: TunnelRegistry; tunnelRelay?: TunnelRelay; cliNamespace: SocketNamespace }
): void {
    const connectTunnels = deps.tunnelRegistry.removeByConnectSocket(socket.id)
    for (const entry of connectTunnels) {
        const runnerSocket = deps.cliNamespace.sockets.get(entry.runnerSocketId)
        runnerSocket?.emit('tunnel:close', { tunnelId: entry.tunnelId })
        deps.tunnelRelay?.cleanup(entry.tunnelId)
    }

    const runnerTunnels = deps.tunnelRegistry.removeByRunnerSocket(socket.id)
    for (const entry of runnerTunnels) {
        const connectSocket = deps.cliNamespace.sockets.get(entry.connectSocketId)
        connectSocket?.emit('tunnel:error', {
            tunnelId: entry.tunnelId,
            message: 'Runner disconnected'
        })
        deps.tunnelRelay?.cleanup(entry.tunnelId)
    }
}
