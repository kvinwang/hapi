import { useMutation } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import type { ApiClient } from '@/api/client'
import type { AttachmentMetadata, DecryptedMessage } from '@/types/api'
import { makeClientSideId } from '@/lib/messages'
import {
    appendOptimisticMessage,
    getMessageWindowState,
    updateMessageStatus,
} from '@/lib/message-window-store'
import { usePlatform } from '@/hooks/usePlatform'

type SendMessageInput = {
    sessionId: string
    text: string
    localId: string
    createdAt: number
    attachments?: AttachmentMetadata[]
}

type BlockedReason = 'no-api' | 'no-session'

type UseSendMessageOptions = {
    resolveSessionId?: (sessionId: string) => Promise<string>
    onSessionResolved?: (sessionId: string) => void
    onBlocked?: (reason: BlockedReason) => void
}

/** The user's message as shown at once, before the hub echoes it back. */
export function optimisticUserMessage(input: { text: string; localId: string; createdAt: number; attachments?: AttachmentMetadata[] }): DecryptedMessage {
    return {
        id: input.localId,
        seq: null,
        localId: input.localId,
        content: {
            role: 'user',
            content: {
                type: 'text',
                text: input.text,
                attachments: input.attachments
            }
        },
        createdAt: input.createdAt,
        status: 'sending',
        originalText: input.text,
    }
}

function findMessageByLocalId(
    sessionId: string,
    localId: string,
): DecryptedMessage | null {
    const state = getMessageWindowState(sessionId)
    for (const message of state.messages) {
        if (message.localId === localId) return message
    }
    for (const message of state.pending) {
        if (message.localId === localId) return message
    }
    return null
}

export function useSendMessage(
    api: ApiClient | null,
    sessionId: string | null,
    options?: UseSendMessageOptions
): {
    sendMessage: (text: string, attachments?: AttachmentMetadata[]) => void
    retryMessage: (localId: string) => void
    isSending: boolean
} {
    const { haptic } = usePlatform()
    const [isResolving, setIsResolving] = useState(false)
    const sendChainRef = useRef<Promise<void>>(Promise.resolve())

    const mutation = useMutation({
        mutationFn: async (input: SendMessageInput) => {
            if (!api) {
                throw new Error('API unavailable')
            }
            await api.sendMessage(input.sessionId, input.text, input.localId, input.attachments)
        },
        onMutate: async (input) => {
            appendOptimisticMessage(input.sessionId, optimisticUserMessage(input))
        },
        onSuccess: (_, input) => {
            updateMessageStatus(input.sessionId, input.localId, 'sent')
            haptic.notification('success')
        },
        onError: (_, input) => {
            updateMessageStatus(input.sessionId, input.localId, 'failed')
            haptic.notification('error')
        },
    })

    const readySessionId = (): string | null => {
        const reason = !api ? 'no-api' : !sessionId ? 'no-session' : null
        if (reason) {
            options?.onBlocked?.(reason)
            haptic.notification('error')
        }
        return reason ? null : sessionId
    }

    // Chain rather than reject overlapping sends: a /clear followed by a message must reach the
    // hub in that order, or the CLI's /clear handling discards the message queued before it.
    const enqueue = (sourceId: string, input: Omit<SendMessageInput, 'sessionId'>) => {
        sendChainRef.current = sendChainRef.current.then(async () => {
            let targetSessionId = sourceId
            if (options?.resolveSessionId) {
                setIsResolving(true)
                try {
                    const resolved = await options.resolveSessionId(sourceId)
                    if (resolved && resolved !== sourceId) {
                        options.onSessionResolved?.(resolved)
                        targetSessionId = resolved
                    }
                } catch (error) {
                    haptic.notification('error')
                    console.error('Failed to resolve session before send:', error)
                    updateMessageStatus(sourceId, input.localId, 'failed')
                    return
                } finally {
                    setIsResolving(false)
                }
            }
            // Failures are surfaced by onError; the chain must keep going.
            await mutation.mutateAsync({ ...input, sessionId: targetSessionId }).catch(() => undefined)
        })
    }

    const sendMessage = (text: string, attachments?: AttachmentMetadata[]) => {
        const target = readySessionId()
        if (!target) return
        enqueue(target, { text, localId: makeClientSideId('local'), createdAt: Date.now(), attachments })
    }

    const retryMessage = (localId: string) => {
        const target = readySessionId()
        if (!target) return
        const message = findMessageByLocalId(target, localId)
        if (message?.originalText === undefined || message.status !== 'failed') return
        // Optimistic messages are built by optimisticUserMessage, so the shape is known.
        const { attachments } = (message.content as { content: { attachments?: AttachmentMetadata[] } }).content
        updateMessageStatus(target, localId, 'sending')
        enqueue(target, { text: message.originalText, localId, createdAt: message.createdAt, attachments })
    }

    return {
        sendMessage,
        retryMessage,
        isSending: mutation.isPending || isResolving,
    }
}
