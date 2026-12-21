import type { CodexModelInfo } from '@hapi/protocol/types'
import type { ChatSourceMessage } from '@hapi/protocol/chat'
import type { CredentialConfig, CredentialModel } from '@hapi/protocol'
import type {
    AgentDriverSegment,
    Session,
    SessionSummary,
    SyncEvent as ProtocolSyncEvent,
    WorktreeMetadata
} from '@hapi/protocol/types'

export type {
    AgentState,
    AttachmentMetadata,
    ClaudeModelInfo,
    ModelMode,
    PermissionMode,
    Session,
    SessionSummary,
    SessionSummaryMetadata,
    TeamMember,
    TeamMessage,
    TeamState,
    TeamTask,
    TodoItem,
    WorktreeMetadata
} from '@hapi/protocol/types'

export type SessionMetadataSummary = {
    path: string
    host: string
    version?: string
    name?: string
    os?: string
    summary?: { text: string; updatedAt: number }
    machineId?: string
    tools?: string[]
    flavor?: string | null
    agentDriverSegments?: AgentDriverSegment[]
    worktree?: WorktreeMetadata
}

export type { MessageStatus } from '@hapi/protocol/chat'

/** Wire message plus the optimistic-send fields the web client adds locally. */
export type DecryptedMessage = ChatSourceMessage

export type RunnerState = {
    status?: string
    pid?: number
    httpPort?: number
    startedAt?: number
    shutdownRequestedAt?: number
    shutdownSource?: string
    lastSpawnError?: {
        message: string
        pid?: number
        exitCode?: number | null
        signal?: string | null
        at: number
    } | null
}

export type Machine = {
    id: string
    active: boolean
    metadata: {
        host: string
        platform: string
        happyCliVersion: string
        displayName?: string
        claudeModels?: { value: string; displayName: string; description?: string }[]
        claudeModelsDetectedAt?: number
        codexModels?: CodexModelInfo[]
        codexModelsDetectedAt?: number
    } | null
    runnerState?: RunnerState | null
}

export type ManagedMachine = {
    id: string
    namespace: string
    active: boolean
    activeAt: number
    createdAt: number
    updatedAt: number
    metadata: {
        host: string
        platform: string
        happyCliVersion: string
        displayName?: string
    } | null
    apiKeyId: string | null
    apiKeyName: string | null
    notes: string | null
    anonymous?: boolean
}

export type ManagedMachinesResponse = { machines: ManagedMachine[] }

export type AuthResponse = {
    token: string
    user: {
        id: number
        username?: string
        firstName?: string
        lastName?: string
    }
    /** Present when logged in through a session guest grant. */
    guest?: GuestInfo
}

export type GuestInfo = {
    grantId?: string
    allowAgents?: boolean
    threadIds?: string[]
    sessionId: string
}

export type SessionsResponse = { sessions: SessionSummary[] }
export type SessionResponse = { session: Session }
export type SessionUiState = {
    files?: {
        searchQuery?: string
        tab?: 'changes' | 'directories'
    }
    terminal?: {
        cols?: number
        rows?: number
    }
    favorite?: boolean
    pinned?: boolean
    tags?: string[]
    lists?: string[]
    readSeq?: number
    systemPrompt?: string
    useGlobalPrompt?: boolean
    lastGoal?: LastGoal | null
}

export type LastGoal = {
    objective: string
    tokenBudget?: number | null
    usedAt?: number
}

export type QuickPhraseAction = 'insert' | 'send'

export type QuickPhrase = {
    text: string
    /** What tapping the phrase does; the other action stays one tap away. */
    action: QuickPhraseAction
}

export type FavoriteList = {
    id: string
    name: string
}

export type PreferencesResponse = {
    systemPrompt: string
    quickPhrases: QuickPhrase[]
    favoriteLists: FavoriteList[]
    dashscopeConfigured: boolean
    /** null: off; 0: every idle Claude session. */
    autoCompactMinTokens: number | null
}

export type MessagesResponse = {
    messages: DecryptedMessage[]
    page: {
        limit: number
        beforeSeq: number | null
        nextBeforeSeq: number | null
        afterSeq: number | null
        nextAfterSeq: number | null
        hasMore: boolean
    }
}

export type UserMessagesResponse = {
    messages: Array<{
        id: string
        seq: number
        createdAt: number
        text: string
    }>
    truncated: boolean
}

export type MachinesResponse = { machines: Machine[] }
export type MachinePathsExistsResponse = { exists: Record<string, boolean> }

export type SpawnResponse =
    | { type: 'success'; sessionId: string }
    | { type: 'error'; message: string }

export type GitCommandResponse = {
    success: boolean
    stdout?: string
    stderr?: string
    exitCode?: number
    error?: string
}

export type FileSearchItem = {
    fileName: string
    filePath: string
    fullPath: string
    fileType: 'file' | 'folder'
}

export type FileSearchResponse = {
    success: boolean
    files?: FileSearchItem[]
    error?: string
}

