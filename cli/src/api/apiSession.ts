import { compactAgentState } from './compactAgentState'
import { EventEmitter } from 'node:events'
import { retrySocketAuthentication } from './socketReconnect'
import { randomUUID } from 'node:crypto'
import { io, type Socket } from 'socket.io-client'
import axios from 'axios'
import type { ZodType } from 'zod'
import { logger } from '@/ui/logger'
import { backoff } from '@/utils/time'
import { apiValidationError } from '@/utils/errorUtils'
import { AsyncLock } from '@/utils/lock'
import type { RawJSONLines } from '@/claude/types'
import { configuration } from '@/configuration'
import type { ClientToServerEvents, ServerToClientEvents, Update } from '@hapi/protocol'
import {
    TerminalClosePayloadSchema,
    TerminalOpenPayloadSchema,
    TerminalResizePayloadSchema,
    TerminalWritePayloadSchema
} from '@hapi/protocol'
import type {
    AgentState,
    MessageContent,
    MessageMeta,
    Metadata,
    Session,
    SessionModelMode,
    SessionPermissionMode,
    UserMessage
} from './types'
import { AgentStateSchema, CliMessagesResponseSchema, MetadataSchema, UserMessageSchema } from './types'
import { RpcHandlerManager } from './rpc/RpcHandlerManager'
import { registerCommonHandlers } from '../modules/common/registerCommonHandlers'
import { cleanupUploadDir } from '../modules/common/handlers/uploads'
import { TerminalManager } from '@/terminal/TerminalManager'
import { applyVersionedAck } from './versionedUpdate'
import { buildHubRequestHeaders, buildSocketIoExtraHeaderOptions } from './hubExtraHeaders'

/**
 * XML tags that Claude Code injects as `type:'user'` messages.
 * These are internal bookkeeping, not text the human actually typed.
 */
const SYSTEM_INJECTION_PREFIXES = [
    '<task-notification>',
    '<command-name>',
    '<local-command-caveat>',
    '<system-reminder>',
]

/**
 * Returns true if a JSONL message should be classified as a user-role message
 * (i.e., text typed by a real human) rather than an agent-role message.
 *
 * Claude Code injects system messages (task notifications, command caveats, …)
 * into the JSONL log as `type:'user'` entries so the model sees them in
 * context.  All metadata fields (`userType`, `isMeta`, …) are identical to
 * genuine user messages, so the only reliable signal is the message content
 * itself: injected messages always start with a well-known XML tag.
 */
export function isExternalUserMessage(body: RawJSONLines): body is Extract<RawJSONLines, { type: 'user' }> & { message: { content: string } } {
    if (body.type !== 'user') return false
    if (typeof body.message.content !== 'string') return false
    if (body.isSidechain === true) return false
    if (body.isMeta === true) return false

    const trimmed = body.message.content.trimStart()
    for (const prefix of SYSTEM_INJECTION_PREFIXES) {
        if (trimmed.startsWith(prefix)) return false
    }
    return true
}

export type VersionedMetadata = { sid: string; metadata: Metadata | null; version: number }

export class ApiSessionClient extends EventEmitter {
    private readonly token: string
    readonly sessionId: string
    private metadata: Metadata | null
    private metadataVersion: number
    private agentState: AgentState | null
    private agentStateVersion: number
    private readonly socket: Socket<ServerToClientEvents, ClientToServerEvents>
    private readonly stopAuthenticationRetry: () => void
    private threadInputQueue: Promise<void> = Promise.resolve()
    private threadContext = ''
    private threadContextLoadedAt = 0
    private threadContextRequest: Promise<string> | null = null
    private threadContextRevision = '[]'
    private lastThreadNoticeRevision = '[]'
    private pendingMessages: UserMessage[] = []
    private pendingMessageCallback: ((message: UserMessage) => void) | null = null
    private lastSeenMessageSeq: number | null = null
    /** User-role messages this process wrote (compaction summaries, terminal prompts): a reconnect backfill must not feed them back as input. */
    private readonly ownUserMessages = new Set<string>()
    private backfillInFlight: Promise<void> | null = null
    private needsBackfill = false
    private hasConnectedOnce = false
    private outboundEmitCount = 0
    private outboundLastEmitAt: number | null = null
    readonly rpcHandlerManager: RpcHandlerManager
    private readonly terminalManager: TerminalManager
    private agentStateLock = new AsyncLock()
    private metadataLock = new AsyncLock()

