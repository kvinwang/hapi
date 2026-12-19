import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import type { ToolbarLayout } from './toolbarLayout'

export type ToolbarPreferences = { layout: ToolbarLayout; expanded: boolean; composerOpen?: boolean; position: { x: number; y: number } }
type Profiles = { defaults: Partial<ToolbarPreferences>; screens: Record<string, Partial<ToolbarPreferences>> }
const KEY = 'hapi.toolbarProfiles'
const EVENT = 'hapi-toolbar-profiles'
/** A change made right before the screen key changes (e.g. hiding the composer dismisses the keyboard) carries over. */
const CARRY_MS = 1000
let recent: { patch: Partial<ToolbarPreferences>; at: number; keys: Set<string> } | null = null

function read(): string {
    try { return localStorage.getItem(KEY) ?? '' } catch { return '' }
}

function legacyComposerPreference(): Partial<ToolbarPreferences> {
    try {
        const stored = localStorage.getItem('hapi.composerDockOpen')
        return stored === null ? {} : { composerOpen: stored === '1' }
    } catch { return {} }
}

function parse(raw: string): Profiles {
    try {
        const value = JSON.parse(raw)
        return { defaults: { ...legacyComposerPreference(), ...value.defaults }, screens: value.screens ?? {} }
    } catch {
        let defaults: Partial<ToolbarPreferences> = legacyComposerPreference()
        try {
            const layout = localStorage.getItem('hapi.toolbarLayout')
            const position = JSON.parse(localStorage.getItem('hapi.mobilePosition') ?? 'null')
            defaults = {
                ...defaults,
                layout: layout === 'left' || layout === 'right' ? layout : 'floating',
                expanded: localStorage.getItem('hapi.mobileTabsVisible') !== '0',
                ...(position && Number.isFinite(position.x) && Number.isFinite(position.y) ? { position } : {})
            }
        } catch { /* Defaults remain usable when storage is unavailable. */ }
        return { defaults, screens: {} }
    }
}

/** Layout width distinguishes folded displays; physical screen height ignores browser/keyboard chrome. */
export function toolbarScreenKey(): string {
    if (typeof window === 'undefined') return 'default'
    return `${Math.round(window.innerWidth)}x${Math.round(window.screen.height || window.innerHeight)}`
}

function subscribe(callback: () => void) {
    window.addEventListener('storage', callback)
    window.addEventListener(EVENT, callback)
    window.addEventListener('resize', callback)
    window.addEventListener('orientationchange', callback)
    window.screen.orientation?.addEventListener('change', callback)
    return () => {
        window.removeEventListener('storage', callback)
        window.removeEventListener(EVENT, callback)
        window.removeEventListener('resize', callback)
        window.removeEventListener('orientationchange', callback)
        window.screen.orientation?.removeEventListener('change', callback)
    }
}

function write(screenKey: string, patch: Partial<ToolbarPreferences>) {
    const profiles = parse(read())
    profiles.screens[screenKey] = { ...profiles.screens[screenKey], ...patch }
    try { localStorage.setItem(KEY, JSON.stringify(profiles)) } catch { return }
    window.dispatchEvent(new Event(EVENT))
}

export function useToolbarPreferences() {
    const raw = useSyncExternalStore(subscribe, read, () => '')
    const screenKey = useSyncExternalStore(subscribe, toolbarScreenKey, () => 'default')
    const preferences = useMemo<ToolbarPreferences>(() => {
        const profiles = parse(raw)
        const defaults: ToolbarPreferences = { layout: 'floating', expanded: true,
            position: { x: Math.max(8, window.innerWidth - 50), y: Math.max(80, window.innerHeight / 2 - 80) } }
        return { ...defaults, ...profiles.defaults, ...profiles.screens[screenKey] }
    }, [raw, screenKey])
    const update = useCallback((patch: Partial<ToolbarPreferences>) => {
        recent = { patch, at: Date.now(), keys: new Set([screenKey]) }
        write(screenKey, patch)
    }, [screenKey])
    useEffect(() => {
        if (!recent || recent.keys.has(screenKey) || Date.now() - recent.at > CARRY_MS) return
        recent.keys.add(screenKey)
        write(screenKey, recent.patch)
    }, [screenKey])
    return { preferences, screenKey, update }
}
