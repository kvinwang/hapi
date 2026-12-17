import { randomUUID } from 'node:crypto'
import type { SSEManager } from '../sse/sseManager'

export type InspectAnswer = { client?: unknown; result?: unknown; error?: string }

type Pending = { namespace: string; expected: number; answers: InspectAnswer[]; finish: () => void }

/** Runs a script in the namespace owner's open web clients (remote debugging) and gathers their answers. */
export class InspectBroker {
    private readonly pending = new Map<string, Pending>()

    constructor(private readonly getSseManager: () => SSEManager | null) {}

    async request(namespace: string, script: string, timeoutMs: number): Promise<{ clients: number; answers: InspectAnswer[] }> {
        const sse = this.getSseManager()
        if (!sse) return { clients: 0, answers: [] }
        const requestId = randomUUID()
        const pending: Pending = { namespace, expected: Infinity, answers: [], finish: () => {} }
        const done = new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, timeoutMs)
            pending.finish = () => { clearTimeout(timer); resolve() }
        })
        this.pending.set(requestId, pending)
        pending.expected = sse.sendToOwners(namespace, { type: 'inspect-request', namespace, data: { requestId, script } })
        if (pending.answers.length >= pending.expected) pending.finish()
        await done
        this.pending.delete(requestId)
        return { clients: pending.expected, answers: pending.answers }
    }

    answer(namespace: string, requestId: string, answer: InspectAnswer): boolean {
        const pending = this.pending.get(requestId)
        if (!pending || pending.namespace !== namespace) return false
        pending.answers.push(answer)
        if (pending.answers.length >= pending.expected) pending.finish()
        return true
    }
}
