import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { AttachmentMetadata } from '@/types/api'
import { getMessageWindowState } from '@/lib/message-window-store'
import { useSendMessage } from './useSendMessage'

vi.mock('@/hooks/usePlatform', () => ({ usePlatform: () => ({ haptic: { notification: vi.fn() } }) }))

describe('useSendMessage', () => {
    it('delivers back-to-back sends in order instead of dropping the second', async () => {
        const delivered: string[] = []
        let releaseFirst: () => void = () => {}
        const api = {
            sendMessage: vi.fn(async (_sessionId: string, text: string) => {
                if (text === '/clear') await new Promise<void>((resolve) => { releaseFirst = resolve })
                delivered.push(text)
            })
        } as unknown as ApiClient
        const client = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        )
        const { result } = renderHook(() => useSendMessage(api, 'session-1', {
            resolveSessionId: async (id) => id
        }), { wrapper })

        result.current.sendMessage('/clear')
        result.current.sendMessage('~ hello')

        await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(1))
        releaseFirst()
        await waitFor(() => expect(delivered).toEqual(['/clear', '~ hello']))
    })

    it('retries an image-only message with its attachments after resuming the session', async () => {
        const attachment: AttachmentMetadata = { id: 'a1', filename: 'shot.png', mimeType: 'image/png', size: 1, path: '/tmp/shot.png' }
        const api = {
            sendMessage: vi.fn()
                .mockRejectedValueOnce(new Error('Load failed'))
                .mockResolvedValueOnce({ seq: 1 })
        } as unknown as ApiClient
        const resolveSessionId = vi.fn(async (id: string) => id)
        const client = new QueryClient()
        const wrapper = ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        )
        const { result } = renderHook(() => useSendMessage(api, 'session-2', { resolveSessionId }), { wrapper })
        const status = () => getMessageWindowState('session-2').messages[0]?.status

        result.current.sendMessage('', [attachment])
        await waitFor(() => expect(status()).toBe('failed'))

        result.current.retryMessage(getMessageWindowState('session-2').messages[0]!.localId!)
        await waitFor(() => expect(status()).toBe('sent'))
        expect(api.sendMessage).toHaveBeenLastCalledWith('session-2', '', expect.any(String), [attachment])
        expect(resolveSessionId).toHaveBeenCalledTimes(2)
    })
})
