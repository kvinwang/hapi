import { z } from 'zod'
import { PERMISSION_MODES } from './modes'

export const PermissionModeSchema = z.enum(PERMISSION_MODES)
// Model modes are open-ended: any non-empty string is passed verbatim to `claude --model`
// (see ModelMode in modes.ts). Known aliases live in MODEL_MODES for UI fallback only.
export const ModelModeSchema = z.string().min(1)
// Agent-reported effort IDs are open-ended; flavor/model validation happens at the API boundary.
export const EffortModeSchema = z.string().min(1)
export type EffortModeSchemaType = z.infer<typeof EffortModeSchema>

/**
 * A Claude model as reported by the Claude Code CLI on a machine
 * (via the stream-json `initialize` control request).
 */
export const ClaudeModelInfoSchema = z.object({
    value: z.string(),
    displayName: z.string(),
    description: z.string().optional()
})
export type ClaudeModelInfo = z.infer<typeof ClaudeModelInfoSchema>

export const ModelEffortCapabilitiesSchema = z.object({
    supportedReasoningEfforts: z.array(z.object({
        reasoningEffort: z.string().min(1),
        description: z.string().optional()
    })).optional(),
    defaultReasoningEffort: z.string().min(1).optional(),
    isDefault: z.boolean().optional()
})

/** A picker-visible model returned by Codex app-server's model/list. */
export const CodexModelInfoSchema = ModelEffortCapabilitiesSchema.extend({
    value: z.string().min(1),
    displayName: z.string().min(1),
    description: z.string().optional()
})
export type CodexModelInfo = z.infer<typeof CodexModelInfoSchema>

const MetadataSummarySchema = z.object({
    text: z.string(),
    updatedAt: z.number()
})

export const WorktreeMetadataSchema = z.object({
    basePath: z.string(),
    branch: z.string(),
    name: z.string(),
    worktreePath: z.string().optional(),
    createdAt: z.number().optional()
})

export type WorktreeMetadata = z.infer<typeof WorktreeMetadataSchema>

