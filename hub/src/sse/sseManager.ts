import type { SyncEvent } from '../sync/syncEngine'
import type { VisibilityState } from '../visibility/visibilityTracker'
import type { VisibilityTracker } from '../visibility/visibilityTracker'

export type SSESubscription = {
    id: string
    namespace: string
    all: boolean
    sessionId: string | null
    sessionIds?: string[]
    machineId: string | null
    guest?: boolean
}

/** An owner's open web app, as `hapi inspect --list` shows it. */
export type OwnerClient = {
    id: string
    sessionId: string | null
    visible: boolean
    userAgent: string | null
    connectedAt: number
}

type SSEConnection = SSESubscription & {
    userAgent: string | null
    connectedAt: number
    send: (event: SyncEvent) => void | Promise<void>
    sendHeartbeat: () => void | Promise<void>
}

export class SSEManager {
    private readonly connections: Map<string, SSEConnection> = new Map()
    private heartbeatTimer: NodeJS.Timeout | null = null
    private readonly heartbeatMs: number
    private readonly visibilityTracker: VisibilityTracker
    private readonly pendingMessageBatches = new Map<string, Extract<SyncEvent, { type: 'messages-received' }>>()
    private messageBatchTimer: ReturnType<typeof setTimeout> | null = null

    constructor(heartbeatMs = 30_000, visibilityTracker: VisibilityTracker) {
        this.heartbeatMs = heartbeatMs
        this.visibilityTracker = visibilityTracker
    }

    subscribe(options: {
        id: string
        namespace: string
        all?: boolean
        sessionId?: string | null
        sessionIds?: string[]
        machineId?: string | null
        guest?: boolean
        userAgent?: string | null
        visibility?: VisibilityState
        send: (event: SyncEvent) => void | Promise<void>
        sendHeartbeat: () => void | Promise<void>
    }): SSESubscription {
        const subscription: SSEConnection = {
            id: options.id,
            namespace: options.namespace,
            all: Boolean(options.all),
            sessionId: options.sessionId ?? null,
            sessionIds: options.sessionIds ?? [],
            machineId: options.machineId ?? null,
            guest: Boolean(options.guest),
            userAgent: options.userAgent ?? null,
            connectedAt: Date.now(),
            send: options.send,
            sendHeartbeat: options.sendHeartbeat
        }

        this.connections.set(subscription.id, subscription)
        this.visibilityTracker.registerConnection(
            subscription.id,
            subscription.namespace,
            options.visibility ?? 'hidden'
        )
        this.ensureHeartbeat()
        return {
            id: subscription.id,
            namespace: subscription.namespace,
            all: subscription.all,
            sessionId: subscription.sessionId,
            machineId: subscription.machineId
        }
    }

    unsubscribe(id: string): void {
        this.connections.delete(id)
        this.visibilityTracker.removeConnection(id)
        if (this.connections.size === 0) {
            this.stopHeartbeat()
        }
    }

    async sendToast(namespace: string, event: Extract<SyncEvent, { type: 'toast' }>): Promise<number> {
        const deliveries: Array<Promise<{ id: string; ok: boolean }>> = []
        for (const connection of this.connections.values()) {
            if (connection.namespace !== namespace) {
                continue
            }
            if (!this.visibilityTracker.isVisibleConnection(connection.id)) {
                continue
            }

            deliveries.push(
                Promise.resolve(connection.send(event))
                    .then(() => ({ id: connection.id, ok: true }))
                    .catch(() => ({ id: connection.id, ok: false }))
            )
        }

        if (deliveries.length === 0) {
            return 0
        }

        const results = await Promise.all(deliveries)
        let successCount = 0
        for (const result of results) {
            if (result.ok) {
                successCount += 1
                continue
            }
            this.unsubscribe(result.id)
        }

        return successCount
    }

    listOwnerClients(namespace: string): OwnerClient[] {
        return [...this.connections.values()]
            .filter((connection) => connection.namespace === namespace && !connection.guest)
            .map((connection) => ({
                id: connection.id,
                sessionId: connection.sessionId,
                visible: this.visibilityTracker.isVisibleConnection(connection.id),
                userAgent: connection.userAgent,
                connectedAt: connection.connectedAt
            }))
    }

    /** Sends to one connection; false when it is gone. */
    sendTo(id: string, event: SyncEvent): boolean {
        const connection = this.connections.get(id)
        if (!connection) return false
        void Promise.resolve(connection.send(event)).catch(() => this.unsubscribe(id))
        return true
    }

    broadcast(event: SyncEvent): void {
        if (event.type === 'message-received' && event.namespace) {
            const key = `${event.namespace}\u0000${event.sessionId}`
            const pending = this.pendingMessageBatches.get(key)
            if (pending) {
                pending.messages.push(event.message)
            } else {
                this.pendingMessageBatches.set(key, {
                    type: 'messages-received',
                    namespace: event.namespace,
                    sessionId: event.sessionId,
                    messages: [event.message]
                })
            }
            if (this.messageBatchTimer === null) {
                this.messageBatchTimer = setTimeout(() => this.flushMessageBatches(), 16)
            }
            return
        }
        if (this.pendingMessageBatches.size > 0) {
            if (this.messageBatchTimer !== null) clearTimeout(this.messageBatchTimer)
            this.flushMessageBatches()
        }
        this.broadcastNow(event)
    }

    private broadcastNow(event: SyncEvent): void {
        for (const connection of this.connections.values()) {
            if (!this.shouldSend(connection, event)) {
                continue
            }

            void Promise.resolve(connection.send(event)).catch(() => {
                this.unsubscribe(connection.id)
            })
        }
    }

    stop(): void {
        this.stopHeartbeat()
        if (this.messageBatchTimer !== null) {
            clearTimeout(this.messageBatchTimer)
            this.messageBatchTimer = null
        }
        this.pendingMessageBatches.clear()
        for (const id of this.connections.keys()) {
            this.visibilityTracker.removeConnection(id)
        }
        this.connections.clear()
    }

    private flushMessageBatches(): void {
        this.messageBatchTimer = null
        const batches = [...this.pendingMessageBatches.values()]
        this.pendingMessageBatches.clear()
        for (const batch of batches) {
            this.broadcastNow(batch)
        }
    }

    private ensureHeartbeat(): void {
        if (this.heartbeatTimer || this.heartbeatMs <= 0) {
            return
        }

        this.heartbeatTimer = setInterval(() => {
            for (const connection of this.connections.values()) {
                void Promise.resolve(connection.sendHeartbeat()).catch(() => {
                    this.unsubscribe(connection.id)
                })
            }
        }, this.heartbeatMs)
    }

    private stopHeartbeat(): void {
        if (!this.heartbeatTimer) {
            return
        }

        clearInterval(this.heartbeatTimer)
        this.heartbeatTimer = null
    }

    private shouldSend(connection: SSEConnection, event: SyncEvent): boolean {
        if (event.type !== 'connection-changed') {
            const eventNamespace = event.namespace
            if (!eventNamespace || eventNamespace !== connection.namespace) {
                return false
            }
        }

        if (event.type === 'connection-changed') {
            return true
        }

        if (event.type === 'threads-updated') return true

        if (connection.all) {
            return true
        }

        if (event.type === 'message-received') {
            return connection.sessionId === event.sessionId || Boolean(connection.sessionIds?.includes(event.sessionId))
        }

        if ('sessionId' in event && (connection.sessionId === event.sessionId || connection.sessionIds?.includes(event.sessionId))) {
            return true
        }

        if ('machineId' in event && connection.machineId === event.machineId) {
            return true
        }

        return false
    }
}