export type DirectoryEntry = {
    name: string
    type: 'file' | 'directory' | 'other'
    size?: number
    modified?: number
}

export type ListDirectoryResponse = {
    success: boolean
    entries?: DirectoryEntry[]
    error?: string
}

export type FileReadResponse = {
    success: boolean
    content?: string
    error?: string
}

export type UploadFileResponse = {
    success: boolean
    path?: string
    error?: string
}

export type DeleteUploadResponse = {
    success: boolean
    error?: string
}

export type GitFileStatus = {
    fileName: string
    filePath: string
    fullPath: string
    status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted'
    isStaged: boolean
    isSubmodule?: boolean
    linesAdded: number
    linesRemoved: number
    oldPath?: string
}

export type GitStatusFiles = {
    stagedFiles: GitFileStatus[]
    unstagedFiles: GitFileStatus[]
    branch: string | null
    totalStaged: number
    totalUnstaged: number
}

export type SlashCommand = {
    name: string
    description?: string
    source: 'builtin' | 'user' | 'plugin' | 'project'
    content?: string  // Expanded content for Codex user prompts
    pluginName?: string
}

export type SlashCommandsResponse = {
    success: boolean
    commands?: SlashCommand[]
    error?: string
}

export type SkillSummary = {
    name: string
    description?: string
}

export type SkillsResponse = {
    success: boolean
    skills?: SkillSummary[]
    error?: string
}

export type SessionDebugStateResponse = {
    success: boolean
    timestamp?: number
    launcher?: Record<string, unknown>
    outgoingQueue?: Record<string, unknown>
    error?: string
}

export type UsageRateLimit = {
    utilization: number
    resets_at: string | number
}

type ClaudeExtraUsage = {
    is_enabled: boolean
    monthly_limit: number | null
    used_credits: number | null
    utilization: number | null
}

export type ClaudeUsagePayload = {
    [key: string]: unknown
    five_hour?: UsageRateLimit | null
    seven_day?: UsageRateLimit | null
    seven_day_oauth_apps?: UsageRateLimit | null
    seven_day_opus?: UsageRateLimit | null
    seven_day_sonnet?: UsageRateLimit | null
    seven_day_cowork?: UsageRateLimit | null
    iguana_necktie?: UsageRateLimit | null
    extra_usage?: ClaudeExtraUsage | null
    model_scoped?: Array<{
        display_name?: string | null
        utilization?: number | null
        resets_at?: string | number | null
    }> | null
}

export type CodexUsageWindow = {
    used_percent?: number | null
    reset_at?: number | null
    reset_after_seconds?: number | null
    limit_window_seconds?: number | null
}

export type CodexUsagePayload = {
    user_id?: string | null
    account_id?: string | null
    email?: string | null
    plan_type?: string | null
    rate_limit?: {
        allowed?: boolean | null
        limit_reached?: boolean | null
        primary_window?: CodexUsageWindow | null
        secondary_window?: CodexUsageWindow | null
    } | null
    code_review_rate_limit?: {
        allowed?: boolean | null
        limit_reached?: boolean | null
        primary_window?: CodexUsageWindow | null
        secondary_window?: CodexUsageWindow | null
    } | null
    additional_rate_limits?: unknown
    credits?: {
        has_credits?: boolean | null
        unlimited?: boolean | null
        balance?: string | null
        approx_local_messages?: number[] | null
        approx_cloud_messages?: number[] | null
    } | null
    promo?: unknown
}

/** Grok cli-chat-proxy `/v1/billing` credit numbers are often wrapped as `{ val: number }`. */
export type GrokCreditAmount = number | { val?: number | null } | null | undefined

export type GrokBillingHistoryEntry = {
    billingCycle?: { year?: number | null; month?: number | null } | null
    includedUsed?: GrokCreditAmount
    onDemandUsed?: GrokCreditAmount
    totalUsed?: GrokCreditAmount
}

/** From `GET /v1/billing?format=credits` (what Grok TUI /usage uses). */
export type GrokUsagePeriod = {
    /** e.g. USAGE_PERIOD_TYPE_WEEKLY / USAGE_PERIOD_TYPE_MONTHLY */
    type?: string | null
    start?: string | null
    end?: string | null
}

export type GrokProductUsage = {
    product?: string | null
    usagePercent?: number | null
}

export type GrokBillingConfig = {
    /** Rolling period from `?format=credits` (weekly for SuperGrok-style plans). */
    currentPeriod?: GrokUsagePeriod | null
    creditUsagePercent?: number | null
    productUsage?: GrokProductUsage[] | null
    isUnifiedBillingUser?: boolean | null
    topUpMethod?: string | null
    onDemandUsed?: GrokCreditAmount
    /** Calendar-month dollar pool from default `/v1/billing`. */
    monthlyLimit?: GrokCreditAmount
    used?: GrokCreditAmount
    onDemandCap?: GrokCreditAmount
    prepaidBalance?: GrokCreditAmount
    /** When format=credits: equals currentPeriod start/end (weekly). */
    billingPeriodStart?: string | null
    billingPeriodEnd?: string | null
    /** Merged by CLI from default monthly response. */
    monthlyPeriodStart?: string | null
    monthlyPeriodEnd?: string | null
    history?: GrokBillingHistoryEntry[] | null
}