    constructor(token: string, session: Session) {
        super()
        this.token = token
        this.sessionId = session.id
        this.metadata = session.metadata
        this.metadataVersion = session.metadataVersion
        this.agentState = session.agentState
        this.agentStateVersion = session.agentStateVersion

        this.rpcHandlerManager = new RpcHandlerManager({
            scopePrefix: this.sessionId,
            logger: (msg, data) => logger.debug(msg, data)
        })

        if (this.metadata?.path) {
            registerCommonHandlers(this.rpcHandlerManager, this.metadata.path)
        }

        this.socket = io(`${configuration.apiUrl}/cli`, {
            auth: {
                token: this.token,
                clientType: 'session-scoped' as const,
                sessionId: this.sessionId
            },
            path: '/socket.io/',
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,
            transports: ['websocket'],
            autoConnect: false,
            ...buildSocketIoExtraHeaderOptions()
        })

        this.stopAuthenticationRetry = retrySocketAuthentication(this.socket)

        this.terminalManager = new TerminalManager({
            sessionId: this.sessionId,
            getSessionPath: () => this.metadata?.path ?? null,
            onReady: (payload) => this.socket.emit('terminal:ready', payload),
            onOutput: (payload) => this.socket.emit('terminal:output', payload),
            onExit: (payload) => this.socket.emit('terminal:exit', payload),
            onError: (payload) => this.socket.emit('terminal:error', payload)
        })

        this.socket.on('thread-context', ({ context, revision }) => {
            if (typeof context !== 'string' || typeof revision !== 'string') return
            this.threadContextRevision = revision
            this.threadContext = context
            this.threadContextLoadedAt = Date.now()
        })
        this.socket.on('connect', () => {
            void this.getThreadContext(true)

            logger.debug('Socket connected successfully')
            this.rpcHandlerManager.onSocketConnect(this.socket)
            if (this.hasConnectedOnce) {
                this.needsBackfill = true
            }
            void this.backfillIfNeeded()
            this.hasConnectedOnce = true
            this.socket.emit('session-alive', {
                sid: this.sessionId,
                time: Date.now(),
                thinking: false
            })
        })

        this.socket.on('rpc-request', async (data: { method: string; params: string }, callback: (response: string) => void) => {
            callback(await this.rpcHandlerManager.handleRequest(data))
        })

        this.socket.on('disconnect', (reason) => {
            logger.debug('[API] Socket disconnected:', reason)
            this.rpcHandlerManager.onSocketDisconnect()
            this.terminalManager.closeAll()
            if (this.hasConnectedOnce) {
                this.needsBackfill = true
            }
        })

        this.socket.on('connect_error', (error) => {
            logger.debug('[API] Socket connection error:', error.message)
            this.rpcHandlerManager.onSocketDisconnect()
        })

        this.socket.on('error', (payload) => {
            logger.debug('[API] Socket error:', payload)
        })

        const handleTerminalEvent = <T extends { sessionId: string }>(
            schema: ZodType<T>,
            handler: (payload: T) => void
        ) => (data: unknown) => {
            const parsed = schema.safeParse(data)
            if (!parsed.success) {
                return
            }
            if (parsed.data.sessionId !== this.sessionId) {
                return
            }
            handler(parsed.data)
        }

        this.socket.on('terminal:open', handleTerminalEvent(TerminalOpenPayloadSchema, (payload) => {
            this.terminalManager.create(payload.terminalId, payload.cols, payload.rows)
        }))

        this.socket.on('terminal:write', handleTerminalEvent(TerminalWritePayloadSchema, (payload) => {
            this.terminalManager.write(payload.terminalId, payload.data)
        }))

        this.socket.on('terminal:resize', handleTerminalEvent(TerminalResizePayloadSchema, (payload) => {
            this.terminalManager.resize(payload.terminalId, payload.cols, payload.rows)
        }))

        this.socket.on('terminal:close', handleTerminalEvent(TerminalClosePayloadSchema, (payload) => {
            this.terminalManager.close(payload.terminalId)
        }))

        this.socket.on('update', (data: Update) => {
            try {
                if (!data.body) return

                if (data.body.t === 'new-message') {
                    this.handleIncomingMessage(data.body.message)
                    return
                }

                if (data.body.t === 'update-session') {
                    if (data.body.metadata && data.body.metadata.version > this.metadataVersion) {
                        const parsed = MetadataSchema.safeParse(data.body.metadata.value)
                        if (parsed.success) {
                            this.metadata = parsed.data
                        } else {
                            logger.debug('[API] Ignoring invalid metadata update', { version: data.body.metadata.version })
                        }
                        this.metadataVersion = data.body.metadata.version
                    }
                    if (data.body.agentState && data.body.agentState.version > this.agentStateVersion) {
                        const next = data.body.agentState.value
                        if (next == null) {
                            this.agentState = null
                        } else {
                            const parsed = AgentStateSchema.safeParse(next)
                            if (parsed.success) {
                                this.agentState = parsed.data
                            } else {
                                logger.debug('[API] Ignoring invalid agentState update', { version: data.body.agentState.version })
                            }
                        }
                        this.agentStateVersion = data.body.agentState.version
                    }
                    return
                }

                this.emit('message', data.body)
            } catch (error) {
                logger.debug('[SOCKET] [UPDATE] [ERROR] Error handling update', { error })
            }
        })

        this.socket.connect()
    }

