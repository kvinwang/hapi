import type { ApiClient } from '@/api/client'

export const BRIDGE_FETCH_MESSAGE = 'hapi-bridge-fetch'
export const BRIDGE_OPEN_MESSAGE = 'hapi-bridge-open'

const ALLOWED_ROOTS = new Set(['sessions', 'threads', 'machines', 'sync'])
// These hand out credentials or access that would outlive the grant.
const BLOCKED_SEGMENTS = new Set(['share', 'shared', 'guests', 'guest-grants', 'apply-credentials', 'read-credentials'])

export type BridgeGrant = { nonce: string; sessionId: string }

type BridgeRequest = { path: string; method?: string; body?: string }
type BridgeResponse = { status: number; contentType: string; body: string }

/** Resolves a page-supplied path to a same-origin API path, or throws if the bridge may not reach it. */
export function resolveBridgePath(path: string): string {
    const { pathname, search } = new URL(path, 'http://hapi.invalid')
    const [empty, api, root, ...rest] = pathname.split('/')
    // The hub decodes paths before routing, so an escape could smuggle a blocked segment past this check.
    if (pathname.includes('%') || empty !== '' || api !== 'api' || !ALLOWED_ROOTS.has(root) || rest.some((segment) => BLOCKED_SEGMENTS.has(segment))) {
        throw new Error(`HAPI access is not available for ${pathname}`)
    }
    return pathname + search
}

export async function runBridgeRequest(api: ApiClient, { path, method, body }: BridgeRequest): Promise<BridgeResponse> {
    const response = await api.fetch(resolveBridgePath(path), { method, body })
    return {
        status: response.status,
        contentType: response.headers.get('content-type') ?? '',
        body: await response.text()
    }
}

/**
 * Script defining `window.hapi` inside a sandboxed page. The nonce ties requests to this document: if the frame
 * navigates elsewhere, the new page shares the same window but cannot use the grant.
 */
export function bridgeScript(grant: BridgeGrant | null, deniedMessage: string): string {
    return `<script>(() => {
    const grant = ${JSON.stringify(grant)}
    const requireGrant = () => {
        if (!grant) throw new Error(${JSON.stringify(deniedMessage)})
    }
    window.hapi = {
        allowed: grant !== null,
        sessionId: grant?.sessionId ?? null,
        openSession: (sessionId, { newTab = false } = {}) => {
            requireGrant()
            parent.postMessage({ type: '${BRIDGE_OPEN_MESSAGE}', nonce: grant.nonce, sessionId: String(sessionId), newTab }, '*')
        },
        fetch: (path, { method, body } = {}) => new Promise((resolve, reject) => {
            requireGrant()
            const { port1, port2 } = new MessageChannel()
            port1.onmessage = ({ data }) => {
                port1.close()
                if (data.error !== undefined) reject(new Error(data.error))
                else resolve(new Response(data.body || null, { status: data.status, headers: { 'content-type': data.contentType } }))
            }
            parent.postMessage({
                type: '${BRIDGE_FETCH_MESSAGE}', nonce: grant.nonce, path: String(path), method,
                body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body)
            }, '*', [port2])
        })
    }
})()</script>`
}
