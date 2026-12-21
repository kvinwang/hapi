import type { Database } from 'bun:sqlite'
import { hashApiKey } from '../utils/apiKey'
import { constantTimeEquals } from '../utils/crypto'
import { safeJsonParse } from './json'

const MAX_STORED_ANONYMOUS_MACHINES = 1000

export type StoredAnonymousMachine = {
    id: string
    secretHash: string
    metadata: unknown | null
    createdAt: number
    lastSeenAt: number
}

type DbAnonymousMachineRow = {
    id: string
    secret_hash: string
    metadata: string | null
    created_at: number
    last_seen_at: number
}

function toStored(row: DbAnonymousMachineRow): StoredAnonymousMachine {
    return {
        id: row.id,
        secretHash: row.secret_hash,
        metadata: safeJsonParse(row.metadata),
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at
    }
}

export function createAnonymousMachinesTable(db: Database): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS anonymous_machines (
            id TEXT PRIMARY KEY,
            secret_hash TEXT NOT NULL,
            metadata TEXT,
            created_at INTEGER NOT NULL,
            last_seen_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_anonymous_machines_last_seen
            ON anonymous_machines(last_seen_at);
    `)
}

export function addAnonymousMachineMetadata(db: Database): void {
    const columns = db.query<{ name: string }, []>("PRAGMA table_info('anonymous_machines')").all()
    if (!columns.some((col) => col.name === 'metadata')) {
        db.exec('ALTER TABLE anonymous_machines ADD COLUMN metadata TEXT')
    }
}

export class AnonymousMachineStore {
    private readonly db: Database

    constructor(db: Database) {
        this.db = db
    }

    get(id: string): StoredAnonymousMachine | null {
        const row = this.db.prepare(
            'SELECT id, secret_hash, metadata, created_at, last_seen_at FROM anonymous_machines WHERE id = ?'
        ).get(id) as DbAnonymousMachineRow | undefined
        return row ? toStored(row) : null
    }

    list(): StoredAnonymousMachine[] {
        const rows = this.db.prepare(
            'SELECT id, secret_hash, metadata, created_at, last_seen_at FROM anonymous_machines ORDER BY last_seen_at DESC'
        ).all() as DbAnonymousMachineRow[]
        return rows.map(toStored)
    }

    delete(id: string): boolean {
        const result = this.db.prepare('DELETE FROM anonymous_machines WHERE id = ?').run(id)
        return result.changes > 0
    }

    /**
     * Check whether a secret is acceptable for `id` without writing to the database.
     * - Unknown `id`: allowed (first-time registration will bind it).
     * - Known `id`: requires constant-time match against stored secret hash.
     */
    canAuthenticate(id: string, secret: string): { ok: true; existing: boolean } | { ok: false } {
        const existing = this.get(id)
        if (!existing) {
            return { ok: true, existing: false }
        }
        const candidateHash = hashApiKey(secret)
        if (!constantTimeEquals(existing.secretHash, candidateHash)) {
            return { ok: false }
        }
        return { ok: true, existing: true }
    }

    /**
     * Atomically verify an existing anonymous machine secret or claim an unclaimed machine ID.
     */
    registerOrVerify(
        id: string,
        secret: string,
        metadata: unknown = null,
        activeIds: ReadonlySet<string> = new Set()
    ): boolean {
        const candidateHash = hashApiKey(secret)
        const metadataJson = metadata == null ? null : JSON.stringify(metadata)
        const now = Date.now()
        const existing = this.get(id)
        if (existing) {
            if (!constantTimeEquals(existing.secretHash, candidateHash)) {
                return false
            }
            this.db.prepare(
                'UPDATE anonymous_machines SET last_seen_at = ?, metadata = COALESCE(?, metadata) WHERE id = ?'
            ).run(now, metadataJson, id)
            return true
        }

        const inserted = this.db.prepare(
            'INSERT OR IGNORE INTO anonymous_machines (id, secret_hash, metadata, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)'
        ).run(id, candidateHash, metadataJson, now, now)

        if (inserted.changes === 0) {
            // Concurrent insert raced — verify against the winning row
            const winner = this.get(id)
            if (!winner || !constantTimeEquals(winner.secretHash, candidateHash)) {
                return false
            }
            this.db.prepare(
                'UPDATE anonymous_machines SET last_seen_at = ?, metadata = COALESCE(?, metadata) WHERE id = ?'
            ).run(now, metadataJson, id)
            return true
        }

        this.pruneExcess(activeIds)
        return true
    }

    touch(id: string, time: number = Date.now()): void {
        this.db.prepare('UPDATE anonymous_machines SET last_seen_at = MAX(last_seen_at, ?) WHERE id = ?').run(time, id)
    }

    private pruneExcess(activeIds: ReadonlySet<string>): void {
        const countRow = this.db.prepare('SELECT COUNT(*) as cnt FROM anonymous_machines').get() as { cnt: number } | undefined
        const excess = (countRow?.cnt ?? 0) - MAX_STORED_ANONYMOUS_MACHINES
        if (excess <= 0) return

        const oldest = this.db.prepare(
            'SELECT id FROM anonymous_machines ORDER BY last_seen_at ASC LIMIT ?'
        ).all(excess + activeIds.size) as Array<{ id: string }>

        let deleted = 0
        const delStmt = this.db.prepare('DELETE FROM anonymous_machines WHERE id = ?')
        for (const row of oldest) {
            if (deleted >= excess) break
            if (activeIds.has(row.id)) continue
            delStmt.run(row.id)
            deleted++
        }
    }
}
