import { expect, it } from 'vitest'
import { getModelWarning } from './modelDowngrade'

it('checks the request even when the resolved and actual models agree', () => {
    const meta = { requestedModel: 'gpt-5-mini', agentModel: 'gpt-5' }
    expect(getModelWarning('gpt-5', meta)).toEqual({ kind: 'mismatch', from: 'gpt-5-mini' })
})

it('distinguishes a historical downgrade from an explicitly selected model', () => {
    const previous = 'claude-opus-5-6'
    const actual = 'claude-opus-4-8'
    expect(getModelWarning(actual, { agentModel: actual }, previous)).toEqual({ kind: 'downgrade', from: previous })
    expect(getModelWarning(actual, { requestedModel: actual }, previous)).toBeUndefined()
    expect(getModelWarning(actual, { requestedModel: 'opus[1m]' })).toBeUndefined()
})
