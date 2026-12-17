import { useReadbackSettings } from '@/hooks/useReadbackSettings'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Outlet, useLocation, useMatchRoute, useRouter } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { getTelegramWebApp, isTelegramApp } from '@/hooks/useTelegram'
import { initializeTheme } from '@/hooks/useTheme'
import { useAuth } from '@/hooks/useAuth'
import { useAuthSource } from '@/hooks/useAuthSource'
import { useServerUrl } from '@/hooks/useServerUrl'
import { useSSE } from '@/hooks/useSSE'
import { useSyncingState } from '@/hooks/useSyncingState'
import { usePushNotifications } from '@/hooks/usePushNotifications'
import { useVisibilityReporter } from '@/hooks/useVisibilityReporter'
import { queryKeys } from '@/lib/query-keys'
import { getRestoredCacheUserId, setRestoredCacheUserId } from '@/lib/query-client'
import { clearPersistedQueryCache, startQueryCachePersistence } from '@/lib/query-persist'
import { AppContextProvider } from '@/lib/app-context'
import { catchUpMessagesAfterReconnect, clearMessageWindow, fetchLatestMessages } from '@/lib/message-window-store'
import { useAppGoBack } from '@/hooks/useAppGoBack'
import { useTranslation } from '@/lib/use-translation'
import { VoiceProvider } from '@/lib/voice-context'
import { requireHubUrlForLogin } from '@/lib/runtime-config'
import { LoginPrompt } from '@/components/LoginPrompt'
import { InstallPrompt } from '@/components/InstallPrompt'
import { OfflineBanner } from '@/components/OfflineBanner'
import { SyncingBanner } from '@/components/SyncingBanner'
import { ReconnectingBanner } from '@/components/ReconnectingBanner'
import { VoiceErrorBanner } from '@/components/VoiceErrorBanner'
import { LoadingState } from '@/components/LoadingState'
import { ToastContainer } from '@/components/ToastContainer'
import { ToastProvider, useToast } from '@/lib/toast-context'
import type { SyncEvent } from '@/types/api'
import { useSessions } from '@/hooks/queries/useSessions'
import { buildEmbedSnapshot, useEmbedCommands, useEmbedRouteReport } from '@/hooks/useEmbedRouteReport'
import { getMessageWindowState } from '@/lib/message-window-store'
import { runInspectScript } from '@/lib/inspect'
import { useBrokenViewportClicks } from '@/components/Session/documentScroll'
import { normalizeDecryptedMessage } from '@hapi/protocol/chat'
import type { Session } from '@/types/api'

type ToastEvent = Extract<SyncEvent, { type: 'toast' }>

const REQUIRE_SERVER_URL = requireHubUrlForLogin()

