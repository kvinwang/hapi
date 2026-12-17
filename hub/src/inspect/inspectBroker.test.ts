import { describe, expect, it } from 'vitest'
import type { SSEManager } from '../sse/sseManager'
import type { SyncEvent } from '../sync/syncEngine'
import { InspectBroker } from './inspectBroker'

describe('InspectBroker', () => {
    it('returns as soon as every owner client has answered', async () => {
        let broker: InspectBroker
        const sse = {
            sendToOwners: (namespace: string, event: SyncEvent) => {
                if (event.type !== 'inspect-request') throw new Error('unexpected event')
                queueMicrotask(() => {
                    broker.answer('other', event.data.requestId, { result: 'leak' })
                    broker.answer(namespace, event.data.requestId, { result: 1 })
                    broker.answer(namespace, event.data.requestId, { result: 2 })
                })
                return 2
            }
        } as unknown as SSEManager
        broker = new InspectBroker(() => sse)

        const started = Date.now()
        const reply = await broker.request('ns', 'return 1', 10_000)
        expect(reply).toEqual({ clients: 2, answers: [{ result: 1 }, { result: 2 }] })
        expect(Date.now() - started).toBeLessThan(1_000)
    })
})