    async getThreadContext(force = false): Promise<string> {
        if (!force && Date.now() - this.threadContextLoadedAt < 2_000) return this.threadContext
        if (this.threadContextRequest) return this.threadContextRequest
        this.threadContextRequest = axios.get<{ context: string; revision: string }>(`${configuration.apiUrl}/cli/threads/context`, {
            params: { sessionId: this.sessionId },
            headers: buildHubRequestHeaders({ Authorization: `Bearer ${this.token}` }),
            timeout: 2_000
        }).then(response => {
            this.threadContextRevision = response.data.revision
            this.threadContext = typeof response.data.context === 'string' ? response.data.context : ''
            this.threadContextLoadedAt = Date.now()
            return this.threadContext
        }).catch(() => this.threadContext).finally(() => { this.threadContextRequest = null })
        return this.threadContextRequest
    }

    async getThreadNotice(always = false): Promise<string> {
        const context = await this.getThreadContext()
        if (!always && this.threadContextRevision === this.lastThreadNoticeRevision) return ''
        this.lastThreadNoticeRevision = this.threadContextRevision
        return context
    }

    onUserMessage(callback: (data: UserMessage) => void): void {
        this.pendingMessageCallback = callback
        while (this.pendingMessages.length > 0) {
            callback(this.pendingMessages.shift()!)
        }
    }

    private enqueueUserMessage(message: UserMessage): void {
        if (this.pendingMessageCallback) {
            this.pendingMessageCallback(message)
        } else {
            this.pendingMessages.push(message)
        }
    }

