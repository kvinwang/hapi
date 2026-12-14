import { logger } from '@/ui/logger';
import { restoreTerminalState } from '@/ui/terminalState';
import { spawnWithAbort } from '@/utils/spawnWithAbort';
import { toAgyMode, type PermissionMode } from './types';

export async function agyLocal(opts: {
    path: string;
    sessionId: string | null;
    abort: AbortSignal;
    model?: string;
    permissionMode?: PermissionMode;
}): Promise<void> {
    const args: string[] = [];
    if (opts.sessionId) {
        args.push('--conversation', opts.sessionId);
    }
    if (opts.model) {
        args.push('--model', opts.model);
    }
    if (opts.permissionMode === 'bypassPermissions') {
        args.push('--dangerously-skip-permissions');
    } else if (opts.permissionMode && opts.permissionMode !== 'default') {
        args.push('--mode', toAgyMode(opts.permissionMode));
    }

    logger.debug(`[AgyLocal] Spawning agy with args: ${JSON.stringify(args)}`);

    process.stdin.pause();
    try {
        await spawnWithAbort({
            command: 'agy',
            args,
            cwd: opts.path,
            env: process.env,
            signal: opts.abort,
            shell: process.platform === 'win32',
            logLabel: 'AgyLocal',
            spawnName: 'agy',
            installHint: 'Antigravity CLI (https://antigravity.google)',
            includeCause: true,
            logExit: true
        });
    } finally {
        process.stdin.resume();
        restoreTerminalState();
    }
}
