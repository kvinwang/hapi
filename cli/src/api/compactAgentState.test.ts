import { expect, it } from 'vitest'
import { compactAgentState } from './compactAgentState'

it('keeps pending and recent approvals within the UTF-8 state budget', () => {
    const request = { tool: 'shell', arguments: '界'.repeat(160_000), status: 'approved' as const }
    const requests = { pending: { tool: 'shell', arguments: 'pending' } }
    const recent = { ...request, completedAt: 2 }
    const state = compactAgentState({
        requests,
        completedRequests: { recent, old: { ...request, completedAt: 1 } }
    })
    expect(state.requests).toBe(requests)
    expect(state.completedRequests).toEqual({ recent })
    expect(compactAgentState(state)).toBe(state)
})