export type GrokUsagePayload = {
    config?: GrokBillingConfig | null
    /** Some responses may flatten fields at the root. */
    currentPeriod?: GrokUsagePeriod | null
    creditUsagePercent?: number | null
    productUsage?: GrokProductUsage[] | null
    monthlyLimit?: GrokCreditAmount
    used?: GrokCreditAmount
    onDemandCap?: GrokCreditAmount
    onDemandUsed?: GrokCreditAmount
    prepaidBalance?: GrokCreditAmount
    billingPeriodStart?: string | null
    billingPeriodEnd?: string | null
    monthlyPeriodStart?: string | null
    monthlyPeriodEnd?: string | null
    history?: GrokBillingHistoryEntry[] | null
}

/** From `agy usage --json` (`command.data`). */
export type AgyUsagePayload = {
    groups?: Array<{
        name: string
        buckets?: Array<{
            id: string
            name: string
            window?: string
            remaining_fraction: number
            reset_time?: string
        }>
    }>
}

export type UsageResponse = {
    success: boolean
    provider?: 'claude' | 'codex' | 'grok' | 'agy'
    usage?: ClaudeUsagePayload | CodexUsagePayload | GrokUsagePayload | AgyUsagePayload
    error?: string
}

export type ModelPricing = {
    model: string
    inputPerMillion: number
    outputPerMillion: number
    cachedInputPerMillion: number
    updatedAt: number
}

export type PushSubscriptionKeys = {
    p256dh: string
    auth: string
}

export type PushSubscriptionPayload = {
    endpoint: string
    keys: PushSubscriptionKeys
}

export type PushUnsubscribePayload = {
    endpoint: string
}

export type PushVapidPublicKeyResponse = {
    publicKey: string
}

export type VisibilityPayload = {
    subscriptionId: string
    visibility: 'visible' | 'hidden'
}

export type SharedSessionResponse = {
    session: {
        id: string
        title: string
        flavor: string | null
        createdAt: number
        updatedAt: number
        active: boolean
    }
}

export type ShareSessionResponse = {
    shareToken: string
}

export type SessionShareStatusResponse = {
    shareToken: string | null
}

export type GuestGrantExpiry = '1h' | '1d' | '7d' | '30d'

export type GuestGrant = {
    allowAgents: boolean
    threadIds: string[]
    id: string
    description: string | null
    redeemed: boolean
    createdAt: number
    expiresAt: number
}

export type SharedSessionSummary = {
    id: string
    title: string
    flavor: string | null
    active: boolean
    createdAt: number
    updatedAt: number
}

export type SharedSessionsResponse = {
    sessions: SharedSessionSummary[]
}

export type Credential = {
    id: string
    name: string
    config: CredentialConfig
    createdAt: number
    updatedAt: number
}

export type CredentialsResponse = {
    credentials: Credential[]
}

export type CredentialResponse = {
    credential: Credential
}

export type ApplyCredentialsResponse = {
    success: boolean
    error?: string
    written?: string[]
}

export type ReadCredentialsResponse = {
    success: boolean
    config?: CredentialConfig
    error?: string
}

export type DiscoverModelsResponse = {
    models: CredentialModel[]
}

export type ProbeCredentialResponse = {
    endpoints: CredentialConfig['endpoints']
    models: CredentialModel[]
    notes: string[]
}

export type ApiKeyPermission = 'admin' | 'api_keys:manage' | 'sessions:read' | 'sessions:read:all' | 'sessions:write' | 'machines:read' | 'machines:read:all' | 'machines:write' | 'machines:connect' | 'machines:shell' | 'machines:manage' | 'machines:ssh:manage'

export type ApiKey = {
    id: string
    name: string
    keyPrefix: string
    namespace: string
    permissions: ApiKeyPermission[]
    createdAt: number
    revokedAt: number | null
    lastUsedAt: number | null
}

export type ApiKeysResponse = {
    apiKeys: ApiKey[]
}

export type CreateApiKeyResponse = {
    apiKey: ApiKey
    rawKey: string
}

export type UpdateApiKeyResponse = {
    apiKey: ApiKey
}

export type AccessToken = {
    id: string
    apiKeyId: string
    name: string
    tokenPrefix: string
    namespace: string
    permissions: ApiKeyPermission[]
    createdAt: number
    expiresAt: number
    revokedAt: number | null
}

export type AccessTokensResponse = {
    tokens: AccessToken[]
}

export type CreateAccessTokenResponse = {
    token: AccessToken
    rawToken: string
}

export type Speaker = {
    id: string
    name: string
    sessionId: string | null
}

export type SpeakersResponse = { speakers: Speaker[] }
export type SpeakerResponse = { speaker: Speaker }

export type SyncEvent = ProtocolSyncEvent
