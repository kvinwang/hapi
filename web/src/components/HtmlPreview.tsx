import { useContext, useRef, useState, type ComponentPropsWithoutRef, type MouseEvent } from 'react'
import { CloseIcon, EyeIcon } from '@/components/icons'
import { Dialog, DialogClose, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { HapiBridgeContext, useHapiBridge } from '@/hooks/useHapiBridge'
import { useTranslation } from '@/lib/use-translation'

export function isHtmlPreviewable(path: string): boolean {
    return /\.(html?|svg)$/i.test(path)
}

/** Whether a link points at an HTML file uploaded to this hub. */
export function isUploadedHtml(href: string | undefined): boolean {
    if (!href || !URL.canParse(href, window.location.origin)) return false
    const { origin, pathname } = new URL(href, window.location.origin)
    return origin === window.location.origin && pathname.startsWith('/api/files/') && isHtmlPreviewable(pathname)
}

// Never add allow-same-origin: the markup is untrusted and would gain access to the app's origin and tokens.
export function HtmlPreview({ html }: { html: string }) {
    const { t } = useTranslation()
    const frameRef = useRef<HTMLIFrameElement>(null)
    const { script, accessButton } = useHapiBridge(html, frameRef)

    return (
        <div className="flex h-full min-h-0 flex-1 flex-col">
            <iframe
                ref={frameRef}
                title={t('htmlPreview.title')}
                srcDoc={`<!doctype html>${script}${html}`}
                sandbox="allow-scripts allow-forms allow-modals allow-popups"
                referrerPolicy="no-referrer"
                className="min-h-0 w-full flex-1 border-0 bg-white"
            />
            {accessButton ? <div className="flex justify-end p-1">{accessButton}</div> : null}
        </div>
    )
}

function HtmlPreviewDialog(props: { html: string | null; onClose: () => void }) {
    const { t } = useTranslation()

    return (
        <Dialog open={props.html !== null} onOpenChange={(open) => !open && props.onClose()}>
            <DialogContent
                aria-describedby={undefined}
                className="flex h-[calc(100dvh-24px)] max-w-none flex-col overflow-hidden p-0"
            >
                <div className="flex items-center justify-between px-3 py-2">
                    <DialogTitle className="text-sm">{t('htmlPreview.title')}</DialogTitle>
                    <DialogClose
                        aria-label={t('button.close')}
                        className="rounded p-1 text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                    >
                        <CloseIcon className="h-4 w-4" />
                    </DialogClose>
                </div>
                <HtmlPreview html={props.html ?? ''} />
            </DialogContent>
        </Dialog>
    )
}

export function HtmlPreviewButton(props: { html: string; label?: string }) {
    const { t } = useTranslation()
    // Snapshot on open, so a block that is still streaming does not reload the frame on every token.
    const [snapshot, setSnapshot] = useState<string | null>(null)

    return (
        <>
            <button
                type="button"
                onClick={() => setSnapshot(props.html)}
                className="flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-xs text-[var(--app-link)] transition-colors hover:bg-[var(--app-subtle-bg)]"
            >
                <EyeIcon className="h-3.5 w-3.5" open />
                {props.label ?? t('htmlPreview.open')}
            </button>
            <HtmlPreviewDialog html={snapshot} onClose={() => setSnapshot(null)} />
        </>
    )
}

/** Opens an uploaded HTML file in the preview, where it can be granted HAPI access; modified clicks open the raw link. */
export function UploadedHtmlLink(props: ComponentPropsWithoutRef<'a'> & { href: string }) {
    const api = useContext(HapiBridgeContext)?.api
    const [html, setHtml] = useState<string | null>(null)

    const open = async (event: MouseEvent) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey) return
        event.preventDefault()
        const { pathname, search } = new URL(props.href, window.location.origin)
        const response = await (api ? api.fetch(pathname + search) : fetch(pathname + search)).catch(() => null)
        if (response?.ok) setHtml(await response.text())
        else window.open(props.href, '_blank', 'noreferrer')
    }

    return (
        <>
            <a {...props} onClick={open} />
            <HtmlPreviewDialog html={html} onClose={() => setHtml(null)} />
        </>
    )
}
