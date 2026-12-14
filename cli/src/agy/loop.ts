import { MessageQueue2 } from '@/utils/MessageQueue2';
import { runLocalRemoteSession } from '@/agent/loopBase';
import { AgySession } from './session';
import { agyLocalLauncher } from './agyLocalLauncher';
import { agyRemoteLauncher } from './agyRemoteLauncher';
import { ApiClient, ApiSessionClient } from '@/lib';
import type { AgyMode, PermissionMode } from './types';
import { logger } from '@/ui/logger';

interface AgyLoopOptions {
    path: string;
    startingMode?: 'local' | 'remote';
    startedBy?: 'runner' | 'terminal';
    onModeChange: (mode: 'local' | 'remote') => void;
    messageQueue: MessageQueue2<AgyMode>;
    session: ApiSessionClient;
    api: ApiClient;
    permissionMode?: PermissionMode;
    model?: string;
    resumeSessionId?: string;
    onSessionReady?: (session: AgySession) => void;
}

export async function agyLoop(opts: AgyLoopOptions): Promise<void> {
    const startedBy = opts.startedBy ?? 'terminal';
    const startingMode = opts.startingMode ?? 'local';
    const sessionId = opts.resumeSessionId ?? null;

    const session = new AgySession({
        api: opts.api,
        client: opts.session,
        path: opts.path,
        sessionId,
        logPath: logger.getLogPath(),
        messageQueue: opts.messageQueue,
        onModeChange: opts.onModeChange,
        mode: startingMode,
        startedBy,
        startingMode,
        permissionMode: opts.permissionMode ?? 'default',
        modelMode: opts.model
    });

    if (sessionId) {
        session.onSessionFound(sessionId);
    }

    await runLocalRemoteSession({
        session,
        startingMode: opts.startingMode,
        logTag: 'agy-loop',
        runLocal: agyLocalLauncher,
        runRemote: agyRemoteLauncher,
        onSessionReady: opts.onSessionReady
    });
}
