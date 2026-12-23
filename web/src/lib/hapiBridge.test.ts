import { describe, expect, it } from 'vitest'
import { resolveBridgePath } from './hapiBridge'

describe('resolveBridgePath', () => {
    it.each([
        '/api/sessions',
        '/api/sessions/abc/messages?limit=5&q=a%20b',
        '/api/threads/abc/send',
        '/api/machines/abc/spawn'
    ])('allows %s', (path) => {
        expect(resolveBridgePath(path)).toBe(path)
    })

    it('drops a foreign origin instead of sending credentials to it', () => {
        expect(resolveBridgePath('https://evil.example/api/sessions')).toBe('/api/sessions')
    })

    it.each([
        '/api/credentials',
        '/api/api-keys',
        '/api/auth',
        '/api/preferences',
        '/cli/sessions',
        '/api/sessions/../credentials',
        '/api/sessions/%2e%2e/credentials',
        '/api/sessions/shared',
        '/api/sessions/abc/share',
        '/api/sessions/abc/%73hare',
        '/api/sessions/abc/guest-grants',
        '/api/threads/abc/guests',
        '/api/machines/abc/read-credentials'
    ])('rejects %s', (path) => {
        expect(() => resolveBridgePath(path)).toThrow()
    })
})
