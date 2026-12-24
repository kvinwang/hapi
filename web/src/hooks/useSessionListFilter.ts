import { useSyncExternalStore } from 'react'
import { DEFAULT_FAVORITE_LIST_ID } from '@hapi/protocol'
import type { SessionListFilter } from '@/lib/filter-session-list'
import type { FavoriteList } from '@/types/api'

const STORAGE_KEY = 'hapi:sessions:list-filter'
const BUILT_IN_FILTERS = ['all', 'favorites', DEFAULT_FAVORITE_LIST_ID]
const listeners = new Set<() => void>()
let listFilter = load()

function load(): SessionListFilter {
    try {
        return localStorage.getItem(STORAGE_KEY) ?? 'all'
    } catch {
        return 'all'
    }
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
}

export function setSessionListFilter(filter: SessionListFilter): void {
    listFilter = filter
    try {
        localStorage.setItem(STORAGE_KEY, filter)
    } catch { /* ignore */ }
    for (const listener of listeners) listener()
}

/** The active session list filter; a deleted list falls back to `all`. */
export function useSessionListFilter(lists: FavoriteList[]): SessionListFilter {
    const filter = useSyncExternalStore(subscribe, () => listFilter)
    return BUILT_IN_FILTERS.includes(filter) || lists.some(list => list.id === filter) ? filter : 'all'
}
