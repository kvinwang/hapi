import type { AgyPermissionMode } from '@hapi/protocol/types';

export type PermissionMode = AgyPermissionMode;

export interface AgyMode {
    permissionMode: PermissionMode;
    model?: string;
    /** Appended to the agy system prompt via ACP `_meta.antigravity.systemPrompt.append`. */
    appendSystemPrompt?: string;
}

/** HAPI permission mode → agy session mode (`agy --mode` / ACP `session/set_mode`). */
export function toAgyMode(mode: PermissionMode): string {
    switch (mode) {
        case 'acceptEdits':
            return 'accept-edits';
        case 'bypassPermissions':
            return 'auto';
        default:
            return mode;
    }
}
