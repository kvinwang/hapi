import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { AnonymousMachineStore, StoredAnonymousMachine } from '../store/anonymousMachineStore'
import { clampAliveTime } from '../sync/aliveTime'
import { constantTimeEquals } from '../utils/crypto'

export const DEFAULT_ANONYMOUS_MACHINE_QUOTA = 5
export const MAX_ANONYMOUS_POOL_WS = 2
export const MIN_ANONYMOUS_SECRET_LENGTH = 32
export const MAX_ANONYMOUS_SECRET_LENGTH = 256

export const ANONYMOUS_MACHINE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function parseAnonymousSecret(raw: unknown): string | null {
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    if (trimmed.length < MIN_ANONYMOUS_SECRET_LENGTH || trimmed.length > MAX_ANONYMOUS_SECRET_LENGTH) {
        return null
    }
    if (trimmed !== raw) return null
    return trimmed
}

const anonymousMetadataInputSchema = z.object({
    host: z.string().trim().min(1).max(128).optional(),
    platform: z.string().trim().min(1).max(64).optional(),
    happyCliVersion: z.string().trim().min(1).max(64).optional(),
    displayName: z.string().trim().min(1).max(128).optional()
})

export type AnonymousMachineMetadata = {
    host: string
    platform: string
    happyCliVersion: string
    displayName?: string
    homeDir: string
    happyHomeDir: string
    happyLibDir: string
}

export type AnonymousMachineEntry = {
    machineId: string
    socketId: string
    tunnelToken: string
    createdAt: number
    activeAt: number
    metadata: AnonymousMachineMetadata
    username?: string
}

export type AnonymousRegisterResult =
    | { ok: true; entry: AnonymousMachineEntry }
    | { ok: false; reason: 'disabled' | 'quota-exceeded' | 'id-in-use' }

export type AnonymousCliMachine = {
    id: string
    seq: number
    createdAt: number
    updatedAt: number
    active: boolean
    activeAt: number
    metadata: AnonymousMachineMetadata | null
    metadataVersion: number
    runnerState: { status: 'running'; startedAt: number } | null
    runnerStateVersion: number
    notes: null
    anonymous: true
}

export type AnonymousManagedMachine = {
    id: string
    namespace: string
    active: boolean
    activeAt: number
    createdAt: number
    updatedAt: number
    metadata: AnonymousMachineMetadata | null
    apiKeyId: null
    apiKeyName: null
    notes: null
    anonymous: true
}

export function sanitizeAnonymousMetadata(raw: unknown): AnonymousMachineMetadata {
    const parsed = anonymousMetadataInputSchema.safeParse(raw)
    const data = parsed.success ? parsed.data : {}
    return {
        host: data.host ?? 'anonymous',
        platform: data.platform ?? 'unknown',
        happyCliVersion: data.happyCliVersion ?? 'happier',
        ...(data.displayName ? { displayName: data.displayName } : {}),
        homeDir: '',
        happyHomeDir: '',
        happyLibDir: ''
    }
}

export function hasRegisteredMachineNameConflict(
    registeredMachines: ReadonlyArray<{ metadata: unknown }>,
    metadata: AnonymousMachineMetadata
): string | null {
    const candidate = metadata.displayName ?? metadata.host
    for (const machine of registeredMachines) {
        if (!machine.metadata || typeof machine.metadata !== 'object') continue
        const meta = machine.metadata as { host?: unknown; displayName?: unknown }
        if (typeof meta.displayName === 'string' && meta.displayName.trim() === candidate) {
            return candidate
        }
        if (typeof meta.host === 'string' && meta.host.trim() === candidate) {
            return candidate
        }
    }
    return null
}

export class AnonymousMachineRegistry {
    private readonly machines = new Map<string, AnonymousMachineEntry>()
    private readonly machineIdBySocket = new Map<string, string>()
    private readonly store?: AnonymousMachineStore
    readonly quota: number

    constructor(quota: number = DEFAULT_ANONYMOUS_MACHINE_QUOTA, store?: AnonymousMachineStore) {
        this.quota = Number.isInteger(quota) && quota >= 0 ? quota : DEFAULT_ANONYMOUS_MACHINE_QUOTA
        this.store = store
    }

    count(): number {
        return this.machines.size
    }

    get(machineId: string): AnonymousMachineEntry | null {
        return this.machines.get(machineId) ?? null
    }

    getBySocketId(socketId: string): AnonymousMachineEntry | null {
        const machineId = this.machineIdBySocket.get(socketId)
        return machineId ? this.machines.get(machineId) ?? null : null
    }

    list(): AnonymousMachineEntry[] {
        return Array.from(this.machines.values())
    }

    activeMachineIds(): Set<string> {
        return new Set(this.machines.keys())
    }

