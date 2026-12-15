import { ThreadService } from './threadService'
import { CODEX_PROVIDER_SWITCH_ERRORS } from '@hapi/protocol/schemas'
import type { CodexProviderRef, CodexProviderOption } from '@hapi/protocol/schemas'
import { credentialProtocolFor, isObject, isSessionCredentialAgent } from '@hapi/protocol'
import type { CredentialAgent, CredentialConfig } from '@hapi/protocol'
/**
 * Sync Engine for HAPI Telegram Bot (Direct Connect)
 *
 * In the direct-connect architecture:
 * - hapi-hub is the hub (Socket.IO + REST)
 * - hapi CLI connects directly to the hub (no relay)
 * - No E2E encryption; data is stored as JSON in SQLite
 */

import { buildMessageAppendSystemPrompt } from '@hapi/protocol/prompts'
import type { AgentDriverState, AgentFlavor, DecryptedMessage, Metadata, ModelMode, PermissionMode, Session, SyncEvent } from '@hapi/protocol/types'
import type { Server } from 'socket.io'
import type { Store } from '../store'
import type { StoredCredential } from '../store/types'
import type { RpcRegistry } from '../socket/rpcRegistry'
import type { SSEManager } from '../sse/sseManager'
import { EventPublisher, type SyncEventListener } from './eventPublisher'
import { MachineCache, type Machine } from './machineCache'
import { MessageService, type SessionHistoryOptions, type SessionHistoryResult, type SessionHistoryRole, type UserMessageHistoryResult } from './messageService'
import {
    RpcGateway,
    type RpcApplyCredentialsResponse,
    type RpcCommandResponse,
    type RpcDeleteUploadResponse,
    type RpcListDirectoryResponse,
    type RpcPathExistsResponse,
    type RpcImportSshKeyResponse,
    type RpcReadCredentialsResponse,
    type RpcReadFileResponse,
    type RpcSessionDebugStateResponse,
    type RpcUploadFileResponse
} from './rpcGateway'
import { SessionCache } from './sessionCache'
import { AUTO_COMPACT_PREFERENCE, autoCompactMinTokens, shouldAutoCompact } from './autoCompact'
import { getAgentResumeToken, normalizeAgentFlavor } from './agentFlavor'
import { exportSessionShareJson, type RenderedShare } from '../web/routes/sharePage'

export type { Session, SyncEvent } from '@hapi/protocol/types'
export type { Machine } from './machineCache'
export type { SyncEventListener } from './eventPublisher'
export type {
    RpcApplyCredentialsResponse,
    RpcCommandResponse,
    RpcDeleteUploadResponse,
    RpcImportSshKeyResponse,
    RpcListDirectoryResponse,
    RpcPathExistsResponse,
    RpcReadCredentialsResponse,
    RpcReadFileResponse,
    RpcSessionDebugStateResponse,
    RpcUploadFileResponse
} from './rpcGateway'

export type ResumeSessionResult =
    | { type: 'success'; sessionId: string }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'no_machine_online' | 'resume_unavailable' | 'resume_failed' }

export type ForkSessionResult =
    | { type: 'success'; sessionId: string }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'no_machine_online' | 'fork_failed' | 'fork_not_ready' }

export type ConvertSessionResult =
    | { type: 'success'; sessionId: string }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'no_machine_online' | 'already_target_flavor' | 'convert_failed' }

export type SwitchAgentResult =
    | { type: 'success'; sessionId: string; resumedTranscript: boolean }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'no_machine_online' | 'already_target_flavor' | 'switch_failed' }

export class SyncEngine {
    readonly threads: ThreadService
    private readonly store: Store
    private readonly eventPublisher: EventPublisher
    private readonly sessionCache: SessionCache
    private readonly machineCache: MachineCache
    private readonly messageService: MessageService
    private readonly rpcGateway: RpcGateway
    private readonly pendingResumes = new Map<string, Promise<ResumeSessionResult>>()
    private inactivityTimer: NodeJS.Timeout | null = null
    private autoCompactTimer: NodeJS.Timeout | null = null

    constructor(
        store: Store,
        io: Server,
        rpcRegistry: RpcRegistry,
        sseManager: SSEManager,
        filesDir?: string
    ) {
        this.store = store
        this.eventPublisher = new EventPublisher(sseManager, (event) => this.resolveNamespace(event))
        this.sessionCache = new SessionCache(store, this.eventPublisher, filesDir)
        this.machineCache = new MachineCache(store, this.eventPublisher)
        this.messageService = new MessageService(store, io, this.eventPublisher)
        this.rpcGateway = new RpcGateway(io, rpcRegistry)
        this.threads = new ThreadService(store, this, (sessionId, snapshot) => {
            io.of('/cli').to(`session:${sessionId}`).emit('thread-context', snapshot)
        }, namespace => this.eventPublisher.emit({ type: 'threads-updated', namespace }))
        this.reloadAll()
        this.inactivityTimer = setInterval(() => {
            this.expireInactive()
            void this.threads.flush().catch(error => console.error('Thread notification failed', error))
        }, 5_000)
        this.autoCompactTimer = setInterval(() => this.autoCompact(), 60_000)
    }

    stop(): void {
        if (this.inactivityTimer) {
            clearInterval(this.inactivityTimer)
            this.inactivityTimer = null
        }
        if (this.autoCompactTimer) {
            clearInterval(this.autoCompactTimer)
            this.autoCompactTimer = null
        }
    }

    subscribe(listener: SyncEventListener): () => void {
        return this.eventPublisher.subscribe(listener)
    }

