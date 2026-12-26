import { describe, expect, it } from 'vitest'
import { reduceTimeline } from './reducerTimeline'
import type { TracedMessage } from './tracer'

function makeContext() {
    return {
        permissionsById: new Map(),
        groups: new Map(),
        consumedGroupIds: new Set<string>(),
        titleChangesByToolUseId: new Map(),
        emittedTitleChangeToolUseIds: new Set<string>()
    }
}

function makeUserMessage(text: string, overrides?: Partial<TracedMessage>): TracedMessage {
    return {
        id: 'msg-1',
        localId: null,
        createdAt: 1_700_000_000_000,
        role: 'user',
        content: { type: 'text', text },
        isSidechain: false,
        ...overrides
    } as TracedMessage
}

describe('reduceTimeline', () => {
    it('renders user text as user-text block', () => {
        const text = 'Hello, this is a normal message'
        const { blocks } = reduceTimeline([makeUserMessage(text)], makeContext())

        expect(blocks).toHaveLength(1)
        expect(blocks[0].kind).toBe('user-text')
    })

    it('does not filter XML-like user text (filtering is in normalize layer)', () => {
        const text = '<task-notification> <summary>Some task</summary> </task-notification>'
        const { blocks } = reduceTimeline([makeUserMessage(text)], makeContext())

        expect(blocks).toHaveLength(1)
        expect(blocks[0].kind).toBe('user-text')
    })
})

it('keeps mismatched replies highlighted until recovery even when session metadata catches up', () => {
    const reply = (model: string, agentModel: string): TracedMessage => ({
        id: model, localId: null, createdAt: 1, role: 'agent', isSidechain: false,
        model, meta: { agentModel },
        content: [{ type: 'text', text: 'Reply', uuid: model, parentUUID: null }]
    })
    const { blocks } = reduceTimeline([
        reply('model-b', 'model-a'),
        makeUserMessage('Continue'),
        reply('model-b', 'model-b'),
        reply('model-a', 'model-a')
    ], makeContext())
    const warning = { kind: 'mismatch', from: 'model-a' }
    expect(blocks.filter(b => b.kind === 'agent-text').map(b => b.modelWarning))
        .toEqual([warning, warning, undefined])
})