    private handleIncomingMessage(message: { seq?: number; localId?: string | null; content: unknown }): void {
        const seq = typeof message.seq === 'number' ? message.seq : null
        if (seq !== null) {
            if (this.lastSeenMessageSeq !== null && seq <= this.lastSeenMessageSeq) {
                return
            }
            this.lastSeenMessageSeq = seq
        }
        if (message.localId && this.ownUserMessages.delete(message.localId)) {
            return
        }

        const userResult = UserMessageSchema.safeParse(message.content)
        if (userResult.success) {
            this.threadInputQueue = this.threadInputQueue.then(async () => {
                const context = userResult.data.content.text.trimStart().startsWith('/') ? '' : await this.getThreadContext(true)
                this.lastThreadNoticeRevision = this.threadContextRevision
                const input = userResult.data
                this.enqueueUserMessage(context && this.metadata?.flavor !== 'claude' ? {
                    ...input,
                    content: { ...input.content, text: `[HAPI thread context]\n${context}\n[/HAPI thread context]\n\n${input.content.text}` }
                } : input)
            }).catch(error => logger.debug('Thread context delivery failed', error))
            return
        }

        this.emit('message', message.content)
    }

    private async backfillIfNeeded(): Promise<void> {
        if (!this.needsBackfill) {
            return
        }
        try {
            await this.backfillMessages()
            this.needsBackfill = false
        } catch (error) {
            logger.debug('[API] Backfill failed', error)
            this.needsBackfill = true
        }
    }

    private async backfillMessages(): Promise<void> {
        if (this.backfillInFlight) {
            await this.backfillInFlight
            return
        }

        const startSeq = this.lastSeenMessageSeq
        if (startSeq === null) {
            logger.debug('[API] Skipping backfill because no last-seen message sequence is available')
            return
        }

        const limit = 200
        const run = async () => {
            let cursor = startSeq
            while (true) {
                const response = await axios.get(
                    `${configuration.apiUrl}/cli/sessions/${encodeURIComponent(this.sessionId)}/messages`,
                    {
                        params: { afterSeq: cursor, limit },
                        headers: buildHubRequestHeaders({
                            Authorization: `Bearer ${this.token}`,
                            'Content-Type': 'application/json'
                        }),
                        timeout: 15_000
                    }
                )

                const parsed = CliMessagesResponseSchema.safeParse(response.data)
                if (!parsed.success) {
                    throw apiValidationError('Invalid /cli/sessions/:id/messages response', response)
                }

                const messages = parsed.data.messages
                if (messages.length === 0) {
                    break
                }

                let maxSeq = cursor
                for (const message of messages) {
                    if (typeof message.seq === 'number') {
                        if (message.seq > maxSeq) {
                            maxSeq = message.seq
                        }
                    }
                    this.handleIncomingMessage(message)
                }

                const observedSeq = this.lastSeenMessageSeq ?? maxSeq
                const nextCursor = Math.max(maxSeq, observedSeq)
                if (nextCursor <= cursor) {
                    logger.debug('[API] Backfill stopped due to non-advancing cursor', {
                        cursor,
                        maxSeq,
                        observedSeq
                    })
                    break
                }

                cursor = nextCursor
                if (messages.length < limit) {
                    break
                }
            }
        }

        this.backfillInFlight = run().finally(() => {
            this.backfillInFlight = null
        })

        await this.backfillInFlight
    }

    private ownUserMessage(localId: string = randomUUID()): string {
        this.ownUserMessages.add(localId)
        if (this.ownUserMessages.size > 1000) this.ownUserMessages.delete(this.ownUserMessages.values().next().value!)
        return localId
    }

    getMetadata(): Metadata | null {
        return this.metadata
    }