    private resolveNamespace(event: SyncEvent): string | undefined {
        if (event.namespace) {
            return event.namespace
        }
        if ('sessionId' in event) {
            return this.getSession(event.sessionId)?.namespace
        }
        if ('machineId' in event) {
            return this.machineCache.getMachine(event.machineId)?.namespace
        }
        return undefined
    }

    getSessions(): Session[] {
        return this.sessionCache.getSessions()
    }

    getSessionsByNamespace(namespace: string): Session[] {
        return this.sessionCache.getSessionsByNamespace(namespace)
    }

    getSession(sessionId: string): Session | undefined {
        return this.sessionCache.getSession(sessionId) ?? this.sessionCache.refreshSession(sessionId) ?? undefined
    }

    getSessionByNamespace(sessionId: string, namespace: string): Session | undefined {
        const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
            ?? this.sessionCache.refreshSession(sessionId)
        if (!session || session.namespace !== namespace) {
            return undefined
        }
        return session
    }

    getDirectChildSessions(sessionId: string, namespace: string): Session[] {
        return this.sessionCache.getDirectChildSessions(sessionId, namespace)
    }

    getDescendantSessions(sessionId: string, namespace: string): Session[] {
        return this.sessionCache.getDescendantSessions(sessionId, namespace)
    }

    resolveSessionAccess(
        sessionId: string,
        namespace: string
    ): { ok: true; sessionId: string; session: Session } | { ok: false; reason: 'not-found' | 'access-denied' } {
        return this.sessionCache.resolveSessionAccess(sessionId, namespace)
    }

    getActiveSessions(): Session[] {
        return this.sessionCache.getActiveSessions()
    }

    getMachines(): Machine[] {
        return this.machineCache.getMachines()
    }

    getMachinesByNamespace(namespace: string): Machine[] {
        return this.machineCache.getMachinesByNamespace(namespace)
    }

    getMachine(machineId: string): Machine | undefined {
        return this.machineCache.getMachine(machineId)
    }

    getMachineByNamespace(machineId: string, namespace: string): Machine | undefined {
        return this.machineCache.getMachineByNamespace(machineId, namespace)
    }

    getOnlineMachines(): Machine[] {
        return this.machineCache.getOnlineMachines()
    }

    getOnlineMachinesByNamespace(namespace: string): Machine[] {
        return this.machineCache.getOnlineMachinesByNamespace(namespace)
    }

    getMessagesPage(sessionId: string, options: {
        limit: number
        beforeSeq: number | null
        afterSeq: number | null
        role?: SessionHistoryRole
        toolGroups?: boolean
    }): {
        messages: DecryptedMessage[]
        page: {
            limit: number
            beforeSeq: number | null
            nextBeforeSeq: number | null
            afterSeq: number | null
            nextAfterSeq: number | null
            hasMore: boolean
        }
    } {
        return this.messageService.getMessagesPage(sessionId, options)
    }

    getMessagesAfter(sessionId: string, options: { afterSeq: number; limit: number }): DecryptedMessage[] {
        return this.messageService.getMessagesAfter(sessionId, options)
    }

    getToolGroupMessages(
        sessionId: string,
        options: { firstSeq: number; lastSeq: number }
    ): DecryptedMessage[] {
        return this.messageService.getToolGroupMessages(sessionId, options)
    }

    getLatestMessageSeq(sessionId: string): number {
        return this.messageService.getLatestMessageSeq(sessionId)
    }

    getSessionHistory(sessionId: string, options: SessionHistoryOptions): SessionHistoryResult {
        return this.messageService.getSessionHistory(sessionId, options)
    }

    getUserMessageHistory(sessionId: string, limit: number): UserMessageHistoryResult {
        return this.messageService.getUserMessageHistory(sessionId, limit)
    }

    /**
     * Export full conversation in the same shape as public shared `?fmt=json`.
     * Returns null when the session is missing from the store.
     */
    exportSessionShareJson(sessionId: string): RenderedShare | null {
        return exportSessionShareJson(this.store, sessionId)
    }

    trimMessages(
        sessionId: string,
        options: { mode: 'before' | 'after' | 'single'; seq: number }
    ): { deleted: number } {
        const result = this.messageService.trimMessages(sessionId, options)
        if (result.deleted > 0) {
            this.eventPublisher.emit({ type: 'messages-trimmed', sessionId })
        }
        return result
    }

    handleRealtimeEvent(event: SyncEvent): void {
        if (event.type === 'session-updated' && event.sessionId) {
            this.sessionCache.refreshSession(event.sessionId)
            return
        }

        if (event.type === 'machine-updated' && event.machineId) {
            this.machineCache.refreshMachine(event.machineId)
            return
        }

        if (event.type === 'message-received' && event.sessionId) {
            if (!this.getSession(event.sessionId)) {
                this.sessionCache.refreshSession(event.sessionId)
            }
        }

        this.eventPublisher.emit(event)
    }

    handleSessionAlive(payload: {
        sid: string
        time: number
        thinking?: boolean
        mode?: 'local' | 'remote'
        permissionMode?: PermissionMode
        modelMode?: ModelMode
    }): void {
        this.sessionCache.handleSessionAlive(payload)
    }

    handleSessionEnd(payload: { sid: string; time: number }): void {
        this.sessionCache.handleSessionEnd(payload)
    }

    forceSessionIdle(sessionId: string, options?: { active?: boolean; time?: number }): void {
        this.sessionCache.forceIdle(sessionId, options)
    }

    handleMachineAlive(payload: { machineId: string; time: number }): void {
        this.machineCache.handleMachineAlive(payload)
    }

