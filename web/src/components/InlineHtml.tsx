import { useEffect, useRef, useState } from 'react'
import type { SyntaxHighlighterProps } from '@assistant-ui/react-markdown'
import { CodeBlock } from '@/components/CodeBlock'
import { HtmlPreviewButton } from '@/components/HtmlPreview'
import { useHapiBridge } from '@/hooks/useHapiBridge'
import { useNearViewport } from '@/hooks/useNearViewport'
import { useTheme } from '@/hooks/useTheme'
import { useTranslation } from '@/lib/use-translation'

const HEIGHT_MESSAGE = 'hapi-inline-html-height'
const STREAM_SETTLE_MS = 500

// Runs without a click, so unlike HtmlPreview it may not load external resources.
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:"

function buildDocument(html: string, colorScheme: string, script: string): string {
    // The page must size to its content: a viewport-relative root would never report its natural height.
    return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>:root{color-scheme:${colorScheme}}html,body{height:auto!important;min-height:0!important}</style>
<script>new ResizeObserver(([entry]) => parent.postMessage({ type: '${HEIGHT_MESSAGE}', height: entry.target.offsetHeight }, '*')).observe(document.documentElement)</script>
${script}
${html}`
}

/** Renders an html/svg fence as a live page in the message flow, with its source one click away. */
export function InlineHtml({ code }: SyntaxHighlighterProps) {
    const { t } = useTranslation()
    const { colorScheme } = useTheme()
    const [ref, nearViewport] = useNearViewport<HTMLDivElement>()
    const frameRef = useRef<HTMLIFrameElement>(null)
    const [html, setHtml] = useState<string | null>(null)
    const [height, setHeight] = useState(320)
    const [showCode, setShowCode] = useState(false)
    const { script, accessButton } = useHapiBridge(html, frameRef)

    // Wait for a streaming block to settle instead of reloading the frame on every token.
    useEffect(() => {
        const timer = setTimeout(() => setHtml(code), STREAM_SETTLE_MS)
        return () => clearTimeout(timer)
    }, [code])

    useEffect(() => {
        const onMessage = (event: MessageEvent) => {
            if (!frameRef.current || event.source !== frameRef.current.contentWindow) return
            if (event.data?.type !== HEIGHT_MESSAGE || !Number.isFinite(event.data.height)) return
            setHeight(Math.max(event.data.height, 40))
        }
        window.addEventListener('message', onMessage)
        return () => window.removeEventListener('message', onMessage)
    }, [])

    return (
        <div ref={ref} className="min-w-0 w-full">
            <div className="max-h-[85dvh] overflow-hidden rounded-md" style={{ height }}>
                {html !== null && nearViewport ? (
                    <iframe
                        ref={frameRef}
                        title={t('htmlPreview.title')}
                        srcDoc={buildDocument(html, colorScheme, script)}
                        sandbox="allow-scripts"
                        referrerPolicy="no-referrer"
                        className="h-full w-full border-0"
                        style={{ colorScheme }}
                    />
                ) : (
                    <div className="h-full animate-pulse bg-[var(--app-subtle-bg)]" />
                )}
            </div>
            <div className="flex justify-end">
                {accessButton}
                <button
                    type="button"
                    aria-expanded={showCode}
                    onClick={() => setShowCode(!showCode)}
                    className="rounded px-1.5 py-1 text-xs text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)]"
                >
                    {t('htmlPreview.code')}
                </button>
                <HtmlPreviewButton html={code} label={t('htmlPreview.expand')} />
            </div>
            {showCode ? <CodeBlock code={code} language="html" /> : null}
        </div>
    )
}
