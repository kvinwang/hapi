import { agyLocal } from './agyLocal';
import { AgySession } from './session';
import type { PermissionMode } from './types';
import { BaseLocalLauncher } from '@/modules/common/launcher/BaseLocalLauncher';

export async function agyLocalLauncher(
    session: AgySession
): Promise<'switch' | 'exit'> {
    const launcher = new BaseLocalLauncher({
        label: 'agy-local',
        failureLabel: 'Local agy process failed',
        queue: session.queue,
        rpcHandlerManager: session.client.rpcHandlerManager,
        startedBy: session.startedBy,
        startingMode: session.startingMode,
        launch: async (abortSignal) => {
            await agyLocal({
                path: session.path,
                sessionId: session.sessionId,
                abort: abortSignal,
                model: session.getModelMode(),
                permissionMode: session.getPermissionMode() as PermissionMode | undefined
            });
        },
        onBeforeAbortOrSwitch: () => {
            session.onThinkingChange(false);
        },
        sendFailureMessage: (message) => {
            session.sendSessionEvent({ type: 'message', message });
        },
        recordLocalLaunchFailure: (message, exitReason) => {
            session.recordLocalLaunchFailure(message, exitReason);
        }
    });

    return launcher.run();
}