    private autoCompact(now: number = Date.now()): void {
        for (const session of this.sessionCache.getActiveSessions()) {
            const minTokens = autoCompactMinTokens(this.store.preferences.get(session.namespace, AUTO_COMPACT_PREFERENCE))
            if (!shouldAutoCompact(session, minTokens,
                this.store.messages.getMessages(session.id, 20),
                this.store.messages.getMessages(session.id, 1, undefined, 'user')[0], now)) continue
            void this.sendMessage(session.id, { text: '/compact' })
                .catch(error => console.error(`Auto-compact failed for session ${session.id}`, error))
        }
    }

    private expireInactive(): void {
        this.sessionCache.expireInactive()
        this.machineCache.expireInactive()
    }

    private reloadAll(): void {
        this.sessionCache.reloadAll()
        this.machineCache.reloadAll()
    }

    getOrCreateSession(
        tag: string,
        metadata: unknown,
        agentState: unknown,
        namespace: string,
        parentSessionId?: string | null
    ): Session {
        return this.sessionCache.getOrCreateSession(tag, metadata, agentState, namespace, parentSessionId)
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
        return this.sessionCache.createSession(tag, metadata, namespace, options)
    }

    getOrCreateMachine(id: string, metadata: unknown, runnerState: unknown, namespace: string, apiKeyId: string | null = null): Machine {
        return this.machineCache.getOrCreateMachine(id, metadata, runnerState, namespace, apiKeyId)
    }

    refreshMachine(machineId: string): Machine | null {
        return this.machineCache.refreshMachine(machineId)
    }

    async sendMessage(
        sessionId: string,
        payload: {
            text: string
            localId?: string | null
            attachments?: Array<{
                id: string
                filename: string
                mimeType: string
                size: number
                path: string
                previewUrl?: string
            }>
            threadNotification?: boolean
            senderSessionId?: string
            sentFrom?: 'telegram-bot' | 'webapp' | 'lobstear' | 'cli'
        }
    ): Promise<{ seq: number }> {
        // Read session/global prompt from DB, then append shared HAPI prompt
        const session = this.sessionCache.getSession(sessionId)
        let systemPrompt: string | undefined
        if (session) {
            const uiState = this.sessionCache.getSessionUiState(sessionId, session.namespace)
            let sessionSp: string | undefined
            let includeGlobal = false
            if (uiState && typeof uiState === 'object') {
                const state = uiState as Record<string, unknown>
                const sp = state.systemPrompt
                if (typeof sp === 'string' && sp) sessionSp = sp
                includeGlobal = state.useGlobalPrompt !== false
            }
            const globalSp = this.store.preferences.get(session.namespace, 'systemPrompt')
            systemPrompt = buildMessageAppendSystemPrompt({
                globalPrompt: globalSp,
                sessionPrompt: sessionSp,
                includeGlobal
            })
        }

        return await this.messageService.sendMessage(sessionId, {
            ...payload,
            systemPrompt
        })
    }

    async approvePermission(
        sessionId: string,
        requestId: string,
        mode?: PermissionMode,
        allowTools?: string[],
        decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort',
        answers?: Record<string, string[]> | Record<string, { answers: string[] }>
    ): Promise<void> {
        await this.rpcGateway.approvePermission(sessionId, requestId, mode, allowTools, decision, answers)
    }

    async denyPermission(
        sessionId: string,
        requestId: string,
        decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
    ): Promise<void> {
        await this.rpcGateway.denyPermission(sessionId, requestId, decision)
    }

    async abortSession(sessionId: string): Promise<void> {
        await this.rpcGateway.abortSession(sessionId)
    }

    async interruptSession(sessionId: string): Promise<void> {
        await this.rpcGateway.interruptSession(sessionId)
    }

    async archiveSession(sessionId: string): Promise<void> {
        const session = this.getSession(sessionId)
        if (!session) {
            throw new Error('Session not found')
        }

        const targets = [...this.getDescendantSessions(sessionId, session.namespace), session]
        for (const target of targets) {
            if (!target.active) {
                continue
            }
            await this.rpcGateway.killSession(target.id)
            this.handleSessionEnd({ sid: target.id, time: Date.now() })
        }
    }

    async switchSession(sessionId: string, to: 'remote' | 'local'): Promise<void> {
        await this.rpcGateway.switchSession(sessionId, to)
    }

    async renameSession(sessionId: string, name: string): Promise<void> {
        await this.sessionCache.renameSession(sessionId, name)
    }

    async setSessionSummary(sessionId: string, text: string): Promise<void> {
        await this.sessionCache.setSessionSummary(sessionId, text)
    }

    reparentSession(sessionId: string, parentSessionId: string | null): void {
        this.sessionCache.reparentSession(sessionId, parentSessionId)
    }

    async deleteSession(
        sessionId: string,
        options?: { mode?: 'single' | 'detach-children' | 'recursive' }
    ): Promise<void> {
        await this.sessionCache.deleteSession(sessionId, options)
    }

    async pruneEmptySessions(
        namespace: string,
        options?: { dryRun?: boolean }
    ): Promise<{ found: number; deleted: number; failed: number }> {
        return await this.sessionCache.pruneEmptySessions(namespace, options)
    }

    updateMachineNotes(machineId: string, notes: string | null): Machine | null {
        return this.machineCache.updateMachineNotes(machineId, notes)
    }

    deleteMachine(machineId: string): void {
        this.machineCache.deleteMachine(machineId)
    }

    async listSessionProfiles(sessionId: string): Promise<CodexProviderOption[]> {
        return this.rpcGateway.listSessionProfiles(sessionId)
    }

