import { afterEach, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AuthService } from '../../auth/authService'
import type { Store } from '../../store'
import { createFileRoutes } from './files'

const dir = mkdtempSync(join(tmpdir(), 'hapi-files-'))
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('sandboxes uploaded files, except PDFs', async () => {
    const sessionId = randomUUID()
    const store = { sessions: { getSession: () => ({ shareToken: 'shared' }) } } as unknown as Store
    const app = createFileRoutes(dir, store, {} as AuthService)
    mkdirSync(join(dir, sessionId))

    const policy = async (ext: string) => {
        const fileId = `${randomUUID()}.${ext}`
        writeFileSync(join(dir, sessionId, fileId), 'x')
        const response = await app.request(`/files/${sessionId}/${fileId}`)
        expect(response.headers.get('x-content-type-options')).toBe('nosniff')
        return response.headers.get('content-security-policy')
    }

    for (const ext of ['html', 'svg', 'xml']) {
        const csp = await policy(ext)
        expect(csp).toStartWith('sandbox')
        expect(csp).not.toContain('allow-same-origin')
    }
    expect(await policy('pdf')).toBeNull()
})
