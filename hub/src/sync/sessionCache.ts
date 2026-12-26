import { randomUUID } from 'node:crypto'
import { existsSync, cpSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { isModelModeAllowedForFlavor, isPermissionModeAllowedForFlavor } from '@hapi/protocol'
import { AgentStateSchema, MetadataSchema, TeamStateSchema } from '@hapi/protocol/schemas'
import type {
    AgentDriverSegment,
    AgentDriverState,
    AgentFlavor,
    EffortMode,
    Metadata,
    ModelMode,
    PermissionMode,
    Session
} from '@hapi/protocol/types'
import type { Store } from '../store'
import { AGENT_SESSION_ID_FIELDS } from './agentFlavor'
import { clampAliveTime } from './aliveTime'
import { EventPublisher } from './eventPublisher'
import { sessionChange } from './sessionDelta'
import { extractTodoWriteTodosFromMessageContent, TodosSchema } from './todos'

/** A session whose updates went out as patches/deltas still gets a whole push this often. */
const FULL_RESYNC_MS = 5 * 60_000

export class SessionCache {
    private readonly sessions: Map<string, Session> = new Map()
    private readonly lastBroadcastAtBySessionId: Map<string, number> = new Map()
    private readonly todoBackfillAttemptedSessionIds: Set<string> = new Set()
    private readonly lastFullPushAtBySessionId: Map<string, number> = new Map()

    constructor(
        private readonly store: Store,
        private readonly publisher: EventPublisher,
        private readonly filesDir?: string
    ) {
    }

    getSessions(): Session[] {
        return Array.from(this.sessions.values())
    }

    getSessionsByNamespace(namespace: string): Session[] {
        return this.getSessions().filter((session) => session.namespace === namespace)
    }

    getSession(sessionId: string): Session | undefined {
        return this.sessions.get(sessionId)
    }

    getSessionByNamespace(sessionId: string, namespace: string): Session | undefined {
        const session = this.sessions.get(sessionId)
        if (!session || session.namespace !== namespace) {
            return undefined
        }
        return session
    }

    getDirectChildSessions(sessionId: string, namespace: string): Session[] {
        return this.getSessionsByNamespace(namespace)
            .filter((session) => session.parentSessionId === sessionId)
    }

    getDescendantSessions(sessionId: string, namespace: string): Session[] {
        const descendants: Session[] = []
        const queue = [...this.getDirectChildSessions(sessionId, namespace)]
        const seen = new Set<string>()

        while (queue.length > 0) {
            const current = queue.shift()
            if (!current || seen.has(current.id)) {
                continue
            }
            seen.add(current.id)
            descendants.push(current)
            queue.push(...this.getDirectChildSessions(current.id, namespace))
        }

        return descendants
    }

    resolveSessionAccess(
        sessionId: string,
        namespace: string
    ): { ok: true; sessionId: string; session: Session } | { ok: false; reason: 'not-found' | 'access-denied' } {
        const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
        if (session) {
            if (session.namespace !== namespace) {
                return { ok: false, reason: 'access-denied' }
            }
            return { ok: true, sessionId, session }
        }

        return { ok: false, reason: 'not-found' }
    }

    getActiveSessions(): Session[] {
        return this.getSessions().filter((session) => session.active)
    }

    getSessionTag(sessionId: string): string | null {
        const stored = this.store.sessions.getSession(sessionId)
        return stored?.tag ?? null
    }

    getOrCreateSession(
        tag: string,
        metadata: unknown,
        agentState: unknown,
        namespace: string,
        parentSessionId?: string | null
    ): Session {
        const stored = this.store.sessions.getOrCreateSession(tag, metadata, agentState, namespace, parentSessionId)
        return this.refreshSession(stored.id) ?? (() => { throw new Error('Failed to load session') })()
    }

    createSession(
        tag: string,
        metadata: unknown,
        namespace: string,
        options?: {
            parentSessionId?: string | null
            agentState?: unknown
            todos?: unknown
        }
    ): Session {
        const stored = this.store.sessions.createSession({
            tag,
            parentSessionId: options?.parentSessionId,
            namespace,
            metadata,
            agentState: options?.agentState,
            todos: options?.todos
        })
        return this.refreshSession(stored.id) ?? (() => { throw new Error('Failed to load session') })()
    }

    refreshSession(sessionId: string): Session | null {
        let stored = this.store.sessions.getSession(sessionId)
        if (!stored) {
            const existed = this.sessions.delete(sessionId)
            this.lastFullPushAtBySessionId.delete(sessionId)
            if (existed) {
                this.publisher.emit({ type: 'session-removed', sessionId })
            }
            return null
        }

        const existing = this.sessions.get(sessionId)

        if (stored.todos === null && !this.todoBackfillAttemptedSessionIds.has(sessionId)) {
            this.todoBackfillAttemptedSessionIds.add(sessionId)
            const messages = this.store.messages.getMessages(sessionId, 200)
            for (let i = messages.length - 1; i >= 0; i -= 1) {
                const message = messages[i]
                const todos = extractTodoWriteTodosFromMessageContent(message.content)
                if (todos) {
                    const updated = this.store.sessions.setSessionTodos(sessionId, todos, message.createdAt, stored.namespace)
                    if (updated) {
                        stored = this.store.sessions.getSession(sessionId) ?? stored
                    }
                    break
                }
            }
        }

        const metadata = (() => {
            const parsed = MetadataSchema.safeParse(stored.metadata)
            return parsed.success ? parsed.data : null
        })()

        const agentState = (() => {
            const parsed = AgentStateSchema.safeParse(stored.agentState)
            return parsed.success ? parsed.data : null
        })()

        const todos = (() => {
            if (stored.todos === null) return undefined
            const parsed = TodosSchema.safeParse(stored.todos)
            return parsed.success ? parsed.data : undefined
        })()

        const teamState = (() => {
            if (stored.teamState === null || stored.teamState === undefined) return undefined
            const parsed = TeamStateSchema.safeParse(stored.teamState)
            return parsed.success ? parsed.data : undefined
        })()

        const session: Session = {
            id: stored.id,
            parentSessionId: stored.parentSessionId,
            namespace: stored.namespace,
            seq: stored.seq,
            createdAt: stored.createdAt,
            updatedAt: stored.updatedAt,
            active: existing?.active ?? stored.active,
            activeAt: existing?.activeAt ?? (stored.activeAt ?? stored.createdAt),
            metadata,
            metadataVersion: stored.metadataVersion,
            agentState,
            agentStateVersion: stored.agentStateVersion,
            thinking: existing?.thinking ?? false,
            thinkingAt: existing?.thinkingAt ?? 0,
            todos,
            teamState,
            permissionMode: existing?.permissionMode,
            modelMode: existing?.modelMode,
            effortMode: existing?.effortMode
        }

        this.sessions.set(sessionId, session)
        const now = Date.now()
        // Most refreshes are subagent progress steps or bookkeeping (version, seq); the whole session
        // carries every subagent (hundreds of KB), so send just what changed and resync periodically.
        const change = existing && now - (this.lastFullPushAtBySessionId.get(sessionId) ?? 0) < FULL_RESYNC_MS
            ? sessionChange(existing, session)
            : { kind: 'whole' as const }
        if (change.kind === 'partial') {
            if (change.subagents) {
                this.publisher.emit({ type: 'subagent-updated', sessionId, data: change.subagents })
            }
            if (change.patch) {
                this.publisher.emit({ type: 'session-updated', sessionId, data: change.patch })
            }
        } else if (change.kind === 'whole') {
            this.lastFullPushAtBySessionId.set(sessionId, now)
            this.publisher.emit({ type: existing ? 'session-updated' : 'session-added', sessionId, data: session })
        }
        return session
    }

    reloadAll(): void {
        const sessions = this.store.sessions.getSessions()
        for (const session of sessions) {
            this.refreshSession(session.id)
        }
    }

    handleSessionAlive(payload: {
        sid: string
        time: number
        thinking?: boolean
        mode?: 'local' | 'remote'
        permissionMode?: PermissionMode
        modelMode?: ModelMode
        effortMode?: EffortMode
    }): void {
        const t = clampAliveTime(payload.time)
        if (!t) return

        const session = this.sessions.get(payload.sid) ?? this.refreshSession(payload.sid)
        if (!session) return

        if (t < session.activeAt) {
            return
        }

        const wasActive = session.active
        const wasThinking = session.thinking
        const previousPermissionMode = session.permissionMode
        const previousModelMode = session.modelMode
        const previousEffortMode = session.effortMode

        session.active = true
        session.activeAt = Math.max(session.activeAt, t)
        session.thinking = Boolean(payload.thinking)
        session.thinkingAt = t
        if (payload.permissionMode !== undefined) {
            session.permissionMode = payload.permissionMode
        }
        if (payload.modelMode !== undefined) {
            session.modelMode = payload.modelMode
        }
        if (payload.effortMode !== undefined) {
            session.effortMode = payload.effortMode
        }

        const now = Date.now()
        const lastBroadcastAt = this.lastBroadcastAtBySessionId.get(session.id) ?? 0
        const modeChanged = previousPermissionMode !== session.permissionMode
            || previousModelMode !== session.modelMode
            || previousEffortMode !== session.effortMode
        if (modeChanged) {
            this.persistModesToMetadata(session)
        }
        const shouldBroadcast = (!wasActive && session.active)
            || (wasThinking !== session.thinking)
            || modeChanged
            || (now - lastBroadcastAt > 10_000)

        if (shouldBroadcast) {
            this.lastBroadcastAtBySessionId.set(session.id, now)
            this.publisher.emit({
                type: 'session-updated',
                sessionId: session.id,
                data: {
                    active: true,
                    activeAt: session.activeAt,
                    thinking: session.thinking,
                    permissionMode: session.permissionMode,
                    modelMode: session.modelMode,
                    effortMode: session.effortMode
                }
            })
        }
    }

    forceIdle(sessionId: string, options?: { active?: boolean; time?: number }): void {
        const t = clampAliveTime(options?.time ?? Date.now()) ?? Date.now()

        const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
        if (!session) return

        const previousActive = session.active
        const previousActiveAt = session.activeAt
        const previousThinking = session.thinking

        if (options?.active === true) {
            session.active = true
            session.activeAt = Math.max(session.activeAt, t)
        } else if (options?.active === false) {
            session.active = false
        }

        session.thinking = false
        session.thinkingAt = t

        if (previousActive === session.active
            && previousThinking === session.thinking
            && previousActiveAt === session.activeAt) {
            return
        }

        const data: Record<string, unknown> = {}
        if (previousActive !== session.active) {
            data.active = session.active
        }
        if (previousThinking !== session.thinking) {
            data.thinking = session.thinking
        }
        if (session.active && previousActiveAt !== session.activeAt) {
            data.activeAt = session.activeAt
        }

        this.publisher.emit({
            type: 'session-updated',
            sessionId,
            data
        })
    }

    handleSessionEnd(payload: { sid: string; time: number }): void {
        const t = clampAliveTime(payload.time) ?? Date.now()

        const session = this.sessions.get(payload.sid) ?? this.refreshSession(payload.sid)
        if (!session) return

        if (!session.active && !session.thinking) {
            return
        }

        session.active = false
        session.thinking = false
        session.thinkingAt = t

        this.publisher.emit({ type: 'session-updated', sessionId: session.id, data: { active: false, thinking: false } })
    }

    expireInactive(now: number = Date.now()): void {
        const sessionTimeoutMs = 30_000

        for (const session of this.sessions.values()) {
            if (!session.active) continue
            if (now - session.activeAt <= sessionTimeoutMs) continue
            session.active = false
            session.thinking = false
            this.publisher.emit({ type: 'session-updated', sessionId: session.id, data: { active: false, thinking: false } })
        }
    }

    applySessionConfig(sessionId: string, config: {
        permissionMode?: PermissionMode
        modelMode?: ModelMode
        effortMode?: EffortMode
    }): void {
        const session = this.sessions.get(sessionId) ?? this.refreshSession(sessionId)
        if (!session) {
            return
        }

        if (config.permissionMode !== undefined) {
            session.permissionMode = config.permissionMode
        }
        if (config.modelMode !== undefined) {
            session.modelMode = config.modelMode
        }
        if (config.effortMode !== undefined) {
            session.effortMode = config.effortMode
        }

        this.persistModesToMetadata(session)
        this.publisher.emit({ type: 'session-updated', sessionId, data: session })
    }

    private persistModesToMetadata(session: Session): void {
        const currentMetadata = session.metadata ?? { path: '', host: '' }
        if (
            currentMetadata.permissionMode === session.permissionMode
            && currentMetadata.modelMode === session.modelMode
            && currentMetadata.effortMode === session.effortMode
        ) {
            return
        }
        const newMetadata = {
            ...currentMetadata,
            permissionMode: session.permissionMode,
            modelMode: session.modelMode,
            effortMode: session.effortMode
        }
        this.store.sessions.updateSessionMetadata(
            session.id,
            newMetadata,
            session.metadataVersion,
            session.namespace,
            { touchUpdatedAt: false }
        )
        this.refreshSession(session.id)
    }

    reparentSession(sessionId: string, parentSessionId: string | null): void {
        const session = this.sessions.get(sessionId)
        if (!session) {
            throw new Error('Session not found')
        }
        if (parentSessionId === sessionId) {
            throw new Error('Cannot set session as its own parent')
        }

        this.store.sessions.updateSessionParent(sessionId, parentSessionId, session.namespace)
        this.refreshSession(sessionId)
    }

    async renameSession(sessionId: string, name: string): Promise<void> {
        const session = this.sessions.get(sessionId)
        if (!session) {
            throw new Error('Session not found')
        }

        // Use the raw stored metadata. The cache contains schema-normalized
        // metadata and may be null when an older/newer agent added a field the
        // current hub cannot parse. Writing from that null value would erase
        // all agent metadata merely by renaming a session.
        const stored = this.store.sessions.getSession(sessionId)
        const currentMetadata = stored?.metadata && typeof stored.metadata === 'object'
            ? stored.metadata as Record<string, unknown>
            : { path: '', host: '' }
        const newMetadata = { ...currentMetadata, name }

        const result = this.store.sessions.updateSessionMetadata(
            sessionId,
            newMetadata,
            stored?.metadataVersion ?? session.metadataVersion,
            stored?.namespace ?? session.namespace,
            { touchUpdatedAt: false }
        )

        if (result.result === 'error') {
            throw new Error('Failed to update session metadata')
        }

        if (result.result === 'version-mismatch') {
            throw new Error('Session was modified concurrently. Please try again.')
        }

        this.refreshSession(sessionId)
    }

    async setSessionSummary(sessionId: string, text: string): Promise<void> {
        const session = this.sessions.get(sessionId)
        if (!session) throw new Error('Session not found')
        const stored = this.store.sessions.getSession(sessionId)
        const currentMetadata = stored?.metadata && typeof stored.metadata === 'object'
            ? stored.metadata as Record<string, unknown>
            : { path: '', host: '' }
        const currentSummary = currentMetadata.summary && typeof currentMetadata.summary === 'object'
            ? currentMetadata.summary as Record<string, unknown>
            : {}
        const newMetadata = {
            ...currentMetadata,
            summary: { ...currentSummary, text, updatedAt: Date.now() }
        }
        const result = this.store.sessions.updateSessionMetadata(
            sessionId,
            newMetadata,
            stored?.metadataVersion ?? session.metadataVersion,
            stored?.namespace ?? session.namespace,
            { touchUpdatedAt: false }
        )
        if (result.result === 'error') throw new Error('Failed to update session metadata')
        if (result.result === 'version-mismatch') throw new Error('Session was modified concurrently. Please try again.')
        const namespace = stored?.namespace ?? session.namespace
        this.store.sessions.addSessionTag(sessionId, namespace, text)
        this.refreshSession(sessionId)
        const uiState = this.store.sessions.getSessionUiState(sessionId, namespace)
        const tags = uiState && typeof uiState === 'object' && Array.isArray((uiState as Record<string, unknown>).tags)
            ? (uiState as Record<string, unknown>).tags as string[]
            : []
        this.publisher.emit({ type: 'session-updated', sessionId, data: { tags } })
    }

    async deleteSession(
        sessionId: string,
        options?: { mode?: 'single' | 'detach-children' | 'recursive' }
    ): Promise<void> {
        const session = this.sessions.get(sessionId)
        if (!session) {
            throw new Error('Session not found')
        }
        const mode = options?.mode ?? 'single'
        const directChildren = this.getDirectChildSessions(sessionId, session.namespace)

        if (mode === 'single' && directChildren.length > 0) {
            throw new Error('Session has child sessions. Choose delete-only or recursive delete.')
        }

        if (mode === 'recursive') {
            const targets = [...this.getDescendantSessions(sessionId, session.namespace), session]
            this.assertSessionsDeletable(targets)
            for (const target of targets.sort((a, b) => b.createdAt - a.createdAt)) {
                this.deleteSessionRecord(target.id, target.namespace)
            }
            return
        }

        this.assertSessionsDeletable([session])

        if (mode === 'detach-children') {
            for (const child of directChildren) {
                this.store.sessions.updateSessionParent(child.id, null, session.namespace)
                this.refreshSession(child.id)
            }
        }

        this.deleteSessionRecord(sessionId, session.namespace)
    }

    /**
     * Delete every session in this namespace that never carried a message.
     * Running, shared and parent sessions are left alone, and a delete that
     * fails takes only its own session down with it.
     */
    async pruneEmptySessions(
        namespace: string,
        options?: { dryRun?: boolean }
    ): Promise<{ found: number; deleted: number; failed: number }> {
        // Whether a session is running lives in this cache, not in the row, so
        // the SQL guard alone would offer sessions whose delete is bound to fail.
        const candidates = this.store.sessions
            .getEmptySessionIds(namespace)
            .filter((sessionId) => this.sessions.get(sessionId)?.active !== true)
        if (options?.dryRun) {
            return { found: candidates.length, deleted: 0, failed: 0 }
        }

        let deleted = 0
        let failed = 0
        for (const sessionId of candidates) {
            try {
                await this.deleteSession(sessionId)
                deleted += 1
            } catch {
                // Raced with a session that woke up, got shared, or gained a child.
                failed += 1
            }
        }
        return { found: candidates.length, deleted, failed }
    }

    forkSession(
        sourceSessionId: string,
        messageSeq: number,
        namespace: string,
        options?: { targetFlavor?: AgentFlavor; fullAgentHistory?: boolean }
    ): { sessionId: string; metadata: Metadata; forkAtTimestamp?: string; sourceAgentSessionId?: string; fullAgentHistory?: boolean } {
        const access = this.resolveSessionAccess(sourceSessionId, namespace)
        if (!access.ok) {
            throw new Error(access.reason === 'access-denied' ? 'Session access denied' : 'Session not found')
        }

        const source = access.session
        const sourceMetadata = source.metadata ?? { path: '', host: '' }
        const sourceFlavor = this.normalizeFlavor(sourceMetadata.flavor)
        const segment = options?.targetFlavor
            ? undefined
            : sourceMetadata.agentDriverSegments?.find((candidate) =>
                messageSeq >= candidate.fromSeq && messageSeq <= candidate.toSeq
            )
        const targetFlavor = options?.targetFlavor ?? segment?.flavor ?? sourceFlavor
        const forkedDriverSegments = options?.fullAgentHistory
            ? sourceMetadata.agentDriverSegments
            : sourceMetadata.agentDriverSegments
                ?.filter((candidate) => candidate.fromSeq <= messageSeq)
                .map((candidate) => ({ ...candidate, toSeq: Math.min(candidate.toSeq, messageSeq) }))

        const forkedMetadata: Metadata = {
            ...sourceMetadata,
            name: sourceMetadata.name
                ? `${sourceMetadata.name} (${targetFlavor === sourceFlavor ? 'fork' : targetFlavor})`
                : undefined,
            flavor: targetFlavor,
            claudeSessionId: undefined,
            codexSessionId: undefined,
            geminiSessionId: undefined,
            opencodeSessionId: undefined,
            cursorSessionId: undefined,
            grokSessionId: undefined,
            agySessionId: undefined,
            hostPid: undefined,
            lifecycleState: undefined,
            lifecycleStateSince: undefined,
            archivedBy: undefined,
            archiveReason: undefined,
            startedFromRunner: undefined,
            startedBy: undefined,
            agentDriverSegments: forkedDriverSegments
        }
        if (forkedMetadata.permissionMode && !isPermissionModeAllowedForFlavor(forkedMetadata.permissionMode, targetFlavor)) {
            forkedMetadata.permissionMode = undefined
        }
        if (forkedMetadata.modelMode && !isModelModeAllowedForFlavor(forkedMetadata.modelMode, targetFlavor)) {
            forkedMetadata.modelMode = undefined
        }

        const stored = this.store.sessions.createSession({
            tag: `fork-${randomUUID()}`,
            parentSessionId: source.parentSessionId ?? null,
            namespace,
            metadata: forkedMetadata,
            agentState: null
        })

        this.store.messages.copyMessagesToSession(
            sourceSessionId,
            stored.id,
            options?.fullAgentHistory ? Number.MAX_SAFE_INTEGER : messageSeq
        )

        // Copy uploaded files from source session
        if (this.filesDir) {
            const srcDir = join(this.filesDir, sourceSessionId)
            if (existsSync(srcDir)) {
                cpSync(srcDir, join(this.filesDir, stored.id), { recursive: true })
            }
        }

        const sourceUiState = this.store.sessions.getSessionUiState(sourceSessionId, namespace)
        if (sourceUiState && typeof sourceUiState === 'object') {
            const src = sourceUiState as Record<string, unknown>
            const inherited: Record<string, unknown> = {}
            if (typeof src.systemPrompt === 'string' && src.systemPrompt) inherited.systemPrompt = src.systemPrompt
            if (typeof src.useGlobalPrompt === 'boolean') inherited.useGlobalPrompt = src.useGlobalPrompt
            if (src.favorite === true) inherited.favorite = true
            if (Array.isArray(src.lists) && src.lists.length > 0) inherited.lists = src.lists
            if (Object.keys(inherited).length > 0) {
                this.store.sessions.updateSessionUiState(stored.id, namespace, inherited)
            }
        }

        // Extract timestamp from the last message at or before fork point for JSONL truncation
        const forkAtTimestamp = options?.fullAgentHistory
            ? undefined
            : this.extractForkTimestamp(sourceSessionId, messageSeq)
        const sourceAgentSessionId = segment?.sessionId ?? (targetFlavor === sourceFlavor
            ? targetFlavor === 'codex'
                ? sourceMetadata.codexSessionId
                : targetFlavor === 'claude'
                    ? sourceMetadata.claudeSessionId
                    : targetFlavor === 'grok'
                        ? sourceMetadata.grokSessionId
                        : undefined
            : undefined)

        const session = this.refreshSession(stored.id)
        if (!session) {
            throw new Error('Failed to load forked session')
        }

        return {
            sessionId: stored.id,
            metadata: forkedMetadata,
            forkAtTimestamp,
            sourceAgentSessionId,
            fullAgentHistory: options?.fullAgentHistory || undefined
        }
    }

    private extractForkTimestamp(sessionId: string, messageSeq: number): string | undefined {
        // Scan backwards from messageSeq to find a message with a timestamp in content.data
        const messages = this.store.messages.getMessagesUpToSeq(sessionId, messageSeq, 50)
        for (let i = messages.length - 1; i >= 0; i--) {
            const content = messages[i].content as any
            const timestamp = content?.content?.data?.timestamp
            if (typeof timestamp === 'string') {
                return timestamp
            }
        }
        // Fallback: use createdAt from the message at fork point (covers Codex and other flavors
        // whose messages don't carry an embedded timestamp)
        if (messages.length > 0) {
            const lastMsg = messages[messages.length - 1]
            return new Date(lastMsg.createdAt).toISOString()
        }
        return undefined
    }

    /**
     * Record a handover between agents and hand back what the incoming one needs to start.
     *
     * The outgoing agent's modes and last message sequence are filed under its flavor so returning
     * to it later restores exactly where it left off. Its transcript handle is deliberately left in
     * place — that is what lets an agent resume its own thread on a later handover instead of
     * re-reading the whole session every time.
     */
    async recordAgentHandover(
        sessionId: string,
        options: { fromFlavor: AgentFlavor; toFlavor: AgentFlavor; lastSeq: number; resetContext: boolean }
    ): Promise<{ resumeToken: string | undefined; incoming: AgentDriverState | undefined }> {
        const session = this.sessions.get(sessionId)
        if (!session) {
            throw new Error('Session not found')
        }

        const stored = this.store.sessions.getSession(sessionId)
        const currentMetadata = stored?.metadata && typeof stored.metadata === 'object'
            ? stored.metadata as Record<string, unknown>
            : { path: '', host: '' }

        const drivers = currentMetadata.agentDrivers && typeof currentMetadata.agentDrivers === 'object'
            ? { ...currentMetadata.agentDrivers as Record<string, AgentDriverState> }
            : {}

        const segments = Array.isArray(currentMetadata.agentDriverSegments)
            ? [...currentMetadata.agentDriverSegments as AgentDriverSegment[]]
            : []
        const previousToSeq = segments.at(-1)?.toSeq
        const tokenFieldForOutgoing = AGENT_SESSION_ID_FIELDS[options.fromFlavor]
        const outgoingToken = currentMetadata[tokenFieldForOutgoing]
        const fromSeq = previousToSeq === undefined ? 0 : previousToSeq + 1
        if (fromSeq <= options.lastSeq) {
            segments.push({
                fromSeq,
                toSeq: options.lastSeq,
                flavor: options.fromFlavor,
                sessionId: typeof outgoingToken === 'string' && outgoingToken ? outgoingToken : undefined
            })
        }

        drivers[options.fromFlavor] = {
            ...drivers[options.fromFlavor],
            lastSeq: options.lastSeq,
            permissionMode: currentMetadata.permissionMode as AgentDriverState['permissionMode'],
            modelMode: currentMetadata.modelMode as AgentDriverState['modelMode'],
            effortMode: currentMetadata.effortMode as AgentDriverState['effortMode']
        }

        const incoming = drivers[options.toFlavor]
        const tokenField = AGENT_SESSION_ID_FIELDS[options.toFlavor]
        const storedToken = currentMetadata[tokenField]
        const resumeToken = options.resetContext || typeof storedToken !== 'string' || !storedToken
            ? undefined
            : storedToken

        const newMetadata: Record<string, unknown> = {
            ...currentMetadata,
            agentDrivers: drivers,
            agentDriverSegments: segments
        }
        if (options.resetContext) {
            // Starting the incoming agent clean means its old thread must not be resumable either,
            // or the next handover would silently reattach to the transcript we just abandoned.
            newMetadata[tokenField] = undefined
            if (incoming) {
                drivers[options.toFlavor] = { ...incoming, lastSeq: undefined }
            }
        }

        const result = this.store.sessions.updateSessionMetadata(
            sessionId,
            newMetadata,
            stored?.metadataVersion ?? session.metadataVersion,
            stored?.namespace ?? session.namespace,
            { touchUpdatedAt: false }
        )

        if (result.result === 'error') {
            throw new Error('Failed to update session metadata')
        }
        if (result.result === 'version-mismatch') {
            throw new Error('Session was modified concurrently. Please try again.')
        }

        this.refreshSession(sessionId)

        return { resumeToken, incoming: options.resetContext ? undefined : incoming }
    }

    private normalizeFlavor(flavor: string | null | undefined): AgentFlavor {
        if (flavor === 'codex' || flavor === 'gemini' || flavor === 'opencode' || flavor === 'cursor' || flavor === 'grok' || flavor === 'agy' || flavor === 'pi') {
            return flavor
        }
        return 'claude'
    }

    async mergeSessions(oldSessionId: string, newSessionId: string, namespace: string): Promise<void> {
        if (oldSessionId === newSessionId) {
            return
        }

        const oldStored = this.store.sessions.getSessionByNamespace(oldSessionId, namespace)
        const newStored = this.store.sessions.getSessionByNamespace(newSessionId, namespace)
        if (!oldStored || !newStored) {
            throw new Error('Session not found for merge')
        }

        this.store.messages.mergeSessionMessages(oldSessionId, newSessionId)

        const mergedMetadata = this.mergeSessionMetadata(oldStored.metadata, newStored.metadata)
        if (mergedMetadata !== null && mergedMetadata !== newStored.metadata) {
            for (let attempt = 0; attempt < 2; attempt += 1) {
                const latest = this.store.sessions.getSessionByNamespace(newSessionId, namespace)
                if (!latest) break
                const result = this.store.sessions.updateSessionMetadata(
                    newSessionId,
                    mergedMetadata,
                    latest.metadataVersion,
                    namespace,
                    { touchUpdatedAt: false }
                )
                if (result.result === 'success') {
                    break
                }
                if (result.result === 'error') {
                    break
                }
            }
        }

        if (oldStored.todos !== null && oldStored.todosUpdatedAt !== null) {
            this.store.sessions.setSessionTodos(
                newSessionId,
                oldStored.todos,
                oldStored.todosUpdatedAt,
                namespace
            )
        }

        if (oldStored.parentSessionId && !newStored.parentSessionId) {
            this.store.sessions.updateSessionParent(newSessionId, oldStored.parentSessionId, namespace)
        }

        if (oldStored.teamState !== null && oldStored.teamStateUpdatedAt !== null) {
            this.store.sessions.setSessionTeamState(
                newSessionId,
                oldStored.teamState,
                oldStored.teamStateUpdatedAt,
                namespace
            )
        }


        const deleted = this.store.sessions.deleteSession(oldSessionId, namespace)
        if (!deleted) {
            throw new Error('Failed to delete old session during merge')
        }

        // Merge uploaded files from old session into new session
        if (this.filesDir) {
            const oldDir = join(this.filesDir, oldSessionId)
            if (existsSync(oldDir)) {
                const newDir = join(this.filesDir, newSessionId)
                mkdirSync(newDir, { recursive: true })
                cpSync(oldDir, newDir, { recursive: true })
                rmSync(oldDir, { recursive: true, force: true })
            }
        }

        const existed = this.sessions.delete(oldSessionId)
        if (existed) {
            this.publisher.emit({ type: 'session-removed', sessionId: oldSessionId, namespace })
        }
        this.lastBroadcastAtBySessionId.delete(oldSessionId)
        this.lastFullPushAtBySessionId.delete(oldSessionId)
        this.todoBackfillAttemptedSessionIds.delete(oldSessionId)

        this.refreshSession(newSessionId)
    }

    getSessionUiState(sessionId: string, namespace: string): unknown | null {
        return this.store.sessions.getSessionUiState(sessionId, namespace)
    }

    updateSessionUiState(sessionId: string, namespace: string, uiState: unknown): boolean {
        const ok = this.store.sessions.updateSessionUiState(sessionId, namespace, uiState)
        if (ok) {
            this.publisher.emit({ type: 'session-updated', sessionId, data: { uiState } })
        }
        return ok
    }

    private assertSessionsDeletable(sessions: Session[]): void {
        const active = sessions.find((session) => session.active)
        if (active) {
            throw new Error(`Cannot delete active session: ${active.id}`)
        }

        for (const session of sessions) {
            const storedSession = this.store.sessions.getSessionByNamespace(session.id, session.namespace)
            if (storedSession?.shareToken) {
                throw new Error(`Cannot delete shared session ${session.id}. Unshare it first.`)
            }
        }
    }

    private deleteSessionRecord(sessionId: string, namespace: string): void {
        const deleted = this.store.sessions.deleteSession(sessionId, namespace)
        if (!deleted) {
            throw new Error('Failed to delete session')
        }

        if (this.filesDir) {
            rmSync(join(this.filesDir, sessionId), { recursive: true, force: true })
        }

        this.sessions.delete(sessionId)
        this.lastBroadcastAtBySessionId.delete(sessionId)
        this.lastFullPushAtBySessionId.delete(sessionId)
        this.todoBackfillAttemptedSessionIds.delete(sessionId)

        this.publisher.emit({ type: 'session-removed', sessionId, namespace })
    }

    private mergeSessionMetadata(oldMetadata: unknown | null, newMetadata: unknown | null): unknown | null {
        if (!oldMetadata || typeof oldMetadata !== 'object') {
            return newMetadata
        }
        if (!newMetadata || typeof newMetadata !== 'object') {
            return oldMetadata
        }

        const oldObj = oldMetadata as Record<string, unknown>
        const newObj = newMetadata as Record<string, unknown>
        const merged: Record<string, unknown> = { ...newObj }
        let changed = false

        if (typeof oldObj.name === 'string' && typeof newObj.name !== 'string') {
            merged.name = oldObj.name
            changed = true
        }

        const oldSummary = oldObj.summary as { text?: unknown; updatedAt?: unknown } | undefined
        const newSummary = newObj.summary as { text?: unknown; updatedAt?: unknown } | undefined
        const oldUpdatedAt = typeof oldSummary?.updatedAt === 'number' ? oldSummary.updatedAt : null
        const newUpdatedAt = typeof newSummary?.updatedAt === 'number' ? newSummary.updatedAt : null
        if (oldUpdatedAt !== null && (newUpdatedAt === null || oldUpdatedAt > newUpdatedAt)) {
            merged.summary = oldSummary
            changed = true
        }

        if (oldObj.worktree && !newObj.worktree) {
            merged.worktree = oldObj.worktree
            changed = true
        }

        if (typeof oldObj.path === 'string' && typeof newObj.path !== 'string') {
            merged.path = oldObj.path
            changed = true
        }
        if (typeof oldObj.host === 'string' && typeof newObj.host !== 'string') {
            merged.host = oldObj.host
            changed = true
        }

        return changed ? merged : newMetadata
    }
}