    async applySessionProvider(sessionId: string, selection: {
        provider: CodexProviderRef
        name: string
        model: string
        config?: CredentialConfig
    }): Promise<void> {
        const result = await this.rpcGateway.requestSessionProvider(sessionId, selection)
        if (isObject(result) && typeof result.providerSwitchError === 'string'
            && Object.hasOwn(CODEX_PROVIDER_SWITCH_ERRORS, result.providerSwitchError)) {
            throw new Error(CODEX_PROVIDER_SWITCH_ERRORS[result.providerSwitchError])
        }
        if (!isObject(result) || !isObject(result.applied) || typeof result.applied.modelMode !== 'string') {
            // Do not forward agent errors that could contain configuration details.
            throw new Error('Provider switch failed; ensure the session is idle and remote')
        }
        this.sessionCache.applySessionConfig(sessionId, { modelMode: result.applied.modelMode })
    }

    async applySessionConfig(
        sessionId: string,
        config: {
            permissionMode?: PermissionMode
            modelMode?: ModelMode
            effortMode?: import('@hapi/protocol/types').EffortMode
        }
    ): Promise<void> {
        const result = await this.rpcGateway.requestSessionConfig(sessionId, config)
        if (!result || typeof result !== 'object') {
            throw new Error('Invalid response from session config RPC')
        }
        const obj = result as {
            applied?: {
                permissionMode?: Session['permissionMode']
                modelMode?: Session['modelMode']
                effortMode?: Session['effortMode']
            }
        }
        const applied = obj.applied
        if (!applied || typeof applied !== 'object') {
            throw new Error('Missing applied session config')
        }

        this.sessionCache.applySessionConfig(sessionId, applied)
    }

    /**
     * The provider credential a session was running on, so resume and fork relaunch it the same way.
     * Undefined when the session used a credential that no longer exists or no longer fits the agent.
     */
    private sessionProvider(metadata: Metadata, flavor: AgentFlavor, namespace: string): { credential?: StoredCredential; credentialId?: string; model?: string } | undefined {
        const providerMetadata = flavor === 'claude' ? metadata.claudeProvider
            : flavor === 'codex' ? metadata.codexProvider
                : flavor === 'pi' ? metadata.piProvider
                    : flavor === 'gemini' ? metadata.geminiProvider
                        : flavor === 'opencode' ? metadata.opencodeProvider
                            : undefined
        const providerRef = providerMetadata?.provider.source === 'credential' ? providerMetadata.provider : undefined
        if (!providerRef) return {}
        const credential = isSessionCredentialAgent(flavor)
            ? this.store.credentials.getCredentialByNamespace(providerRef.credentialId, namespace)
            : null
        if (!credential || !isSessionCredentialAgent(flavor) || !credentialProtocolFor(credential.config, flavor)) return undefined
        const model = metadata.modelMode && metadata.modelMode !== 'default' && metadata.modelMode !== 'auto' ? metadata.modelMode : undefined
        return { credential, credentialId: providerRef.credentialId, model }
    }

    private async restoreSessionModes(sessionId: string, sourceMetadata: {
        permissionMode?: PermissionMode
        modelMode?: ModelMode
        effortMode?: import('@hapi/protocol/types').EffortMode
    }): Promise<void> {
        const config: {
            permissionMode?: PermissionMode
            modelMode?: ModelMode
            effortMode?: import('@hapi/protocol/types').EffortMode
        } = {}
        if (sourceMetadata.permissionMode) config.permissionMode = sourceMetadata.permissionMode
        if (sourceMetadata.modelMode) config.modelMode = sourceMetadata.modelMode
        if (sourceMetadata.effortMode) config.effortMode = sourceMetadata.effortMode
        if (config.permissionMode || config.modelMode || config.effortMode) {
            try {
                await this.applySessionConfig(sessionId, config)
            } catch {
                // Best-effort: don't fail resume/fork if mode restoration fails
            }
        }
    }

    async spawnSession(
        machineId: string,
        directory: string,
        agent: 'claude' | 'codex' | 'cursor' | 'gemini' | 'grok' | 'agy' | 'opencode' | 'pi' = 'claude',
        model?: string,
        yolo?: boolean,
        sessionType?: 'simple' | 'worktree',
        worktreeName?: string,
        resumeSessionId?: string,
        parentSessionId?: string,
        credential?: CredentialConfig,
        credentialName?: string,
        credentialId?: string
    ): Promise<{ type: 'success'; sessionId: string } | { type: 'error'; message: string }> {
        const spawnedAt = Date.now()
        // The parent only places the session in the tree; its configuration comes from the request alone.
        const result = await this.rpcGateway.spawnSession(machineId, directory, agent, model, yolo, sessionType, worktreeName, resumeSessionId, undefined, undefined, undefined, parentSessionId, credential, credentialName, credentialId)

        if (result.type === 'success') {
            const session = this.getSession(result.sessionId)
            if (session && session.createdAt < spawnedAt - 30_000) {
                const ageSeconds = Math.round((spawnedAt - session.createdAt) / 1000)
                return { type: 'error', message: `Spawn returned a stale session (created ${ageSeconds}s ago, id: ${result.sessionId}). This may indicate orphaned CLI processes — try stopping them and retrying.` }
            }
        }

        return result
    }

    /**
     * Find the online machine a session belongs to.
     *
     * A session is pinned to the host that created it, because its agent
     * transcript (`~/.claude/projects/**.jsonl` and friends) only exists on that
     * disk. So we match `machineId` first, fall back to `host` for machines that
     * were re-registered, and deliberately never fall back to some other machine.
     */
    private pickTargetMachine(metadata: Metadata | null | undefined, namespace: string): Machine | null {
        if (!metadata) {
            return null
        }
        const onlineMachines = this.machineCache.getOnlineMachinesByNamespace(namespace)
        if (metadata.machineId) {
            const exact = onlineMachines.find((machine) => machine.id === metadata.machineId)
            if (exact) return exact
        }
        if (metadata.host) {
            const hostMatch = onlineMachines.find((machine) => machine.metadata?.host === metadata.host)
            if (hostMatch) return hostMatch
        }
        return null
    }

