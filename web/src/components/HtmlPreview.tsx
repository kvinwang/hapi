import { useState } from 'react'
import { CloseIcon, EyeIcon } from '@/components/icons'
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'

/** Accepts either a code fence language or a file path. */
export function isHtmlPreviewable(languageOrPath: string): boolean {
    return /(^|\.)(html?|svg)$/i.test(languageOrPath)
}

// Never add allow-same-origin: the markup is untrusted and would gain access to the app's origin and tokens.
export function HtmlPreview(props: { html: string; className?: string }) {
    const { t } = useTranslation()

    return (
        <iframe
            title={t('htmlPreview.title')}
            srcDoc={props.html}
            sandbox="allow-scripts allow-forms allow-modals allow-popups"
            referrerPolicy="no-referrer"
            className={cn('h-full w-full border-0 bg-white', props.className)}
        />
    )
}

export function HtmlPreviewButton(props: { html: string }) {
    const { t } = useTranslation()
    // Snapshot on open, so a block that is still streaming does not reload the frame on every token.
    const [snapshot, setSnapshot] = useState<string | null>(null)

    return (
        <Dialog open={snapshot !== null} onOpenChange={(open) => setSnapshot(open ? props.html : null)}>
            <DialogTrigger asChild>
                <button
                    type="button"
                    className="flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-xs text-[var(--app-link)] transition-colors hover:bg-[var(--app-subtle-bg)]"
                >
                    <EyeIcon className="h-3.5 w-3.5" open />
                    {t('htmlPreview.open')}
                </button>
            </DialogTrigger>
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
                <HtmlPreview html={snapshot ?? ''} className="min-h-0 flex-1" />
            </DialogContent>
        </Dialog>
    )
}