    register(params: {
        machineId: string
        socketId: string
        metadata: AnonymousMachineMetadata
        username?: string
        replaceExisting?: boolean
    }): AnonymousRegisterResult & { replacedSocketId?: string } {
        if (this.quota <= 0) {
            return { ok: false, reason: 'disabled' }
        }
        const existing = this.machines.get(params.machineId)
        if (existing && !params.replaceExisting) {
            return { ok: false, reason: 'id-in-use' }
        }
        if (!existing && this.machines.size >= this.quota) {
            return { ok: false, reason: 'quota-exceeded' }
        }

        let replacedSocketId: string | undefined
        if (existing) {
            replacedSocketId = existing.socketId
            this.machineIdBySocket.delete(existing.socketId)
        }

        const now = Date.now()
        const entry: AnonymousMachineEntry = {
            machineId: params.machineId,
            socketId: params.socketId,
            tunnelToken: randomBytes(32).toString('base64url'),
            createdAt: now,
            activeAt: now,
            metadata: params.metadata,
            username: params.username
        }

        this.machines.set(params.machineId, entry)
        this.machineIdBySocket.set(params.socketId, params.machineId)
        return { ok: true, entry, replacedSocketId }
    }

    unregisterBySocketId(socketId: string): AnonymousMachineEntry | null {
        const machineId = this.machineIdBySocket.get(socketId)
        if (!machineId) {
            return null
        }
        this.machineIdBySocket.delete(socketId)
        const entry = this.machines.get(machineId) ?? null
        if (entry && entry.socketId === socketId) {
            this.machines.delete(machineId)
            return entry
        }
        return null
    }

    touch(machineId: string, time?: number): void {
        const entry = this.machines.get(machineId)
        if (!entry) return
        const clamped = typeof time === 'number' ? clampAliveTime(time) : Date.now()
        if (clamped) {
            entry.activeAt = Math.max(entry.activeAt, clamped)
            this.store?.touch(machineId, entry.activeAt)
        }
    }

    verifyTunnelToken(machineId: string, token: string): AnonymousMachineEntry | null {
        if (!token) return null
        const entry = this.machines.get(machineId)
        if (!entry) return null
        return constantTimeEquals(entry.tunnelToken, token) ? entry : null
    }

    private storedMetadata(stored: StoredAnonymousMachine): AnonymousMachineMetadata | null {
        if (!stored.metadata || typeof stored.metadata !== 'object') return null
        return sanitizeAnonymousMetadata(stored.metadata)
    }

    toCliMachine(entry: AnonymousMachineEntry): AnonymousCliMachine {
        return {
            id: entry.machineId,
            seq: 0,
            createdAt: entry.createdAt,
            updatedAt: entry.activeAt,
            active: true,
            activeAt: entry.activeAt,
            metadata: entry.metadata,
            metadataVersion: 1,
            runnerState: {
                status: 'running',
                startedAt: entry.createdAt
            },
            runnerStateVersion: 1,
            notes: null,
            anonymous: true
        }
    }

    private storedToCliMachine(stored: StoredAnonymousMachine): AnonymousCliMachine {
        return {
            id: stored.id,
            seq: 0,
            createdAt: stored.createdAt,
            updatedAt: stored.lastSeenAt,
            active: false,
            activeAt: stored.lastSeenAt,
            metadata: this.storedMetadata(stored),
            metadataVersion: 1,
            runnerState: null,
            runnerStateVersion: 1,
            notes: null,
            anonymous: true
        }
    }

    listAsCliMachines(): AnonymousCliMachine[] {
        const online = this.list().map((entry) => this.toCliMachine(entry))
        if (!this.store) return online
        const onlineIds = new Set(online.map((m) => m.id))
        const offline = this.store.list()
            .filter((stored) => !onlineIds.has(stored.id))
            .map((stored) => this.storedToCliMachine(stored))
        return [...online, ...offline]
    }

    listAsManagedMachines(): AnonymousManagedMachine[] {
        const online: AnonymousManagedMachine[] = this.list().map((entry) => ({
            id: entry.machineId,
            namespace: 'anonymous',
            active: true,
            activeAt: entry.activeAt,
            createdAt: entry.createdAt,
            updatedAt: entry.activeAt,
            metadata: entry.metadata,
            apiKeyId: null,
            apiKeyName: null,
            notes: null,
            anonymous: true
        }))
        if (!this.store) return online
        const onlineIds = new Set(online.map((m) => m.id))
        const offline: AnonymousManagedMachine[] = this.store.list()
            .filter((stored) => !onlineIds.has(stored.id))
            .map((stored) => ({
                id: stored.id,
                namespace: 'anonymous',
                active: false,
                activeAt: stored.lastSeenAt,
                createdAt: stored.createdAt,
                updatedAt: stored.lastSeenAt,
                metadata: this.storedMetadata(stored),
                apiKeyId: null,
                apiKeyName: null,
                notes: null,
                anonymous: true
            }))
        return [...online, ...offline]
    }

    getAsCliMachine(machineId: string): AnonymousCliMachine | null {
        const entry = this.get(machineId)
        if (entry) return this.toCliMachine(entry)
        const stored = this.store?.get(machineId)
        return stored ? this.storedToCliMachine(stored) : null
    }

    deleteOffline(machineId: string): { ok: true } | { ok: false; reason: 'active' | 'not-found' } {
        if (this.machines.has(machineId)) {
            return { ok: false, reason: 'active' }
        }
        if (this.store?.delete(machineId)) {
            return { ok: true }
        }
        return { ok: false, reason: 'not-found' }
    }
}