    async resumeSession(sessionId: string, namespace: string): Promise<ResumeSessionResult> {
        const key = JSON.stringify([namespace, sessionId])
        const pending = this.pendingResumes.get(key)
        if (pending) return pending
        const resume = this.resumeSessionOnce(sessionId, namespace)
        this.pendingResumes.set(key, resume)
        try {
            return await resume
        } finally {
            this.pendingResumes.delete(key)
        }
    }

    private async resumeSessionOnce(sessionId: string, namespace: string): Promise<ResumeSessionResult> {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return {
                type: 'error',
                message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }

        const session = access.session
        if (session.active) {
            return { type: 'success', sessionId: access.sessionId }
        }

        const metadata = session.metadata
        if (!metadata || typeof metadata.path !== 'string') {
            return { type: 'error', message: 'Session metadata missing path', code: 'resume_unavailable' }
        }

        const flavor = normalizeAgentFlavor(metadata.flavor)
        const resumeToken = getAgentResumeToken(metadata, flavor)

        // A placeholder from `hapi session create` has never run an agent: start a fresh one into it.
        if (!resumeToken && metadata.startedBy) {
            return { type: 'error', message: 'Resume session ID unavailable', code: 'resume_unavailable' }
        }

        const targetMachine = this.pickTargetMachine(metadata, namespace)
        if (!targetMachine) {
            return { type: 'error', message: 'No machine online', code: 'no_machine_online' }
        }

        const sessionTag = this.sessionCache.getSessionTag(access.sessionId)

        const isYolo = metadata.permissionMode === 'bypassPermissions'
            || metadata.permissionMode === 'yolo'
            || metadata.permissionMode === 'safe-yolo'

        const provider = this.sessionProvider(metadata, flavor, namespace)
        if (!provider) {
            return { type: 'error', message: 'Selected provider credential is no longer available', code: 'resume_unavailable' }
        }
        const { credential: sessionCredential, credentialId, model: spawnModel } = provider

        const spawnResult = await this.rpcGateway.spawnSession(
            targetMachine.id,
            metadata.path,
            flavor,
            spawnModel,
            isYolo || undefined,
            undefined,
            undefined,
            resumeToken,
            undefined,
            undefined,
            sessionTag ?? undefined,
            undefined,
            sessionCredential?.config,
            sessionCredential?.name,
            credentialId,
            access.sessionId
        )

        if (spawnResult.type !== 'success') {
            return { type: 'error', message: spawnResult.message, code: 'resume_failed' }
        }

        const becameActive = await this.waitForSessionActive(spawnResult.sessionId)
        if (!becameActive) {
            return { type: 'error', message: 'Session failed to become active', code: 'resume_failed' }
        }

        await this.restoreSessionModes(spawnResult.sessionId, metadata)

        return { type: 'success', sessionId: spawnResult.sessionId }
    }

    async waitForSessionActive(sessionId: string, timeoutMs: number = 15_000): Promise<boolean> {
        const start = Date.now()
        while (Date.now() - start < timeoutMs) {
            const session = this.getSession(sessionId)
            if (session?.active) {
                return true
            }
            await new Promise((resolve) => setTimeout(resolve, 250))
        }
        return false
    }

