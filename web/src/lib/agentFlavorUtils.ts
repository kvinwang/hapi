export function isCodexFamilyFlavor(flavor?: string | null): boolean {
    return flavor === 'codex' || flavor === 'gemini' || flavor === 'opencode' || flavor === 'grok' || flavor === 'agy' || flavor === 'pi'
}

export function isClaudeFlavor(flavor?: string | null): boolean {
    return flavor === 'claude'
}

export function isCursorFlavor(flavor?: string | null): boolean {
    return flavor === 'cursor'
}

export function isGrokFlavor(flavor?: string | null): boolean {
    return flavor === 'grok'
}

export function supportsModelModeSwitch(flavor?: string | null): boolean {
    return isClaudeFlavor(flavor) || isGrokFlavor(flavor) || flavor === 'agy' || flavor === 'codex' || flavor === 'pi'
}

export function supportsEffortMode(flavor?: string | null): boolean {
    return isClaudeFlavor(flavor) || isGrokFlavor(flavor) || flavor === 'codex' || flavor === 'pi'
}

export function isKnownFlavor(flavor?: string | null): boolean {
    return isClaudeFlavor(flavor) || isCodexFamilyFlavor(flavor) || isCursorFlavor(flavor)
}

export function formatAgentLabel(flavor: string): string {
    if (flavor === 'opencode') return 'OpenCode'
    if (flavor === 'agy') return 'Antigravity'
    return flavor.charAt(0).toUpperCase() + flavor.slice(1)
}