    /** `sid` targets another session of this namespace, e.g. a subagent's child session. */
    sendClaudeSessionMessage(body: RawJSONLines, sid: string = this.sessionId, requestedModel?: string): void {
        let content: MessageContent

        if (isExternalUserMessage(body)) {
            content = {
                role: 'user',
                content: {
                    type: 'text',
                    text: body.message.content
                },
                meta: {
                    sentFrom: 'cli'
                }
            }
        } else {
            content = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: body
                },
                meta: {
                    ...(requestedModel ? { requestedModel } : {}),
                    sentFrom: 'cli'
                }
            }
        }

        this.socket.emit('message', {
            sid,
            message: content,
            localId: content.role === 'user' ? this.ownUserMessage(body.uuid) : body.uuid
        })
        this.logOutgoingEmit('message', {
            channel: 'claude',
            bodyType: body.type,
            localId: body.uuid ?? null
        })

        if (sid === this.sessionId && body.type === 'summary' && 'summary' in body && 'leafUuid' in body) {
            this.updateMetadata((metadata) => ({
                ...metadata,
                summary: {
                    text: body.summary,
                    updatedAt: Date.now()
                }
            }))
        }
    }

    sendUserMessage(text: string, meta?: MessageMeta): void {
        if (!text) {
            return
        }

        const content: MessageContent = {
            role: 'user',
            content: {
                type: 'text',
                text
            },
            meta: {
                sentFrom: 'cli',
                ...(meta ?? {})
            }
        }

        this.socket.emit('message', {
            sid: this.sessionId,
            message: content,
            localId: this.ownUserMessage()
        })
        this.logOutgoingEmit('message', {
            channel: 'user'
        })
    }

    sendCodexMessage(body: unknown, sid: string = this.sessionId): void {
        const content = {
            role: 'agent',
            content: {
                type: 'codex',
                data: body
            },
            meta: {
                sentFrom: 'cli'
            }
        }
        this.socket.emit('message', {
            sid,
            message: content
        })
        this.logOutgoingEmit('message', {
            channel: 'codex'
        })
    }

    sendSessionEvent(event: {
        type: 'switch'
        mode: 'local' | 'remote'
    } | {
        type: 'message'
        message: string
    } | {
        type: 'permission-mode-changed'
        mode: SessionPermissionMode
    } | {
        type: 'ready'
    }, id?: string): void {
        const content = {
            role: 'agent',
            content: {
                id: id ?? randomUUID(),
                type: 'event',
                data: event
            }
        }

        this.socket.emit('message', {
            sid: this.sessionId,
            message: content
        })
        this.logOutgoingEmit('message', {
            channel: 'session-event',
            eventType: event.type,
            eventId: content.content.id
        }, { always: event.type === 'ready' })
    }

    keepAlive(
        thinking: boolean,
        mode: 'local' | 'remote',
        runtime?: {
            permissionMode?: SessionPermissionMode
            modelMode?: SessionModelMode
            effortMode?: import('@hapi/protocol/types').EffortMode
        },
        options?: { important?: boolean }
    ): void {
        const payload = {
            sid: this.sessionId,
            time: Date.now(),
            thinking,
            mode,
            ...(runtime ?? {})
        }

        if (options?.important) {
            this.socket.emit('session-alive', payload)
            return
        }

        this.socket.volatile.emit('session-alive', payload)
    }

    sendSessionDeath(): void {
        void cleanupUploadDir(this.sessionId)
        this.socket.emit('session-end', { sid: this.sessionId, time: Date.now() })
        this.logOutgoingEmit('session-end', undefined, { always: true })
    }

    getDebugState(): {
        sessionId: string
        hasConnectedOnce: boolean
        needsBackfill: boolean
        lastSeenMessageSeq: number | null
        pendingUserMessageCount: number
        metadataVersion: number
        agentStateVersion: number
        outboundEmitCount: number
        outboundLastEmitAt: number | null
        socket: {
            connected: boolean
            socketId: string | null
            sendBufferLength: number | null
            transportName: string | null
            transportWritable: boolean | null
            engineReadyState: string | null
        }
    } {
        return {
            sessionId: this.sessionId,
            hasConnectedOnce: this.hasConnectedOnce,
            needsBackfill: this.needsBackfill,
            lastSeenMessageSeq: this.lastSeenMessageSeq,
            pendingUserMessageCount: this.pendingMessages.length,
            metadataVersion: this.metadataVersion,
            agentStateVersion: this.agentStateVersion,
            outboundEmitCount: this.outboundEmitCount,
            outboundLastEmitAt: this.outboundLastEmitAt,
            socket: this.getSocketDebugState()
        }
    }

    updateMetadata(handler: (metadata: Metadata) => Metadata): void {
        this.metadataLock.inLock(() => this.writeMetadata(
            this.sessionId,
            () => ({ metadata: this.metadata, version: this.metadataVersion }),
            (metadata, version) => {
                this.metadata = metadata
                this.metadataVersion = version
            },
            handler
        ))
    }

    /** Versioned metadata update of another session in this namespace, e.g. a subagent's child session. */
    updateSessionMetadata(target: VersionedMetadata, handler: (metadata: Metadata) => Metadata): Promise<void> {
        return this.writeMetadata(
            target.sid,
            () => target,
            (metadata, version) => {
                target.metadata = metadata
                target.version = version
            },
            handler
        )
    }

    private writeMetadata(
        sid: string,
        read: () => { metadata: Metadata | null; version: number },
        write: (metadata: Metadata | null, version: number) => void,
        handler: (metadata: Metadata) => Metadata
    ): Promise<void> {
        return backoff(async () => {
            const current = read()
            const answer = await this.socket.emitWithAck('update-metadata', {
                sid,
                expectedVersion: current.version,
                metadata: handler(current.metadata ?? ({} as Metadata))
            }) as unknown

            let metadata = current.metadata
            applyVersionedAck(answer, {
                valueKey: 'metadata',
                parseValue: (value) => {
                    const parsed = MetadataSchema.safeParse(value)
                    return parsed.success ? parsed.data : null
                },
                applyValue: (value) => {
                    metadata = value
                },
                applyVersion: (version) => {
                    write(metadata, version)
                },
                logInvalidValue: (context, version) => {
                    const suffix = context === 'success' ? 'ack' : 'version-mismatch ack'
                    logger.debug(`[API] Ignoring invalid metadata value from ${suffix}`, { version })
                },
                invalidResponseMessage: 'Invalid update-metadata response',
                errorMessage: 'Metadata update failed',
                versionMismatchMessage: 'Metadata version mismatch'
            })
        })
    }

    updateAgentState(handler: (state: AgentState) => AgentState): void {
        this.agentStateLock.inLock(async () => {
            await backoff(async () => {
                const current = this.agentState ?? ({} as AgentState)
                const updated = compactAgentState(handler(current))

                const answer = await this.socket.emitWithAck('update-state', {
                    sid: this.sessionId,
                    expectedVersion: this.agentStateVersion,
                    agentState: updated
                }) as unknown

                applyVersionedAck(answer, {
                    valueKey: 'agentState',
                    parseValue: (value) => {
                        const parsed = AgentStateSchema.safeParse(value)
                        return parsed.success ? parsed.data : null
                    },
                    applyValue: (value) => {
                        this.agentState = value
                    },
                    applyVersion: (version) => {
                        this.agentStateVersion = version
                    },
                    logInvalidValue: (context, version) => {
                        const suffix = context === 'success' ? 'ack' : 'version-mismatch ack'
                        logger.debug(`[API] Ignoring invalid agentState value from ${suffix}`, { version })
                    },
                    invalidResponseMessage: 'Invalid update-state response',
                    errorMessage: 'Agent state update failed',
                    versionMismatchMessage: 'Agent state version mismatch'
                })
            })
        })
    }

    private async waitForConnected(timeoutMs: number): Promise<boolean> {
        if (this.socket.connected) {
            return true
        }

        this.socket.connect()

        return await new Promise<boolean>((resolve) => {
            let settled = false

            const cleanup = () => {
                this.socket.off('connect', onConnect)
                clearTimeout(timeout)
            }

            const onConnect = () => {
                if (settled) return
                settled = true
                cleanup()
                resolve(true)
            }

            const timeout = setTimeout(() => {
                if (settled) return
                settled = true
                cleanup()
                resolve(false)
            }, Math.max(0, timeoutMs))

            this.socket.on('connect', onConnect)
        })
    }

    private async drainLock(lock: AsyncLock, timeoutMs: number): Promise<boolean> {
        if (timeoutMs <= 0) {
            return false
        }

        return await new Promise<boolean>((resolve) => {
            let settled = false
            let timeout: ReturnType<typeof setTimeout> | null = null

            const finish = (value: boolean) => {
                if (settled) return
                settled = true
                if (timeout) {
                    clearTimeout(timeout)
                }
                resolve(value)
            }

            timeout = setTimeout(() => finish(false), timeoutMs)

            lock.inLock(async () => { })
                .then(() => finish(true))
                .catch(() => finish(false))
        })
    }

    async flush(options?: { timeoutMs?: number }): Promise<void> {
        const deadlineMs = Date.now() + (options?.timeoutMs ?? 5_000)

        const remainingMs = () => Math.max(0, deadlineMs - Date.now())

        await this.drainLock(this.metadataLock, remainingMs())
        await this.drainLock(this.agentStateLock, remainingMs())

        if (remainingMs() === 0) {
            return
        }

        const connected = await this.waitForConnected(remainingMs())
        if (!connected) {
            return
        }

        const pingTimeoutMs = remainingMs()
        if (pingTimeoutMs === 0) {
            return
        }

        try {
            await this.socket.timeout(pingTimeoutMs).emitWithAck('ping')
        } catch {
            // best effort
        }
    }

    close(): void {
        this.stopAuthenticationRetry()
        this.rpcHandlerManager.onSocketDisconnect()
        this.terminalManager.closeAll()
        this.socket.disconnect()
    }

    private getSocketDebugState(): {
        connected: boolean
        socketId: string | null
        sendBufferLength: number | null
        transportName: string | null
        transportWritable: boolean | null
        engineReadyState: string | null
    } {
        const socket = this.socket as Socket<ServerToClientEvents, ClientToServerEvents> & {
            sendBuffer?: unknown[]
            io?: {
                engine?: {
                    transport?: {
                        name?: string
                        writable?: boolean
                    }
                    readyState?: string
                }
            }
        }

        const sendBufferLength = Array.isArray(socket.sendBuffer) ? socket.sendBuffer.length : null
        const transportName = socket.io?.engine?.transport?.name ?? null
        const transportWritable = socket.io?.engine?.transport?.writable ?? null
        const engineReadyState = socket.io?.engine?.readyState ?? null

        return {
            connected: this.socket.connected,
            socketId: this.socket.id ?? null,
            sendBufferLength,
            transportName,
            transportWritable,
            engineReadyState
        }
    }

    private logOutgoingEmit(event: string, details?: Record<string, unknown>, options?: { always?: boolean }): void {
        this.outboundEmitCount += 1
        this.outboundLastEmitAt = Date.now()
        const socket = this.getSocketDebugState()
        const buffered = typeof socket.sendBufferLength === 'number' ? socket.sendBufferLength : 0
        const shouldLog = Boolean(options?.always) || !socket.connected || buffered > 0
        if (!shouldLog) {
            return
        }

        logger.debug(`[API] emit:${event}`, {
            sid: this.sessionId,
            outboundEmitCount: this.outboundEmitCount,
            outboundLastEmitAt: this.outboundLastEmitAt,
            socket,
            ...(details ?? {})
        })
    }

    /**
     * Wait for Socket.IO sendBuffer to be fully flushed.
     * Returns true if buffer is empty, false on timeout.
     */
    async waitForSocketSendBuffer(timeoutMs: number = 5000): Promise<boolean> {
        const startTime = Date.now()

        while (Date.now() - startTime < timeoutMs) {
            const state = this.getSocketDebugState()
            const buffered = state.sendBufferLength ?? 0

            if (buffered === 0) {
                return true
            }

            logger.debug('[API] waitForSocketSendBuffer: still buffered', {
                sid: this.sessionId,
                sendBufferLength: buffered,
                elapsed: Date.now() - startTime
            })

            // Wait a bit before checking again
            await new Promise(resolve => setTimeout(resolve, 50))
        }

        const finalState = this.getSocketDebugState()
        logger.warn('[API] waitForSocketSendBuffer: timeout', {
            sid: this.sessionId,
            sendBufferLength: finalState.sendBufferLength,
            timeoutMs
        })

        return false
    }
}