export function App() {
    // Guest links run their own minimal shell (see routes/guest-session.tsx), never the owner's.
    const isGuestRoute = useLocation({ select: (location) => /^\/(thread-)?guest\//.test(location.pathname) })
    return (
        <ToastProvider>
            {isGuestRoute ? <Outlet /> : <AppInner />}
        </ToastProvider>
    )
}

function AppInner() {
    const { t } = useTranslation()
    const { serverUrl, baseUrl, setServerUrl, clearServerUrl } = useServerUrl()
    const { authSource, isLoading: isAuthSourceLoading, isTelegram, setAccessToken, clearAuth } = useAuthSource(baseUrl)
    const { token, api, user, isLoading: isAuthLoading, error: authError, needsBinding, bind } = useAuth(authSource, baseUrl)
    const goBack = useAppGoBack()
    const pathname = useLocation({ select: (location) => location.pathname })
    const matchRoute = useMatchRoute()
    const router = useRouter()
    const { addToast } = useToast()

    useEffect(() => {
        const tg = getTelegramWebApp()
        tg?.ready()
        tg?.expand()
        initializeTheme()
    }, [])

    useEffect(() => {
        const preventDefault = (event: Event) => {
            event.preventDefault()
        }

        const onWheel = (event: WheelEvent) => {
            if (event.ctrlKey) {
                event.preventDefault()
            }
        }

        const onKeyDown = (event: KeyboardEvent) => {
            const modifier = event.ctrlKey || event.metaKey
            if (!modifier) return
            if (event.key === '+' || event.key === '-' || event.key === '=' || event.key === '0') {
                event.preventDefault()
            }
        }

        document.addEventListener('gesturestart', preventDefault as EventListener, { passive: false })
        document.addEventListener('gesturechange', preventDefault as EventListener, { passive: false })
        document.addEventListener('gestureend', preventDefault as EventListener, { passive: false })

        window.addEventListener('wheel', onWheel, { passive: false })
        window.addEventListener('keydown', onKeyDown)

        return () => {
            document.removeEventListener('gesturestart', preventDefault as EventListener)
            document.removeEventListener('gesturechange', preventDefault as EventListener)
            document.removeEventListener('gestureend', preventDefault as EventListener)

            window.removeEventListener('wheel', onWheel)
            window.removeEventListener('keydown', onKeyDown)
        }
    }, [])

    useEffect(() => {
        const tg = getTelegramWebApp()
        const backButton = tg?.BackButton
        if (!backButton) return

        if (pathname === '/' || pathname === '/sessions') {
            backButton.offClick(goBack)
            backButton.hide()
            return
        }

        backButton.show()
        backButton.onClick(goBack)
        return () => {
            backButton.offClick(goBack)
            backButton.hide()
        }
    }, [goBack, pathname])
    const queryClient = useQueryClient()
    const sessionMatch = matchRoute({ to: '/sessions/$sessionId', fuzzy: true })
    const selectedSessionId = sessionMatch && sessionMatch.sessionId !== 'new'
        ? sessionMatch.sessionId
        : null
    // Embedded in the owner's car dashboard: tell it which session is open (route only, see the hook).
    const { sessions: embedSessions } = useSessions(api)
    const { enabled: readbackEnabled } = useReadbackSettings()
    const favoriteReadbackIds = readbackEnabled ? embedSessions.filter(session => session.favorite).map(session => session.id).sort().join(',') : ''
    useEmbedRouteReport(selectedSessionId, embedSessions, pathname)
    const embedNavigate = useCallback((to: { sessionId: string } | 'list') => {
        if (to === 'list') void router.navigate({ to: '/sessions' })
        else void router.navigate({ to: '/sessions/$sessionId', params: { sessionId: to.sessionId } })
    }, [router])
    const embedState = useRef({ selectedSessionId, pathname, embedSessions })
    embedState.current = { selectedSessionId, pathname, embedSessions }
    const embedSnapshot = useCallback(() => {
        const { selectedSessionId: sid, pathname: path, embedSessions: list } = embedState.current
        let session = null
        let messages = null
        if (sid) {
            session = (queryClient.getQueryData(queryKeys.session(sid)) as { session?: Session } | undefined)?.session ?? null
            const win = getMessageWindowState(sid)
            const items: Array<{ role: string; text: string }> = []
            for (const raw of win.messages.slice(-60)) {
                const n = normalizeDecryptedMessage(raw)
                if (!n || n.isSidechain) continue
                if (n.role === 'user' && typeof n.content.text === 'string' && n.content.text.trim()) {
                    items.push({ role: 'user', text: n.content.text })
                } else if (n.role === 'agent') {
                    const text = n.content.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n').trim()
                    if (text) items.push({ role: 'assistant', text })
                }
            }
            messages = { items, atBottom: win.atBottom }
        }
        return buildEmbedSnapshot({ sessionId: sid, pathname: path, sessions: list, session, messages })
    }, [queryClient])
    useEmbedCommands(embedNavigate, embedSnapshot)
    const { isSyncing, startSync, endSync } = useSyncingState()
    const [sseDisconnected, setSseDisconnected] = useState(false)
    const [sseDisconnectReason, setSseDisconnectReason] = useState<string | null>(null)
    const syncTokenRef = useRef(0)
    const isFirstConnectRef = useRef(true)
    // Set whenever the stream actually dropped, so the next open knows the list may have
    // missed events. A subscription switch (route change) closes and reopens the stream
    // too, but nothing was lost there, and refetching the whole list for it is not free.
    const missedEventsRef = useRef(false)
    const baseUrlRef = useRef(baseUrl)
    const pushPromptedRef = useRef(false)
    const { isSupported: isPushSupported, permission: pushPermission, requestPermission, subscribe } = usePushNotifications(api)

    useEffect(() => {
        if (baseUrlRef.current === baseUrl) {
            return
        }
        baseUrlRef.current = baseUrl
        isFirstConnectRef.current = true
        missedEventsRef.current = false
        syncTokenRef.current = 0
        queryClient.clear()
    }, [baseUrl, queryClient])

    // Signing out must take the on-disk cache with it — otherwise the next visitor to this browser
    // gets the previous account's sessions painted from the warm start.
    const logout = useCallback(() => {
        setRestoredCacheUserId(null)
        void clearPersistedQueryCache()
        queryClient.clear()
        clearAuth()
    }, [clearAuth, queryClient])

    // Keep the on-disk cache mirrored for the next cold start. The snapshot restored during
    // bootstrap could only be keyed by hub URL, so this is also where a snapshot belonging to a
    // different account on the same hub gets thrown away.
    const userId = user?.id ?? null
    useEffect(() => {
        if (!token || userId === null) {
            return
        }
        const restoredUserId = getRestoredCacheUserId()
        if (restoredUserId !== null && restoredUserId !== userId) {
            queryClient.clear()
            void clearPersistedQueryCache()
        }
        setRestoredCacheUserId(userId)
        return startQueryCachePersistence(queryClient, baseUrl, userId)
    }, [baseUrl, queryClient, token, userId])

    // Clean up URL params after successful auth (for direct access links)
    useEffect(() => {
        if (!token || !api) return
        const { pathname, search, hash, state } = router.history.location
        const searchParams = new URLSearchParams(search)
        if (!searchParams.has('server') && !searchParams.has('hub') && !searchParams.has('token')) {
            return
        }
        searchParams.delete('server')
        searchParams.delete('hub')
        searchParams.delete('token')
        const nextSearch = searchParams.toString()
        const nextHref = `${pathname}${nextSearch ? `?${nextSearch}` : ''}${hash}`
        router.history.replace(nextHref, state)
    }, [token, api, router])

    useEffect(() => {
        if (!api || !token) {
            pushPromptedRef.current = false
            return
        }
        if (isTelegramApp() || !isPushSupported) {
            return
        }
        if (pushPromptedRef.current) {
            return
        }
        pushPromptedRef.current = true

        const run = async () => {
            if (pushPermission === 'granted') {
                await subscribe()
                return
            }
            if (pushPermission === 'default') {
                const granted = await requestPermission()
                if (granted) {
                    await subscribe()
                }
            }
        }

        void run()
    }, [api, isPushSupported, pushPermission, requestPermission, subscribe, token])

    const handleSseConnect = useCallback(() => {
        // Clear disconnected state on successful connection
        setSseDisconnected(false)
        setSseDisconnectReason(null)

        // Increment token to track this specific connection
        const token = ++syncTokenRef.current

        const isFirstConnect = isFirstConnectRef.current
        const missedEvents = missedEventsRef.current
        missedEventsRef.current = false
        isFirstConnectRef.current = false

        // The SSE stream reopens on every subscription change, including plain route
        // changes. Nothing is missed there, and refetching the whole session list for it
        // costs a megabyte plus a full re-render of every row.
        if (!isFirstConnect && !missedEvents) {
            endSync()
            return
        }

        // Only force show banner on first connect (page load)
        // Subsequent connects (session switches) use non-forced mode
        // which only shows banner when returning from background
        if (isFirstConnect) {
            startSync({ force: true })
        } else {
            startSync()
        }
        const invalidations = [
            queryClient.invalidateQueries({ queryKey: queryKeys.sessions }),
            ...(selectedSessionId ? [
                queryClient.invalidateQueries({ queryKey: queryKeys.session(selectedSessionId) })
            ] : [])
        ]
        const messageSessions = new Set([...(selectedSessionId ? [selectedSessionId] : []), ...(favoriteReadbackIds ? favoriteReadbackIds.split(',') : [])])
        const refreshMessages = api
            ? Promise.all([...messageSessions].map(id => catchUpMessagesAfterReconnect(api, id)))
            : Promise.resolve()
        Promise.all([...invalidations, refreshMessages])
            .catch((error) => {
                console.error('Failed to invalidate queries on SSE connect:', error)
            })
            .finally(() => {
                // Only end sync if this is still the latest connection
                if (syncTokenRef.current === token) {
                    endSync()
                }
            })
    }, [api, queryClient, selectedSessionId, favoriteReadbackIds, startSync, endSync])

    const handleSseDisconnect = useCallback((reason: string) => {
        // Only show reconnecting banner if we've already connected once
        if (!isFirstConnectRef.current) {
            missedEventsRef.current = true
            setSseDisconnected(true)
            setSseDisconnectReason(reason)
        }
    }, [])

    const handleSseEvent = useCallback((event: SyncEvent) => {
        if (event.type === 'inspect-request' && api) {
            void runInspectScript(event.data.script).then((answer) => api.answerInspect(event.data.requestId, answer)).catch(() => undefined)
            return
        }
        if (event.type !== 'messages-trimmed' || !api || event.sessionId !== selectedSessionId) {
            return
        }
        clearMessageWindow(event.sessionId)
        void fetchLatestMessages(api, event.sessionId)
    }, [api, selectedSessionId])
    const handleToast = useCallback((event: ToastEvent) => {
        addToast({
            title: event.data.title,
            body: event.data.body,
            sessionId: event.data.sessionId,
            url: event.data.url
        })
    }, [addToast])

    const eventSubscription = useMemo(() => {
        const sessionIds = favoriteReadbackIds ? favoriteReadbackIds.split(',') : []
        if (selectedSessionId && sessionIds.length <= 100) {
            return { sessionId: selectedSessionId, sessionIds }
        }
        return { all: true }
    }, [selectedSessionId, favoriteReadbackIds])

    const { subscriptionId } = useSSE({
        enabled: Boolean(api && token),
        baseUrl,
        subscription: eventSubscription,
        onConnect: handleSseConnect,
        onDisconnect: handleSseDisconnect,
        onEvent: handleSseEvent,
        onToast: handleToast
    })

    useBrokenViewportClicks()

    useVisibilityReporter({
        api,
        subscriptionId,
        enabled: Boolean(api && token)
    })

    // Shared session pages are public — skip auth entirely
    if (pathname.startsWith('/shared/')) {
        return (
            <div className="h-full flex flex-col">
                <Outlet />
            </div>
        )
    }

    // Loading auth source
    if (isAuthSourceLoading) {
        return (
            <div className="h-full flex items-center justify-center p-4">
                <LoadingState label={t('loading')} className="text-sm" />
            </div>
        )
    }

    // No auth source (browser environment, not logged in)
    if (!authSource) {
        return (
            <LoginPrompt
                onLogin={setAccessToken}
                baseUrl={baseUrl}
                serverUrl={serverUrl}
                setServerUrl={setServerUrl}
                clearServerUrl={clearServerUrl}
                requireServerUrl={REQUIRE_SERVER_URL}
            />
        )
    }

    if (needsBinding) {
        return (
            <LoginPrompt
                mode="bind"
                onBind={bind}
                baseUrl={baseUrl}
                serverUrl={serverUrl}
                setServerUrl={setServerUrl}
                clearServerUrl={clearServerUrl}
                requireServerUrl={REQUIRE_SERVER_URL}
                error={authError ?? undefined}
            />
        )
    }

    // Authenticating (also covers the gap before useAuth effect starts)
    if (isAuthLoading || (authSource && !token && !authError)) {
        return (
            <div className="h-full flex items-center justify-center p-4">
                <LoadingState label={t('authorizing')} className="text-sm" />
            </div>
        )
    }

    // Hard auth failure: no working api client. Show login screen.
    // Transient errors (token still present) fall through to the mounted app and surface as a banner —
    // unmounting the app tree on every blip would destroy any in-flight user input (composer, etc.).
    if (!token || !api) {
        // If using access token and auth failed, show login again
        if (authSource.type === 'accessToken') {
            return (
                <LoginPrompt
                    onLogin={setAccessToken}
                    baseUrl={baseUrl}
                    serverUrl={serverUrl}
                    setServerUrl={setServerUrl}
                    clearServerUrl={clearServerUrl}
                    requireServerUrl={REQUIRE_SERVER_URL}
                    error={authError ?? t('login.error.authFailed')}
                />
            )
        }

        // Telegram auth failed
        return (
            <div className="p-4 space-y-3">
                <div className="text-base font-semibold">{t('login.title')}</div>
                <div className="text-sm text-red-600">
                    {authError ?? t('login.error.authFailed')}
                </div>
                <div className="text-xs text-[var(--app-hint)]">
                    Open this page from Telegram using the bot's "Open App" button (not "Open in browser").
                </div>
            </div>
        )
    }

    return (
        <AppContextProvider value={{ api, token, baseUrl, logout: isTelegram ? undefined : logout }}>
            <VoiceProvider>
                <SyncingBanner isSyncing={isSyncing} />
                <ReconnectingBanner
                    isReconnecting={sseDisconnected && !isSyncing}
                    reason={sseDisconnectReason}
                />
                {authError ? (
                    <div className="fixed top-0 left-0 right-0 bg-amber-500 text-white text-center py-1.5 text-xs font-medium z-50">
                        {authError}
                    </div>
                ) : null}
                <VoiceErrorBanner />
                <OfflineBanner />
                <div className="doc-flow h-full min-h-0 flex flex-col">
                    <Outlet />
                </div>
                <ToastContainer />
                <InstallPrompt />
            </VoiceProvider>
        </AppContextProvider>
    )
}
