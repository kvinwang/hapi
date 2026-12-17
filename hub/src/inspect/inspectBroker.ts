import { randomUUID } from 'node:crypto'
import type { OwnerClient, SSEManager } from '../sse/sseManager'

export type InspectAnswer = { client?: unknown; result?: unknown; error?: string }
export type InspectTarget = { clientIds?: string[]; sessionId?: string }

type Group = { answers: Array<InspectAnswer & { clientId: string }>; remaining: number; finish: () => void }

/** Runs a script in the namespace owner's open web clients (remote debugging) and gathers their answers. */
export class InspectBroker {
    /** One request id per targeted client, so each answer is attributed to its connection. */
    private readonly pending = new Map<string, { namespace: string; clientId: string; group: Group }>()

    constructor(private readonly getSseManager: () => SSEManager | null) {}

    clients(namespace: string): OwnerClient[] {
        return this.getSseManager()?.listOwnerClients(namespace) ?? []
    }

    async request(namespace: string, script: string, timeoutMs: number, target: InspectTarget = {}): Promise<{ clients: OwnerClient[]; answers: Group['answers'] }> {
        const sse = this.getSseManager()
        const clients = this.clients(namespace).filter((client) =>
            (!target.clientIds || target.clientIds.some((id) => client.id.startsWith(id)))
            && (!target.sessionId || client.sessionId === target.sessionId))
        if (!sse || clients.length === 0) return { clients, answers: [] }

        const group: Group = { answers: [], remaining: clients.length, finish: () => {} }
        const done = new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, timeoutMs)
            group.finish = () => { clearTimeout(timer); resolve() }
        })
        const requestIds = clients.map((client) => {
            const requestId = randomUUID()
            this.pending.set(requestId, { namespace, clientId: client.id, group })
            if (!sse.sendTo(client.id, { type: 'inspect-request', namespace, data: { requestId, script } })) this.settle(group)
            return requestId
        })
        await done
        for (const requestId of requestIds) this.pending.delete(requestId)
        return { clients, answers: group.answers }
    }

    answer(namespace: string, requestId: string, answer: InspectAnswer): boolean {
        const pending = this.pending.get(requestId)
        if (!pending || pending.namespace !== namespace) return false
        this.pending.delete(requestId)
        pending.group.answers.push({ clientId: pending.clientId, ...answer })
        this.settle(pending.group)
        return true
    }

    private settle(group: Group): void {
        group.remaining -= 1
        if (group.remaining <= 0) group.finish()
    }
}
