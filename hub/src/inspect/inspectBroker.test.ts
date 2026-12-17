import { describe, expect, it } from 'bun:test'
import { SSEManager } from '../sse/sseManager'
import type { SyncEvent } from '../sync/syncEngine'
import { VisibilityTracker } from '../visibility/visibilityTracker'
import { InspectBroker } from './inspectBroker'

describe('InspectBroker', () => {
    it('runs only in the targeted owner clients and attributes each answer', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const broker = new InspectBroker(() => manager)
        const reached: string[] = []
        const client = (id: string, options: { sessionId?: string; guest?: boolean; namespace?: string } = {}) => manager.subscribe({
            id,
            namespace: options.namespace ?? 'ns',
            sessionId: options.sessionId,
            guest: options.guest,
            send: (event: SyncEvent) => {
                if (event.type !== 'inspect-request') return
                reached.push(id)
                queueMicrotask(() => broker.answer('ns', event.data.requestId, { result: id }))
            },
            sendHeartbeat: () => {}
        })
        client('phone-1', { sessionId: 's1' })
        client('laptop', { sessionId: 's2' })
        client('guest', { sessionId: 's1', guest: true })
        client('other', { sessionId: 's1', namespace: 'other' })

        const started = Date.now()
        const bySession = await broker.request('ns', 'return 1', 10_000, { sessionId: 's1' })
        expect(bySession.answers).toEqual([{ clientId: 'phone-1', result: 'phone-1' }])
        const byId = await broker.request('ns', 'return 1', 10_000, { clientIds: ['lap'] })
        expect(byId.answers).toEqual([{ clientId: 'laptop', result: 'laptop' }])
        expect(reached).toEqual(['phone-1', 'laptop'])
        expect(Date.now() - started).toBeLessThan(1_000)
        manager.stop()
    })
})
