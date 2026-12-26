import {
    AgentStateSchema,
    AttachmentMetadataSchema,
    ClaudeModelInfoSchema,
    CodexModelInfoSchema,
    MetadataSchema,
    ModelModeSchema,
    PermissionModeSchema,
    TodosSchema
} from '@hapi/protocol/schemas'
import type { ModelMode, PermissionMode } from '@hapi/protocol/types'
import { z } from 'zod'
import { UsageSchema } from '@/claude/types'

export type Usage = z.infer<typeof UsageSchema>

export type {
    AgentState,
    AttachmentMetadata,
    ClaudePermissionMode,
    CodexPermissionMode,
    Metadata,
    Session
} from '@hapi/protocol/types'
export type SessionPermissionMode = PermissionMode
export type SessionModelMode = ModelMode

export { AgentStateSchema, AttachmentMetadataSchema, MetadataSchema }

export const MachineMetadataSchema = z.object({
    host: z.string(),
    platform: z.string(),
    happyCliVersion: z.string(),
    displayName: z.string().optional(),
    homeDir: z.string(),
    happyHomeDir: z.string(),
    happyLibDir: z.string(),
    // Claude models detected from the local Claude Code CLI (initialize control request)
    claudeModels: z.array(ClaudeModelInfoSchema).optional(),
    claudeModelsDetectedAt: z.number().optional(),
    codexModels: z.array(CodexModelInfoSchema).optional(),
    codexModelsDetectedAt: z.number().optional()
})

export type MachineMetadata = z.infer<typeof MachineMetadataSchema>

export const RunnerStateSchema = z.object({
    status: z.union([z.enum(['running', 'shutting-down']), z.string()]),
    pid: z.number().optional(),
    httpPort: z.number().optional(),
    startedAt: z.number().optional(),
    shutdownRequestedAt: z.number().optional(),
    shutdownSource: z.union([z.enum(['mobile-app', 'cli', 'os-signal', 'unknown']), z.string()]).optional(),
    lastSpawnError: z.object({
        message: z.string(),
        pid: z.number().optional(),
        exitCode: z.number().nullable().optional(),
        signal: z.string().nullable().optional(),
        at: z.number()
    }).nullable().optional()
})

export type RunnerState = z.infer<typeof RunnerStateSchema>

export type Machine = {
    id: string
    seq: number
    createdAt: number
    updatedAt: number
    active: boolean
    activeAt: number
    metadata: MachineMetadata | null
    metadataVersion: number
    runnerState: RunnerState | null
    runnerStateVersion: number
    notes: string | null
    anonymous?: boolean
}

export const SessionHistoryRoleSchema = z.enum(['user', 'assistant', 'tool'])
export type SessionHistoryRole = z.infer<typeof SessionHistoryRoleSchema>

export const SessionHistoryMessageSchema = z.object({
    id: z.string(),
    seq: z.number().nullable(),
    createdAt: z.number(),
    localId: z.string().nullable().optional(),
    content: z.unknown(),
    role: SessionHistoryRoleSchema.nullable(),
    text: z.string().nullable(),
    snippet: z.string().nullable().optional()
})

export type SessionHistoryMessage = z.infer<typeof SessionHistoryMessageSchema>

export const SessionHistoryResponseSchema = z.object({
    messages: z.array(SessionHistoryMessageSchema),
    query: z.object({
        tail: z.number().nullable(),
        search: z.string().nullable(),
        role: SessionHistoryRoleSchema.nullable(),
        afterSeq: z.number().nullable(),
        beforeSeq: z.number().nullable(),
        limit: z.number(),
        snippet: z.boolean()
    })
})

export type SessionHistoryResponse = z.infer<typeof SessionHistoryResponseSchema>

export const CliMessagesResponseSchema = z.object({
    messages: z.array(z.object({
        id: z.string(),
        seq: z.number(),
        createdAt: z.number(),
        localId: z.string().nullable().optional(),
        content: z.unknown()
    }))
})

export type CliMessagesResponse = z.infer<typeof CliMessagesResponseSchema>

