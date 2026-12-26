import type { AgentState } from './types'

// Leave room for Socket.IO framing below the engine's 1,000,000-byte limit.
const MAX_STATE_BYTES = 900_000

export function compactAgentState(state: AgentState): AgentState {
    const { completedRequests } = state
    if (!completedRequests || Buffer.byteLength(JSON.stringify(state)) <= MAX_STATE_BYTES) {
        return state
    }

    const compact = { ...state, completedRequests: {} }
    let remaining = MAX_STATE_BYTES - Buffer.byteLength(JSON.stringify(compact))
    const newestFirst = Object.entries(completedRequests).sort(([, a], [, b]) =>
        (b.completedAt ?? b.createdAt ?? 0) - (a.completedAt ?? a.createdAt ?? 0)
    )
    const retained = newestFirst.filter(([id, request]) => {
        const bytes = Buffer.byteLength(JSON.stringify([id, request]))
        if (bytes > remaining) return false
        remaining -= bytes
        return true
    })

    return { ...state, completedRequests: Object.fromEntries(retained.reverse()) }
}
