import type { AgentState } from './types'

// Leave room for Socket.IO framing below the engine's 1,000,000-byte limit.
const MAX_STATE_BYTES = 900_000
const MAX_HISTORY_BYTES = 16 * 1024

export function compactAgentState(state: AgentState): AgentState {
    const { completedRequests } = state
    if (!completedRequests) return state

    const baseBytes = Buffer.byteLength(JSON.stringify({ ...state, completedRequests: {} })) - 2
    const budget = Math.min(MAX_HISTORY_BYTES, MAX_STATE_BYTES - baseBytes)
    if (Buffer.byteLength(JSON.stringify(completedRequests)) <= budget) {
        return state
    }

    let remaining = budget - 2 // Outer braces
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
