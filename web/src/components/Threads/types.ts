import { THREAD_MENTION, threadTextMentions, type ThreadMember } from '@hapi/protocol/threads'
import { formatAgentLabel } from '@/lib/agentFlavorUtils'

export type Member = ThreadMember & {
    title?: string
    summary?: { text: string }
    machine?: string
    path?: string
    agent?: string
    model?: string
    status: string
}

export const memberName = (member: Member): string =>
    member.title || member.summary?.text || member.path || (member.kind === 'user' ? 'You' : member.id.slice(0, 8))
/** Agent CLI and model, e.g. `Codex · gpt-5.5`. */
export const memberAgent = (member: Member | undefined): string | undefined =>
    [member?.agent && formatAgentLabel(member.agent), member?.model].filter(Boolean).join(' · ') || undefined

/** Members mentioned as `@<member id>` in the text. */
export const mentionedIds = (text: string, members: { id: string }[]): string[] =>
    threadTextMentions(text).filter(id => members.some(member => member.id === id))

/** The text with each member's `@<member id>` shown as `@name`. */
export const mentionText = (text: string, name: (id: string) => string): string =>
    text.replace(THREAD_MENTION, (_, id: string) => `@${name(id)}`)

export const threadButton =
    'rounded-lg px-3 py-2 text-sm hover:bg-[var(--app-subtle-bg)] disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]'
export const threadInput =
    'w-full rounded-lg border border-[var(--app-divider)] bg-[var(--app-bg)] p-3 outline-none focus:border-[var(--app-link)]'
