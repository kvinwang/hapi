import { createContext, useEffect, useLayoutEffect, useSyncExternalStore } from 'react'

/**
 * Touch layouts scroll the chat with the page itself instead of an inner scroller, so mobile browsers can
 * collapse their toolbars on scroll (they only do that for the document). The workspace sets `doc-scroll` on
 * <html> while this is on; the chain of containers marked `doc-flow` then grows with its content.
 */
export const DocumentScrollContext = createContext(false)

/**
 * iOS can leave an installed web app's WebView with a zero-height viewport (seen after switching a foldable's
 * screens, surviving reloads): once the page scrolls, sticky and fixed elements drift off screen and taps on them
 * hit nothing. Pages keep to an inner scroller then, since at scroll position 0 everything still lines up.
 */
function viewportBroken(): boolean {
    return window.innerHeight === 0 && document.documentElement.clientHeight > 0
}

function subscribeViewport(callback: () => void): () => void {
    window.addEventListener('resize', callback)
    window.visualViewport?.addEventListener('resize', callback)
    return () => {
        window.removeEventListener('resize', callback)
        window.visualViewport?.removeEventListener('resize', callback)
    }
}

export function useViewportBroken(): boolean {
    return useSyncExternalStore(subscribeViewport, viewportBroken, () => false)
}

const CLICKABLE = 'button, a[href], [role="button"], [role="tab"], [role="menuitem"], input, textarea, select, summary, label'

/** The smallest visible clickable element whose box holds the point: hit testing by geometry. */
function clickableAt(x: number, y: number): HTMLElement | null {
    let best: HTMLElement | null = null
    let bestArea = Infinity
    for (const element of document.querySelectorAll<HTMLElement>(CLICKABLE)) {
        const rect = element.getBoundingClientRect()
        if (!rect.width || x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue
        if (!element.checkVisibility({ visibilityProperty: true })) continue
        const area = rect.width * rect.height
        if (area < bestArea) {
            best = element
            bestArea = area
        }
    }
    return best
}

/**
 * In that broken state iOS hit-tests nothing: every tap lands on <html>, though with the right coordinates.
 * Route such clicks to the control under the finger.
 */
export function useBrokenViewportClicks(): void {
    const broken = useViewportBroken()
    useEffect(() => {
        if (!broken) return
        const onClick = (event: MouseEvent) => {
            if (event.target !== document.documentElement) return
            const target = clickableAt(event.clientX, event.clientY)
            if (!target) return
            event.preventDefault()
            event.stopPropagation()
            if (target.matches('input, textarea, select')) target.focus()
            else target.click()
        }
        document.addEventListener('click', onClick, true)
        return () => document.removeEventListener('click', onClick, true)
    }, [broken])
}

/** Puts the page into document scrolling for as long as a conversation view is using it. */
export function useDocumentScrollRoot(enabled: boolean): void {
    useLayoutEffect(() => {
        if (!enabled) return
        document.documentElement.classList.add('doc-scroll')
        return () => document.documentElement.classList.remove('doc-scroll')
    }, [enabled])
    // iOS Safari keeps the layout viewport when the keyboard opens and only shrinks the visual viewport, so
    // the sticky composer (bottom of the layout viewport) ends up behind the keyboard. Track the visual
    // viewport and let the sticky header/composer follow it (--visual-top / --keyboard-inset).
    useEffect(() => {
        const viewport = window.visualViewport
        if (!enabled || !viewport) return
        const root = document.documentElement
        const update = () => {
            const keyboard = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)
            // Only while the keyboard is up: Safari's collapsing toolbar must not push the header down.
            root.style.setProperty('--visual-top', `${keyboard > 0 ? Math.max(0, viewport.offsetTop) : 0}px`)
            root.style.setProperty('--keyboard-inset', `${keyboard}px`)
        }
        const resize = () => {
            // Layout space depends on viewport height, never on its scroll offset.
            root.style.setProperty('--keyboard-space', `${Math.max(0, window.innerHeight - viewport.height)}px`)
            update()
        }
        resize()
        viewport.addEventListener('resize', resize)
        viewport.addEventListener('scroll', update)
        return () => {
            viewport.removeEventListener('resize', resize)
            viewport.removeEventListener('scroll', update)
            root.style.removeProperty('--visual-top')
            root.style.removeProperty('--keyboard-inset')
            root.style.removeProperty('--keyboard-space')
        }
    }, [enabled])
}
