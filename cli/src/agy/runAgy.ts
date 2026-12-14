import { logger } from '@/ui/logger';
import { agyLoop } from './loop';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { hashObject } from '@/utils/deterministicJson';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import type { AgySession } from './session';
import type { AgyMode, PermissionMode } from './types';
import { bootstrapSession } from '@/agent/sessionFactory';
import { createModeChangeHandler, createRunnerLifecycle, setControlledByUser } from '@/agent/runnerLifecycle';
import { isPermissionModeAllowedForFlavor } from '@hapi/protocol';
import { PermissionModeSchema } from '@hapi/protocol/schemas';
import { formatMessageWithAttachments } from '@/utils/attachmentFormatter';
import { getInvokedCwd } from '@/utils/invokedCwd';

/** `auto`/`default` let agy pick its own default model. */
function resolveModel(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed && trimmed !== 'auto' && trimmed !== 'default' ? trimmed : undefined;
}

export async function runAgy(opts: {
    startedBy?: 'runner' | 'terminal';
    startingMode?: 'local' | 'remote';
    permissionMode?: PermissionMode;
    model?: string;
    resumeSessionId?: string;
} = {}): Promise<void> {
    const workingDirectory = getInvokedCwd();
    const startedBy = opts.startedBy ?? 'terminal';
    const startingMode: 'local' | 'remote' = startedBy === 'runner'
        ? 'remote'
        : opts.startingMode ?? 'local';

    logger.debug(`[agy] Starting with options: startedBy=${startedBy}, startingMode=${startingMode}`);

    const { api, session } = await bootstrapSession({
        flavor: 'agy',
        startedBy,
        workingDirectory,
        agentState: { controlledByUser: false }
    });

    setControlledByUser(session, startingMode);

    // appendSystemPrompt is excluded: prompt edits must not split batches.
    const messageQueue = new MessageQueue2<AgyMode>((mode) => hashObject({
        permissionMode: mode.permissionMode,
        model: mode.model
    }));

    const sessionWrapperRef: { current: AgySession | null } = { current: null };
    let currentPermissionMode: PermissionMode = opts.permissionMode ?? 'default';
    let currentModel = resolveModel(opts.model);
    let currentAppendSystemPrompt: string | undefined;

    const lifecycle = createRunnerLifecycle({
        session,
        logTag: 'agy',
        stopKeepAlive: () => sessionWrapperRef.current?.stopKeepAlive()
    });

    lifecycle.registerProcessHandlers();
    registerKillSessionHandler(session.rpcHandlerManager, lifecycle.cleanupAndExit);

    const syncSessionMode = () => {
        sessionWrapperRef.current?.setPermissionMode(currentPermissionMode);
        sessionWrapperRef.current?.setModelMode(currentModel);
    };

    session.onUserMessage((message) => {
        const meta = message.meta as { modelMode?: unknown; appendSystemPrompt?: unknown } | undefined;
        if (meta && meta.modelMode !== undefined) {
            currentModel = resolveModel(meta.modelMode);
        }
        if (meta && Object.prototype.hasOwnProperty.call(meta, 'appendSystemPrompt')) {
            currentAppendSystemPrompt = typeof meta.appendSystemPrompt === 'string' && meta.appendSystemPrompt.trim()
                ? meta.appendSystemPrompt
                : undefined;
        }
        messageQueue.push(formatMessageWithAttachments(message.content.text, message.content.attachments), {
            permissionMode: currentPermissionMode,
            model: currentModel,
            appendSystemPrompt: currentAppendSystemPrompt
        });
    });

    session.rpcHandlerManager.registerHandler('set-session-config', async (payload: unknown) => {
        if (!payload || typeof payload !== 'object') {
            throw new Error('Invalid session config payload');
        }
        const config = payload as { permissionMode?: unknown; modelMode?: unknown };

        if (config.permissionMode !== undefined) {
            const parsed = PermissionModeSchema.safeParse(config.permissionMode);
            if (!parsed.success || !isPermissionModeAllowedForFlavor(parsed.data, 'agy')) {
                throw new Error('Invalid permission mode');
            }
            currentPermissionMode = parsed.data as PermissionMode;
        }
        if (config.modelMode !== undefined) {
            if (typeof config.modelMode !== 'string' || !config.modelMode.trim()) {
                throw new Error('Invalid model mode');
            }
            currentModel = resolveModel(config.modelMode);
        }

        syncSessionMode();
        return {
            applied: {
                permissionMode: currentPermissionMode,
                modelMode: currentModel ?? 'auto'
            }
        };
    });

    try {
        await agyLoop({
            path: workingDirectory,
            startingMode,
            startedBy,
            messageQueue,
            session,
            api,
            permissionMode: currentPermissionMode,
            model: currentModel,
            resumeSessionId: opts.resumeSessionId,
            onModeChange: createModeChangeHandler(session),
            onSessionReady: (instance) => {
                sessionWrapperRef.current = instance;
                syncSessionMode();
            }
        });
    } catch (error) {
        lifecycle.markCrash(error);
        logger.debug('[agy] Loop error:', error);
    } finally {
        const localFailure = sessionWrapperRef.current?.localLaunchFailure;
        if (localFailure?.exitReason === 'exit') {
            lifecycle.setExitCode(1);
            lifecycle.setArchiveReason(`Local launch failed: ${localFailure.message.slice(0, 200)}`);
        }
        await lifecycle.cleanupAndExit();
    }
}