    async forkSession(
        sessionId: string,
        messageSeq: number,
        namespace: string,
        targetFlavor?: AgentFlavor,
        fullAgentHistory = false
    ): Promise<ForkSessionResult> {
        // Check the source machine is reachable *before* forking: the fork copies the
        // whole message history up front, so a late bail-out would strand an orphan
        // session row plus a duplicate of every message.
        const sourceAccess = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!sourceAccess.ok) {
            return {
                type: 'error',
                message: sourceAccess.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: sourceAccess.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }
        if (!this.pickTargetMachine(sourceAccess.session.metadata, namespace)) {
            return { type: 'error', message: 'No machine online', code: 'no_machine_online' }
        }

        let forked: { sessionId: string; metadata: Metadata; forkAtTimestamp?: string; sourceAgentSessionId?: string; fullAgentHistory?: boolean }
        try {
            forked = this.sessionCache.forkSession(sessionId, messageSeq, namespace, { targetFlavor, fullAgentHistory })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Fork failed'
            if (message.includes('access denied')) {
                return { type: 'error', message, code: 'access_denied' }
            }
            if (message.includes('not found')) {
                return { type: 'error', message, code: 'session_not_found' }
            }
            return { type: 'error', message, code: 'fork_failed' }
        }

        const { metadata } = forked

        // From here on the forked row exists but no CLI has claimed its tag yet, so
        // every failure has to drop it again or it lingers as an orphan in the
        // session list forever.
        const discardFork = async () => {
            // A slow spawn can still claim the fork's tag after we have given up, so
            // re-read the row and leave anything a CLI has already attached to alone.
            const current = this.sessionCache.refreshSession(forked.sessionId)
            if (current?.active || current?.metadata?.hostPid) {
                return
            }
            try {
                await this.sessionCache.deleteSession(forked.sessionId)
            } catch (error) {
                console.error(`[SyncEngine] Failed to discard forked session ${forked.sessionId}:`, error)
            }
        }

        const targetMachine = this.pickTargetMachine(metadata, namespace)
        if (!targetMachine) {
            await discardFork()
            return { type: 'error', message: 'No machine online', code: 'no_machine_online' }
        }

        const flavor = metadata.flavor === 'codex' || metadata.flavor === 'gemini' || metadata.flavor === 'opencode' || metadata.flavor === 'cursor' || metadata.flavor === 'grok' || metadata.flavor === 'agy' || metadata.flavor === 'pi'
            ? metadata.flavor
            : 'claude' as const

        if (forked.fullAgentHistory && flavor !== 'claude' && flavor !== 'grok') {
            await discardFork()
            return { type: 'error', message:'Full-history native fork is only available for Claude and Grok', code: 'fork_failed' }
        }

        const wantsNativeFullFork = forked.fullAgentHistory === true && (flavor === 'claude' || flavor === 'grok')
        const wantsPointFork = !wantsNativeFullFork && (flavor === 'claude' || flavor === 'codex')
        // Grok: ACP `_x.ai/session/fork` copies full agent history (not message-seq truncated).
        const wantsGrokAgentFork = flavor === 'grok' && Boolean(forked.sourceAgentSessionId)

        // Agent session ID is required for Claude/Codex forks to copy JSONL history.
        // If not yet available (e.g. source session's agent hook hasn't fired), fail early
        // so the user can retry rather than silently starting without history.
        if ((wantsNativeFullFork || (wantsPointFork && forked.forkAtTimestamp)) && !forked.sourceAgentSessionId) {
            await discardFork()
            return { type: 'error', message:'Source session agent not ready yet, please try again later', code: 'fork_not_ready' }
        }

        const isYolo = metadata.permissionMode === 'bypassPermissions'
            || metadata.permissionMode === 'yolo'
            || metadata.permissionMode === 'safe-yolo'

        // A fork runs on the same provider as its source, or not at all.
        const provider = this.sessionProvider(metadata, flavor, namespace)
        if (!provider) {
            await discardFork()
            return { type: 'error', message: 'Selected provider credential is no longer available', code: 'fork_failed' }
        }

        const spawnResult = await this.rpcGateway.spawnSession(
            targetMachine.id,
            metadata.path,
            flavor,
            provider.model,
            isYolo || undefined,
            undefined,
            undefined,
            undefined,
            wantsNativeFullFork || wantsPointFork || wantsGrokAgentFork ? forked.sourceAgentSessionId : undefined,
            wantsPointFork ? forked.forkAtTimestamp : undefined,
            this.sessionCache.getSessionTag(forked.sessionId) ?? undefined,
            undefined,
            provider.credential?.config,
            provider.credential?.name,
            provider.credentialId
        )

        if (spawnResult.type !== 'success') {
            await discardFork()
            return { type: 'error', message: spawnResult.message, code: 'fork_failed' }
        }

        const becameActive = await this.waitForSessionActive(spawnResult.sessionId)
        if (!becameActive) {
            // Only safe to discard when the CLI landed somewhere else; if it claimed the
            // fork itself, the row is a real session that is merely slow to report in.
            if (spawnResult.sessionId !== forked.sessionId) {
                await discardFork()
            }
            return { type: 'error', message: 'Session failed to become active', code: 'fork_failed' }
        }

        if (spawnResult.sessionId !== forked.sessionId) {
            try {
                await this.sessionCache.mergeSessions(forked.sessionId, spawnResult.sessionId, namespace)
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Failed to merge forked session'
                // The merge moves messages out of the fork before deleting it, so a
                // half-finished merge leaves a stripped row behind either way.
                await discardFork()
                return { type: 'error', message, code: 'fork_failed' }
            }
        }

        await this.restoreSessionModes(spawnResult.sessionId, forked.metadata)

        return { type: 'success', sessionId: spawnResult.sessionId }
    }

    async convertSession(sessionId: string, targetFlavor: 'claude' | 'codex', namespace: string): Promise<ConvertSessionResult> {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return {
                type: 'error',
                message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }

        const sourceFlavor = access.session.metadata?.flavor === 'codex' ? 'codex' : 'claude'
        if (sourceFlavor === targetFlavor) {
            return {
                type: 'error',
                message: `Session already uses ${targetFlavor}`,
                code: 'already_target_flavor'
            }
        }

        const metadata = access.session.metadata
        if (!metadata?.path) {
            return {
                type: 'error',
                message: 'Source session has no workspace path',
                code: 'convert_failed'
            }
        }

        const targetMachine = this.pickTargetMachine(metadata, namespace)
        if (!targetMachine) {
            return {
                type: 'error',
                message: 'No machine online',
                code: 'no_machine_online'
            }
        }

        const isYolo = metadata.permissionMode === 'bypassPermissions'
            || metadata.permissionMode === 'yolo'
            || metadata.permissionMode === 'safe-yolo'

        const spawnResult = await this.rpcGateway.spawnSession(
            targetMachine.id,
            metadata.path,
            targetFlavor,
            undefined,
            isYolo || undefined
        )
        if (spawnResult.type !== 'success') {
            return {
                type: 'error',
                message: spawnResult.message,
                code: 'convert_failed'
            }
        }

        const becameActive = await this.waitForSessionActive(spawnResult.sessionId)
        if (!becameActive) {
            return {
                type: 'error',
                message: 'Session failed to become active',
                code: 'convert_failed'
            }
        }

        try {
            await this.restoreSessionModes(spawnResult.sessionId, metadata)
        } catch {
            // Best-effort mode restore; keep conversion flow running
        }

        this.store.threads.inherit(sessionId, spawnResult.sessionId, namespace)
        this.threads.changed(namespace)
        const bootstrapPrompt = this.buildContinueWithPrompt(sessionId)
        try {
            await this.sendMessage(spawnResult.sessionId, {
                text: bootstrapPrompt,
                sentFrom: 'webapp'
            })
        } catch (error) {
            return {
                type: 'error',
                message: error instanceof Error ? error.message : 'Failed to send continue prompt',
                code: 'convert_failed'
            }
        }

        return { type: 'success', sessionId: spawnResult.sessionId }
    }

