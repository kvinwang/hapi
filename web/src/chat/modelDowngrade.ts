import type { AgentTextBlock } from '@hapi/protocol/chat'
import { isObject } from '@hapi/protocol'

const tiers = ['haiku', 'sonnet', 'opus']

function claudeRank(model: string) {
    const match = /^claude-(opus|sonnet|haiku)-(\d+)(?:[-.](\d{1,2}))?(?:-\d{8})?(?:\[1m\])?$/i.exec(model)
    if (!match) return
    return [tiers.indexOf(match[1].toLowerCase()), Number(match[2]), Number(match[3] ?? 0)]
}

function isModelDowngrade(from: string | undefined, to: string): boolean {
    if (!from || from === to) return false
    const before = claudeRank(from)
    const after = claudeRank(to)
    if (!before || !after) return false
    const index = before.findIndex((value, i) => value !== after[i])
    return index !== -1 && before[index] > after[index]
}

function normalize(model: string) {
    return model.trim().toLowerCase().replace(/\[1m\]$/, '').replace(/-\d{8}$/, '')
}

export function getModelWarning(
    actual: string,
    meta: unknown,
    previous?: string,
    continuing?: AgentTextBlock['modelWarning']
) {
    const requested = isObject(meta) && typeof meta.requestedModel === 'string' ? meta.requestedModel : undefined
    const resolved = isObject(meta) && typeof meta.agentModel === 'string' ? meta.agentModel : undefined
    const explicit = requested && !['auto', 'default'].includes(requested) ? requested : undefined
    const expected = explicit ?? resolved
    if (expected) {
        const id = normalize(expected)
        const response = normalize(actual)
        const alias = /^(opus|sonnet|haiku|fable)$/.test(id)
        if (id !== response && !(alias && response.startsWith(`claude-${id}-`))) {
            return { kind: 'mismatch', from: expected } as const
        }
        if (explicit && !alias) return
    }
    if (continuing) return continuing
    if (previous && isModelDowngrade(previous, actual)) {
        return { kind: 'downgrade', from: previous } as const
    }
    return undefined
}