export const GoalSchema = z.object({
    threadId: z.string().optional(),
    objective: z.string(),
    status: z.enum(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']),
    tokenBudget: z.number().nullable(),
    tokensUsed: z.number().nullable(),
    timeUsedSeconds: z.number(),
    createdAt: z.number(),
    updatedAt: z.number(),
    source: z.enum(['codex', 'claude-goal'])
})

export type Goal = z.infer<typeof GoalSchema>

export const AgentDriverStateSchema = z.object({
    /** Message sequence at which this agent last handed the session over. */
    lastSeq: z.number().optional(),
    permissionMode: PermissionModeSchema.optional(),
    modelMode: ModelModeSchema.optional(),
    effortMode: EffortModeSchema.optional()
})

export type AgentDriverState = z.infer<typeof AgentDriverStateSchema>

export const AgentDriverSegmentSchema = z.object({
    /** Inclusive message sequence range driven by this agent. */
    fromSeq: z.number(),
    toSeq: z.number(),
    flavor: z.enum(['claude', 'codex', 'gemini', 'opencode', 'cursor', 'grok', 'agy', 'pi']),
    /** Agent-private transcript handle valid for this segment. */
    sessionId: z.string().optional()
})

export type AgentDriverSegment = z.infer<typeof AgentDriverSegmentSchema>

export const CodexProfileNameSchema = z.string().regex(/^[A-Za-z0-9_-]+$/)
export const CodexProviderRefSchema = z.discriminatedUnion('source', [
    z.object({ source: z.literal('default') }),
    z.object({ source: z.literal('profile'), profile: CodexProfileNameSchema }),
    z.object({ source: z.literal('credential'), credentialId: z.string().min(1) })
])
export const CodexProviderSelectionSchema = z.object({
    provider: CodexProviderRefSchema,
    model: z.string().trim().min(1)
}).strict()
export type CodexProviderRef = z.infer<typeof CodexProviderRefSchema>
export type CodexProviderOption = { provider: CodexProviderRef; name: string; model: string }

export const SubagentStatusSchema = z.enum(['running', 'completed', 'failed', 'stopped'])
export type SubagentStatus = z.infer<typeof SubagentStatusSchema>

/** A subagent spawned by the session's agent, keyed by the spawning tool call id. */
export const SubagentEntrySchema = z.object({
    /** The read-only child session holding the subagent's transcript. */
    sessionId: z.string().optional(),
    agentType: z.string().optional(),
    description: z.string().optional(),
    background: z.boolean().optional(),
    status: SubagentStatusSchema,
    startedAt: z.number(),
    endedAt: z.number().optional(),
    /** Latest activity line, e.g. the tool the subagent is running. */
    activity: z.string().optional(),
    totalTokens: z.number().optional(),
    toolUses: z.number().optional(),
    durationMs: z.number().optional(),
    summary: z.string().optional()
})
export type SubagentEntry = z.infer<typeof SubagentEntrySchema>

// 100 finished tasks with three texts each must fit in one 1,000,000-byte Socket.IO metadata update.
const BackgroundTaskTextSchema = z.string().transform((text) => text.slice(0, 500))

export const BackgroundTaskSchema = z.object({
    id: z.string(),
    toolUseId: z.string().optional(),
    parentToolUseId: z.string().optional(),
    description: BackgroundTaskTextSchema,
    command: BackgroundTaskTextSchema.optional(),
    status: z.enum(['running', 'completed', 'failed', 'stopped', 'unknown']),
    startedAt: z.number(),
    finishedAt: z.number().optional(),
    outputFile: z.string().optional(),
    summary: BackgroundTaskTextSchema.optional()
})
export type BackgroundTask = z.infer<typeof BackgroundTaskSchema>

export const MetadataSchema = z.object({
    path: z.string(),
    host: z.string(),
    version: z.string().optional(),
    name: z.string().optional(),
    os: z.string().optional(),
    summary: MetadataSummarySchema.optional(),
    machineId: z.string().optional(),
    claudeSessionId: z.string().optional(),
    codexSessionId: z.string().optional(),
    codexProvider: z.object({
        provider: CodexProviderRefSchema,
        name: z.string()
    }).optional(),
    claudeProvider: z.object({
        provider: CodexProviderRefSchema,
        name: z.string()
    }).optional(),
    geminiProvider: z.object({
        provider: CodexProviderRefSchema,
        name: z.string()
    }).optional(),
    opencodeProvider: z.object({
        provider: CodexProviderRefSchema,
        name: z.string()
    }).optional(),
    geminiSessionId: z.string().optional(),
    opencodeSessionId: z.string().optional(),
    cursorSessionId: z.string().optional(),
    grokSessionId: z.string().optional(),
    agySessionId: z.string().optional(),
    piSessionId: z.string().optional(),
    piProvider: z.object({
        provider: CodexProviderRefSchema,
        name: z.string()
    }).optional(),
    tools: z.array(z.string()).optional(),
    slashCommands: z.array(z.string()).optional(),
    homeDir: z.string().optional(),
    happyHomeDir: z.string().optional(),
    happyLibDir: z.string().optional(),
    happyToolsDir: z.string().optional(),
    startedFromRunner: z.boolean().optional(),
    hostPid: z.number().optional(),
    startedBy: z.enum(['runner', 'terminal']).optional(),
    lifecycleState: z.string().optional(),
    lifecycleStateSince: z.number().optional(),
    archivedBy: z.string().optional(),
    archiveReason: z.string().optional(),
    resolvedModel: z.string().optional(),
    resolvedModelProvider: z.string().optional(),
    resolvedModelAt: z.number().optional(),
    /** Context window size for the active model (tokens), reported by the agent when available. */
    contextWindowTokens: z.number().optional(),
    /** Used context size (tokens) authoritatively reported by the agent (Claude `get_context_usage`). */
    contextTokens: z.number().optional(),
    backgroundTasks: z.record(z.string(), BackgroundTaskSchema).optional(),
    goalAvailable: z.boolean().optional(),
    goalProvider: z.enum(['codex', 'claude-goal']).optional(),
    goal: GoalSchema.nullish(),
    /**
     * Optional agent-reported model catalog (Codex app-server, Grok ACP, etc.).
     * Used by the web UI for model pickers and per-model context windows.
     */
    agentModelCatalog: z.array(ModelEffortCapabilitiesSchema.extend({
        id: z.string(),
        name: z.string().optional(),
        description: z.string().optional(),
        contextWindowTokens: z.number().optional()
    })).optional(),
    flavor: z.string().nullish(),
    worktree: WorktreeMetadataSchema.optional(),
    permissionMode: PermissionModeSchema.optional(),
    modelMode: ModelModeSchema.optional(),
    effortMode: EffortModeSchema.optional(),
    /**
     * What each agent that has driven this session left behind, keyed by flavor.
     *
     * A session can be handed between agents; each keeps its own transcript (see the per-flavor
     * `*SessionId` fields above) and its own mode preferences, which the top-level `permissionMode`
     * / `modelMode` / `effortMode` cannot express because they only describe the current driver.
     * `lastSeq` is the message sequence when that agent last handed over, so it can catch up on
     * just the turns it missed instead of re-reading the whole session.
     */
    agentDrivers: z.record(z.string(), AgentDriverStateSchema).optional(),
    /** Completed driver ranges, used to resolve the correct private transcript when forking. */
    agentDriverSegments: z.array(AgentDriverSegmentSchema).optional(),
    /** Subagents spawned in this session (including nested ones), keyed by tool call id. */
    subagents: z.record(z.string(), SubagentEntrySchema).optional(),
    /** Set on a subagent's child session: the session whose `subagents` entry describes it. */
    subagent: z.object({
        ownerSessionId: z.string(),
        toolUseId: z.string()
    }).optional()
})

export type Metadata = z.infer<typeof MetadataSchema>

export const AgentStateRequestSchema = z.object({
    tool: z.string(),
    arguments: z.unknown(),
    createdAt: z.number().nullish(),
    /** Set when a subagent made the call: the tool call that spawned the subagent. */
    subagentToolUseId: z.string().optional()
})

export type AgentStateRequest = z.infer<typeof AgentStateRequestSchema>

export const AgentStateCompletedRequestSchema = z.object({
    tool: z.string(),
    arguments: z.unknown(),
    createdAt: z.number().nullish(),
    subagentToolUseId: z.string().optional(),
    completedAt: z.number().nullish(),
    status: z.enum(['canceled', 'denied', 'approved']),
    reason: z.string().optional(),
    mode: z.string().optional(),
    decision: z.enum(['approved', 'approved_for_session', 'denied', 'abort']).optional(),
    allowTools: z.array(z.string()).optional(),
    // Flat format: Record<string, string[]> (AskUserQuestion)
    // Nested format: Record<string, { answers: string[] }> (request_user_input)
    answers: z.union([
        z.record(z.string(), z.array(z.string())),
        z.record(z.string(), z.object({ answers: z.array(z.string()) }))
    ]).optional()
})

export type AgentStateCompletedRequest = z.infer<typeof AgentStateCompletedRequestSchema>

export const AgentStateSchema = z.object({
    controlledByUser: z.boolean().nullish(),
    requests: z.record(z.string(), AgentStateRequestSchema).nullish(),
    completedRequests: z.record(z.string(), AgentStateCompletedRequestSchema).nullish()
})

export type AgentState = z.infer<typeof AgentStateSchema>

export const TodoItemSchema = z.object({
    content: z.string(),
    status: z.enum(['pending', 'in_progress', 'completed']),
    priority: z.enum(['high', 'medium', 'low']),
    id: z.string()
})

export type TodoItem = z.infer<typeof TodoItemSchema>

export const TodosSchema = z.array(TodoItemSchema)

export const TeamMemberSchema = z.object({
    name: z.string(),
    agentType: z.string().optional(),
    status: z.enum(['active', 'idle', 'shutdown']).optional()
})

export type TeamMember = z.infer<typeof TeamMemberSchema>

export const TeamTaskSchema = z.object({
    id: z.string(),
    title: z.string(),
    description: z.string().optional(),
    status: z.enum(['pending', 'in_progress', 'completed', 'blocked']).optional(),
    owner: z.string().optional()
})

export type TeamTask = z.infer<typeof TeamTaskSchema>

export const TeamMessageSchema = z.object({
    from: z.string(),
    to: z.string(),
    summary: z.string(),
    type: z.enum(['message', 'broadcast', 'shutdown_request', 'shutdown_response']),
    timestamp: z.number()
})

export type TeamMessage = z.infer<typeof TeamMessageSchema>

export const TeamStateSchema = z.object({
    teamName: z.string(),
    description: z.string().optional(),
    members: z.array(TeamMemberSchema).optional(),
    tasks: z.array(TeamTaskSchema).optional(),
    messages: z.array(TeamMessageSchema).optional(),
    updatedAt: z.number().optional()
})

export type TeamState = z.infer<typeof TeamStateSchema>

export const AttachmentMetadataSchema = z.object({
    id: z.string(),
    filename: z.string(),
    mimeType: z.string(),
    size: z.number(),
    path: z.string(),
    previewUrl: z.string().optional()
})

export type AttachmentMetadata = z.infer<typeof AttachmentMetadataSchema>

export const DecryptedMessageSchema = z.object({
    id: z.string(),
    seq: z.number().nullable(),
    localId: z.string().nullable(),
    content: z.unknown(),
    createdAt: z.number()
})

export type DecryptedMessage = z.infer<typeof DecryptedMessageSchema>

export const SessionSchema = z.object({
    id: z.string(),
    parentSessionId: z.string().nullable().optional(),
    namespace: z.string(),
    seq: z.number(),
    createdAt: z.number(),
    updatedAt: z.number(),
    active: z.boolean(),
    activeAt: z.number(),
    metadata: MetadataSchema.nullable(),
    metadataVersion: z.number(),
    agentState: AgentStateSchema.nullable(),
    agentStateVersion: z.number(),
    thinking: z.boolean(),
    thinkingAt: z.number(),
    todos: TodosSchema.optional(),
    teamState: TeamStateSchema.optional(),
    permissionMode: PermissionModeSchema.optional(),
    modelMode: ModelModeSchema.optional(),
    effortMode: EffortModeSchema.optional()
})

export type Session = z.infer<typeof SessionSchema>

const SessionEventBaseSchema = z.object({
    namespace: z.string().optional()
})

const SessionChangedSchema = SessionEventBaseSchema.extend({
    sessionId: z.string()
})

const MachineChangedSchema = SessionEventBaseSchema.extend({
    machineId: z.string()
})

export const SyncEventSchema = z.discriminatedUnion('type', [
    SessionChangedSchema.extend({
        type: z.literal('session-added'),
        data: z.unknown().optional()
    }),
    SessionChangedSchema.extend({
        type: z.literal('session-updated'),
        data: z.unknown().optional()
    }),
    // Only `metadata.subagents` changed: the changed entries instead of the whole session,
    // which with hundreds of subagents is hundreds of KB per progress step.
    SessionChangedSchema.extend({
        type: z.literal('subagent-updated'),
        data: z.object({
            metadataVersion: z.number(),
            updatedAt: z.number(),
            subagents: z.record(z.string(), SubagentEntrySchema),
            removed: z.array(z.string()).optional()
        })
    }),
    SessionEventBaseSchema.extend({
        type: z.literal('threads-updated')
    }),
    SessionEventBaseSchema.extend({
        type: z.literal('session-removed'),
        sessionId: z.string()
    }),
    SessionChangedSchema.extend({
        type: z.literal('message-received'),
        message: DecryptedMessageSchema
    }),
    SessionChangedSchema.extend({
        type: z.literal('messages-received'),
        messages: z.array(DecryptedMessageSchema)
    }),
    SessionChangedSchema.extend({
        type: z.literal('messages-trimmed')
    }),
    MachineChangedSchema.extend({
        type: z.literal('machine-updated'),
        data: z.unknown().optional()
    }),
    SessionEventBaseSchema.extend({
        type: z.literal('toast'),
        data: z.object({
            title: z.string(),
            body: z.string(),
            sessionId: z.string(),
            url: z.string()
        })
    }),
    // A script for the owner's open web clients to run and answer (`hapi inspect`, remote debugging).
    SessionEventBaseSchema.extend({
        type: z.literal('inspect-request'),
        data: z.object({
            requestId: z.string(),
            script: z.string()
        })
    }),
    SessionEventBaseSchema.extend({
        type: z.literal('heartbeat'),
        data: z.object({
            timestamp: z.number()
        }).optional()
    }),
    SessionEventBaseSchema.extend({
        type: z.literal('connection-changed'),
        data: z.object({
            status: z.string(),
            subscriptionId: z.string().optional()
        }).optional()
    })
])

export type SyncEvent = z.infer<typeof SyncEventSchema>

/** Fixed diagnostics only; never expose subprocess errors or credential content. */
export const CODEX_PROVIDER_SWITCH_ERRORS: Readonly<Record<string, string>> = {
    unsupported_session: 'This session does not support provider switching. Resume it with the updated HAPI CLI.',
    prepare_failed: 'Unable to prepare provider configuration. Check the selected profile or API-key credential.',
    restart_failed: 'Unable to restart the agent or resume this session with the selected provider. Previous configuration retained.'
}