    /**
     * Hand a session to a different agent without leaving the session behind.
     *
     * The hub-side conversation is agent-agnostic — rendering keys off each message's own envelope,
     * not the session's flavor — so the same session id keeps one continuous thread across the
     * handover. What is not portable is the agent's private transcript, so each agent keeps its own
     * and resumes it on the way back in; the turns it missed are covered by the catch-up prompt.
     */
    async switchSessionAgent(
        sessionId: string,
        targetFlavor: AgentFlavor,
        namespace: string,
        options?: {
            resetContext?: boolean
            injectCatchUpPrompt?: boolean
            model?: string
            credential?: CredentialConfig
            credentialName?: string
            credentialId?: string
        }
    ): Promise<SwitchAgentResult> {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return {
                type: 'error',
                message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }

        const metadata = access.session.metadata
        if (!metadata?.path) {
            return { type: 'error', message: 'Session has no workspace path', code: 'switch_failed' }
        }

        const currentFlavor = normalizeAgentFlavor(metadata.flavor)
        const resetContext = options?.resetContext === true
        if (currentFlavor === targetFlavor && !resetContext) {
            return {
                type: 'error',
                message: `Session already uses ${targetFlavor}`,
                code: 'already_target_flavor'
            }
        }

        const targetMachine = this.pickTargetMachine(metadata, namespace)
        if (!targetMachine) {
            return { type: 'error', message: 'No machine online', code: 'no_machine_online' }
        }

        // The outgoing agent owns the session's socket; leaving it attached would have two agents
        // answering the same messages.
        if (access.session.active) {
            try {
                await this.rpcGateway.killSession(access.sessionId)
                this.handleSessionEnd({ sid: access.sessionId, time: Date.now() })
            } catch (error) {
                return {
                    type: 'error',
                    message: error instanceof Error ? error.message : 'Failed to stop the current agent',
                    code: 'switch_failed'
                }
            }
        }

        const lastSeq = this.store.messages.getMaxSeq(access.sessionId)
        let handover: { resumeToken: string | undefined; incoming: AgentDriverState | undefined }
        try {
            handover = await this.sessionCache.recordAgentHandover(access.sessionId, {
                fromFlavor: currentFlavor,
                toFlavor: targetFlavor,
                lastSeq,
                resetContext
            })
        } catch (error) {
            return {
                type: 'error',
                message: error instanceof Error ? error.message : 'Failed to record the handover',
                code: 'switch_failed'
            }
        }

        const isYolo = metadata.permissionMode === 'bypassPermissions'
            || metadata.permissionMode === 'yolo'
            || metadata.permissionMode === 'safe-yolo'

        // Reusing the existing session tag is what keeps this the same session: the CLI resolves the
        // tag back to this row and overwrites `flavor` with whichever agent it actually launched.
        const sessionTag = this.sessionCache.getSessionTag(access.sessionId)
        const spawnResult = await this.rpcGateway.spawnSession(
            targetMachine.id,
            metadata.path,
            targetFlavor,
            options?.model,
            isYolo || undefined,
            undefined,
            undefined,
            handover.resumeToken,
            undefined,
            undefined,
            sessionTag ?? undefined,
            undefined,
            options?.credential,
            options?.credentialName,
            options?.credentialId
        )
        if (spawnResult.type !== 'success') {
            return { type: 'error', message: spawnResult.message, code: 'switch_failed' }
        }

        const becameActive = await this.waitForSessionActive(spawnResult.sessionId)
        if (!becameActive) {
            return { type: 'error', message: 'Session failed to become active', code: 'switch_failed' }
        }

        // Each agent gets back the modes it was last driving with, not the outgoing agent's, which
        // may not even be valid for this flavor. An explicit model choice on this switch wins.
        const restoredModes = handover.incoming ? { ...handover.incoming } : {}
        if (options?.model) restoredModes.modelMode = options.model
        if (Object.keys(restoredModes).length > 0) {
            await this.restoreSessionModes(spawnResult.sessionId, restoredModes)
        }

        // An agent resuming its own transcript that missed nothing has nothing to catch up on, and
        // a prompt telling it so would only burn a turn.
        const resumedFromSeq = handover.resumeToken ? handover.incoming?.lastSeq : undefined
        const missedNothing = resumedFromSeq !== undefined && resumedFromSeq >= lastSeq

        if (options?.injectCatchUpPrompt !== false && !missedNothing) {
            try {
                await this.sendMessage(spawnResult.sessionId, {
                    text: this.buildAgentCatchUpPrompt({
                        previousFlavor: currentFlavor,
                        resumedFromSeq,
                        lastSeq
                    }),
                    sentFrom: 'webapp'
                })
            } catch (error) {
                return {
                    type: 'error',
                    message: error instanceof Error ? error.message : 'Failed to send the catch-up prompt',
                    code: 'switch_failed'
                }
            }
        }

        return {
            type: 'success',
            sessionId: spawnResult.sessionId,
            resumedTranscript: handover.resumeToken !== undefined
        }
    }

    /**
     * What the incoming agent is told on arrival. An agent resuming its own transcript only has to
     * read the turns it missed; one starting cold has to read the session.
     */
    private buildAgentCatchUpPrompt(input: {
        previousFlavor: AgentFlavor
        resumedFromSeq: number | undefined
        lastSeq: number
    }): string {
        if (input.resumedFromSeq !== undefined) {
            return [
                `You are resuming this session. ${input.previousFlavor} drove it while you were away.`,
                '',
                `Read only what you missed — messages ${input.resumedFromSeq + 1} to ${input.lastSeq}:`,
                `   hapi session context --after-seq ${input.resumedFromSeq}`,
                '',
                'Then summarize what changed while you were away in two or three lines, and stop.',
                'Do not start new work until the user asks.'
            ].join('\n')
        }

        return [
            `You are taking over this session from ${input.previousFlavor}. You have no history of it.`,
            '',
            'Recover context before doing anything:',
            '',
            '   hapi session context --turns 20',
            '',
            'Then summarize the state of the work in a few lines, and stop.',
            'Do not start new work until the user asks.'
        ].join('\n')
    }

