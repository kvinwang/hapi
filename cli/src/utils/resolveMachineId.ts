import { ApiClient } from '@/api/api'
import type { Machine } from '@/api/types'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function printMachines(machines: Machine[]): void {
    for (const m of machines) {
        const host = m.metadata?.host ?? 'unknown'
        const name = m.metadata?.displayName
        const status = m.active ? 'online' : 'offline'
        console.error(`  ${m.id}  ${name ? `${name} (${host})` : host}  ${status}`)
    }
}

export function matchMachines(machines: Machine[], name: string): Machine[] {
    const matches = machines.filter(m =>
        m.metadata?.host === name || m.metadata?.displayName === name
    )
    // Anonymous machines pick their own names, so they must never shadow an authenticated one, even if it is offline
    const authenticated = matches.filter(m => !m.anonymous)
    const candidates = authenticated.length > 0 ? authenticated : matches
    const online = candidates.filter(m => m.active)
    return online.length > 0 ? online : candidates
}

/** Resolve a machine ID, hostname or displayName to a machine ID; exits if there is no unique match. */
export async function resolveMachineId(input: string): Promise<string> {
    if (UUID_RE.test(input)) {
        return input
    }

    const api = await ApiClient.create()
    const machines = await api.listMachines()
    const matches = matchMachines(machines, input)

    if (matches.length === 0) {
        console.error(`No machine found matching "${input}"`)
        console.error('Available machines:')
        printMachines(machines)
        process.exit(1)
    }

    if (matches.length > 1) {
        console.error(`Multiple machines match "${input}":`)
        printMachines(matches)
        console.error('Please use the machine ID directly.')
        process.exit(1)
    }

    return matches[0].id
}