export const CreateSessionResponseSchema = z.object({
    session: z.object({
        id: z.string(),
        parentSessionId: z.string().nullable().optional(),
        namespace: z.string(),
        seq: z.number(),
        createdAt: z.number(),
        updatedAt: z.number(),
        active: z.boolean(),
        activeAt: z.number(),
        metadata: z.unknown().nullable(),
        metadataVersion: z.number(),
        agentState: z.unknown().nullable(),
        agentStateVersion: z.number(),
        thinking: z.boolean(),
        thinkingAt: z.number(),
        todos: TodosSchema.optional(),
        permissionMode: PermissionModeSchema.optional(),
        modelMode: ModelModeSchema.optional()
    })
})

export type CreateSessionResponse = z.infer<typeof CreateSessionResponseSchema>
export const GetSessionResponseSchema = CreateSessionResponseSchema
export type GetSessionResponse = CreateSessionResponse

export const ListSessionsResponseSchema = z.object({
    sessions: z.array(z.object({
        id: z.string(),
        active: z.boolean(),
        thinking: z.boolean(),
        updatedAt: z.number(),
        pendingRequestsCount: z.number(),
        lists: z.array(z.string()).optional(),
        metadata: z.object({
            name: z.string().optional(),
            path: z.string(),
            machineId: z.string().optional(),
            summary: z.object({ text: z.string() }).optional(),
            flavor: z.string().nullable().optional()
        }).nullable()
    }))
})

export type SessionListItem = z.infer<typeof ListSessionsResponseSchema>['sessions'][number]

export const ListMachinesResponseSchema = z.object({
    machines: z.array(z.object({
        id: z.string(),
        seq: z.number(),
        createdAt: z.number(),
        updatedAt: z.number(),
        active: z.boolean(),
        activeAt: z.number(),
        metadata: z.unknown().nullable(),
        metadataVersion: z.number(),
        runnerState: z.unknown().nullable(),
        runnerStateVersion: z.number(),
        notes: z.string().nullable().optional(),
        anonymous: z.boolean().optional()
    }))
})

export type ListMachinesResponse = z.infer<typeof ListMachinesResponseSchema>

export const CreateMachineResponseSchema = z.object({
    machine: z.object({
        id: z.string(),
        seq: z.number(),
        createdAt: z.number(),
        updatedAt: z.number(),
        active: z.boolean(),
        activeAt: z.number(),
        metadata: z.unknown().nullable(),
        metadataVersion: z.number(),
        runnerState: z.unknown().nullable(),
        runnerStateVersion: z.number(),
        notes: z.string().nullable().optional()
    })
})

export type CreateMachineResponse = z.infer<typeof CreateMachineResponseSchema>

export const MessageMetaSchema = z.object({
    senderSessionId: z.string().optional(),
    threadNotification: z.boolean().optional(),
    sentFrom: z.string().optional(),
    requestedModel: z.string().optional(),
    fallbackModel: z.string().nullable().optional(),
    customSystemPrompt: z.string().nullable().optional(),
    appendSystemPrompt: z.string().nullable().optional(),
    allowedTools: z.array(z.string()).nullable().optional(),
    disallowedTools: z.array(z.string()).nullable().optional()
})

export type MessageMeta = z.infer<typeof MessageMetaSchema>

export const UserMessageSchema = z.object({
    role: z.literal('user'),
    content: z.object({
        type: z.literal('text'),
        text: z.string(),
        attachments: z.array(AttachmentMetadataSchema).optional()
    }),
    localKey: z.string().optional(),
    meta: MessageMetaSchema.optional()
})

export type UserMessage = z.infer<typeof UserMessageSchema>

export const AgentMessageSchema = z.object({
    role: z.literal('agent'),
    content: z.object({
        type: z.literal('output'),
        data: z.unknown()
    }),
    meta: MessageMetaSchema.optional()
})

export type AgentMessage = z.infer<typeof AgentMessageSchema>

export const MessageContentSchema = z.union([UserMessageSchema, AgentMessageSchema])

export type MessageContent = z.infer<typeof MessageContentSchema>