    private buildContinueWithPrompt(sourceSessionId: string): string {
        return [
            `Continue work from source session: ${sourceSessionId}.`,
            '',
            'Recover context using these methods (prefer top to bottom):',
            '',
            '1) Ask the source session directly (best for recent context):',
            `   hapi session send ${sourceSessionId} "summarize what you were working on and current status"`,
            '',
            '2) Read the source session context:',
            `   hapi session context --session ${sourceSessionId} --turns 20`,
            '',
            'Rules:',
            '1) Retrieve relevant context before coding.',
            '2) Use hapi session send to ask for a fresh summary, then read it with session context.',
            '3) Output a short "Recovered context" summary before action.'
        ].join('\n')
    }

    async checkPathsExist(machineId: string, paths: string[]): Promise<Record<string, boolean>> {
        return await this.rpcGateway.checkPathsExist(machineId, paths)
    }

    async getUsage(machineId: string, provider: 'claude' | 'codex' | 'grok' | 'agy'): Promise<unknown> {
        return await this.rpcGateway.getUsage(machineId, provider)
    }

    async backgroundTask(sessionId: string, taskId: string, action: 'output' | 'stop'): Promise<unknown> {
        return await this.rpcGateway.backgroundTask(sessionId, taskId, action)
    }

    async getGoal(sessionId: string): Promise<unknown> {
        return await this.rpcGateway.getGoal(sessionId)
    }

    async getClaudeUsage(sessionId: string): Promise<unknown> {
        return await this.rpcGateway.getClaudeUsage(sessionId)
    }

    async setGoal(sessionId: string, params: unknown): Promise<unknown> {
        return await this.rpcGateway.setGoal(sessionId, params)
    }

    async clearGoal(sessionId: string): Promise<unknown> {
        return await this.rpcGateway.clearGoal(sessionId)
    }

    async applyCredentials(
        machineId: string,
        agent: CredentialAgent,
        config: CredentialConfig
    ): Promise<RpcApplyCredentialsResponse> {
        return await this.rpcGateway.applyCredentials(machineId, agent, config)
    }

    async readCredentials(
        machineId: string,
        agent: CredentialAgent
    ): Promise<RpcReadCredentialsResponse> {
        return await this.rpcGateway.readCredentials(machineId, agent)
    }

    async importSshKey(machineId: string, publicKey: string): Promise<RpcImportSshKeyResponse> {
        return await this.rpcGateway.importSshKey(machineId, publicKey)
    }

    async getGitStatus(sessionId: string, cwd?: string): Promise<RpcCommandResponse> {
        return await this.rpcGateway.getGitStatus(sessionId, cwd)
    }

    async getGitDiffNumstat(sessionId: string, options: { cwd?: string; staged?: boolean }): Promise<RpcCommandResponse> {
        return await this.rpcGateway.getGitDiffNumstat(sessionId, options)
    }

    async getGitDiffFile(sessionId: string, options: { cwd?: string; filePath: string; staged?: boolean }): Promise<RpcCommandResponse> {
        return await this.rpcGateway.getGitDiffFile(sessionId, options)
    }

    async readSessionFile(sessionId: string, path: string, cwd?: string): Promise<RpcReadFileResponse> {
        return await this.rpcGateway.readSessionFile(sessionId, path, cwd)
    }

    async listDirectory(sessionId: string, path: string, cwd?: string): Promise<RpcListDirectoryResponse> {
        return await this.rpcGateway.listDirectory(sessionId, path, cwd)
    }

    async uploadFile(sessionId: string, filename: string, content: string, mimeType: string): Promise<RpcUploadFileResponse> {
        return await this.rpcGateway.uploadFile(sessionId, filename, content, mimeType)
    }

    async deleteUploadFile(sessionId: string, path: string): Promise<RpcDeleteUploadResponse> {
        return await this.rpcGateway.deleteUploadFile(sessionId, path)
    }

    async runRipgrep(sessionId: string, args: string[], cwd?: string): Promise<RpcCommandResponse> {
        return await this.rpcGateway.runRipgrep(sessionId, args, cwd)
    }

    async listSlashCommands(sessionId: string, agent: string): Promise<{
        success: boolean
        commands?: Array<{ name: string; description?: string; source: 'builtin' | 'user' | 'plugin' | 'project' }>
        error?: string
    }> {
        return await this.rpcGateway.listSlashCommands(sessionId, agent)
    }

    async listSkills(sessionId: string): Promise<{
        success: boolean
        skills?: Array<{ name: string; description?: string }>
        error?: string
    }> {
        return await this.rpcGateway.listSkills(sessionId)
    }

    async getSessionDebugState(sessionId: string): Promise<RpcSessionDebugStateResponse> {
        return await this.rpcGateway.getSessionDebugState(sessionId)
    }

    getSessionUiState(sessionId: string, namespace: string): unknown | null {
        const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
            ?? this.sessionCache.refreshSession(sessionId)
        if (!session || session.namespace !== namespace) {
            return null
        }
        return this.sessionCache.getSessionUiState(sessionId, namespace)
    }

    updateSessionUiState(sessionId: string, namespace: string, uiState: unknown): boolean {
        const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
            ?? this.sessionCache.refreshSession(sessionId)
        if (!session || session.namespace !== namespace) {
            return false
        }
        return this.sessionCache.updateSessionUiState(sessionId, namespace, uiState)
    }
}
