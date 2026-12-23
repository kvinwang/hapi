import { createContext, useContext, useEffect, useState, type ReactNode, type RefObject } from 'react'
import { useNavigate } from '@tanstack/react-router'
import type { ApiClient } from '@/api/client'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { BRIDGE_FETCH_MESSAGE, BRIDGE_OPEN_MESSAGE, bridgeScript, runBridgeRequest } from '@/lib/hapiBridge'
import { useTranslation } from '@/lib/use-translation'

/** Set where sandboxed pages may be granted HAPI access; absent on public shared pages. */
export const HapiBridgeContext = createContext<{ api: ApiClient; sessionId: string } | null>(null)

/** Lets the user grant the sandboxed page in `frameRef` temporary API access. The grant dies with this component or with `html`. */
export function useHapiBridge(html: string | null, frameRef: RefObject<HTMLIFrameElement | null>): {
    script: string
    accessButton: ReactNode
} {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const target = useContext(HapiBridgeContext)
    const [grant, setGrant] = useState<{ html: string; nonce: string } | null>(null)
    const [confirming, setConfirming] = useState(false)
    const nonce = target && grant?.html === html ? grant?.nonce : undefined

    useEffect(() => {
        if (!target || !nonce) return
        const onMessage = (event: MessageEvent) => {
            if (!frameRef.current || event.source !== frameRef.current.contentWindow) return
            if (event.data?.nonce !== nonce) return
            if (event.data.type === BRIDGE_OPEN_MESSAGE) {
                const { sessionId, newTab } = event.data
                if (newTab) window.open(`/sessions/${encodeURIComponent(sessionId)}`, '_blank', 'noopener')
                else void navigate({ to: '/sessions/$sessionId', params: { sessionId } })
                return
            }
            if (event.data.type !== BRIDGE_FETCH_MESSAGE) return
            const [port] = event.ports
            runBridgeRequest(target.api, event.data).then(
                (response) => port.postMessage(response),
                (error: unknown) => port.postMessage({ error: error instanceof Error ? error.message : String(error) })
            )
        }
        window.addEventListener('message', onMessage)
        return () => window.removeEventListener('message', onMessage)
    }, [target, nonce, frameRef, navigate])

    return {
        script: bridgeScript(target && nonce ? { nonce, sessionId: target.sessionId } : null, t('htmlPreview.accessOff')),
        accessButton: target && html !== null ? (
            <>
                <button
                    type="button"
                    aria-pressed={Boolean(nonce)}
                    onClick={() => nonce ? setGrant(null) : setConfirming(true)}
                    className={`rounded px-1.5 py-1 text-xs transition-colors hover:bg-[var(--app-subtle-bg)] ${nonce ? 'font-medium text-amber-600' : 'text-[var(--app-hint)]'}`}
                >
                    {t(nonce ? 'htmlPreview.revoke' : 'htmlPreview.allow')}
                </button>
                <ConfirmDialog
                    isOpen={confirming}
                    onClose={() => setConfirming(false)}
                    title={t('htmlPreview.allow')}
                    description={t('htmlPreview.allowDescription')}
                    confirmLabel={t('htmlPreview.allowConfirm')}
                    confirmingLabel={t('htmlPreview.allowConfirm')}
                    onConfirm={async () => setGrant({ html, nonce: crypto.randomUUID() })}
                    isPending={false}
                />
            </>
        ) : null
    }
}
