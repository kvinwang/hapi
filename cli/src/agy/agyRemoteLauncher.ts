import React from 'react';
import { logger } from '@/ui/logger';
import { buildHapiMcpBridge } from '@/codex/utils/buildHapiMcpBridge';
import { convertAgentMessage } from '@/agent/messageConverter';
import { AcpPermissionHandler } from '@/agent/acpPermissionHandler';
import type { AgentMessage, McpServerStdio } from '@/agent/types';
import { RemoteLauncherBase, type RemoteLauncherDisplayContext, type RemoteLauncherExitReason } from '@/modules/common/remote/RemoteLauncherBase';
import { GrokDisplay } from '@/ui/ink/GrokDisplay';
import type { AgySession } from './session';
import { toAgyMode, type AgyMode, type PermissionMode } from './types';
import { createAgyBackend } from './utils/agyBackend';

class AgyRemoteLauncher extends RemoteLauncherBase {
    private readonly session: AgySession;
    private backend: ReturnType<typeof createAgyBackend> | null = null;
    private permissionHandler: AcpPermissionHandler | null = null;
    private happyServer: { stop: () => void } | null = null;
    private abortController = new AbortController();
    private acpSessionId: string | null = null;
    private appliedMode: string | null = null;
    private appliedModel: string | null = null;
    private displayedModel: string | null = null;

    constructor(session: AgySession) {
        super(process.env.DEBUG ? session.logPath : undefined);
        this.session = session;
    }

    public async launch(): Promise<RemoteLauncherExitReason> {
        return this.start({
            onExit: () => this.requestExit('exit', () => this.handleAbort()),
            onSwitchToLocal: () => this.requestExit('switch', () => this.handleAbort())
        });
    }

    protected createDisplay(context: RemoteLauncherDisplayContext): React.ReactElement {
        return React.createElement(GrokDisplay, { ...context, title: 'Antigravity' });
    }

    protected async runMainLoop(): Promise<void> {
        const session = this.session;
        const messageBuffer = this.messageBuffer;

        const { server: happyServer, mcpServers } = await buildHapiMcpBridge(session.client);
        this.happyServer = happyServer;
        const acpMcpServers = toAcpMcpServers(mcpServers);

        const backend = createAgyBackend();
        this.backend = backend;
        backend.onStderrError((error) => {
            logger.debug('[agy-remote] stderr error', error);
            session.sendSessionEvent({ type: 'message', message: error.message });
            messageBuffer.addMessage(error.message, 'status');
        });
        await backend.initialize();

        // New sessions are created lazily so the first message's system prompt can be attached.
        if (session.sessionId) {
            try {
                this.acpSessionId = await backend.loadSession({
                    sessionId: session.sessionId,
                    cwd: session.path,
                    mcpServers: acpMcpServers
                });
                this.syncModelMetadata();
            } catch (error) {
                logger.warn('[agy-remote] resume failed, starting new session', error);
                session.sendSessionEvent({ type: 'message', message: 'Antigravity resume failed; starting a new session.' });
            }
        }

        this.permissionHandler = new AcpPermissionHandler(
            session.client,
            backend,
            () => session.getPermissionMode() as PermissionMode | undefined,
            'Agy'
        );

        this.setupAbortHandlers(session.client.rpcHandlerManager, {
            onAbort: () => this.handleAbort(),
            onSwitch: () => this.requestExit('switch', () => this.handleAbort())
        });

        while (!this.shouldExit) {
            const batch = await session.queue.waitForMessagesAndGetAsString(this.abortController.signal);
            if (!batch) {
                if (this.abortController.signal.aborted && !this.shouldExit) {
                    continue;
                }
                break;
            }

            if (batch.message.trim() === '/clear' || !this.acpSessionId) {
                this.acpSessionId = await backend.newSession({
                    cwd: session.path,
                    mcpServers: acpMcpServers,
                    rules: batch.mode.appendSystemPrompt
                });
                this.appliedMode = null;
                this.appliedModel = null;
                session.onSessionFound(this.acpSessionId);
                this.syncModelMetadata();
                if (batch.message.trim() === '/clear') {
                    messageBuffer.addMessage('Context was reset', 'status');
                    session.sendSessionEvent({ type: 'message', message: 'Context was reset' });
                    continue;
                }
            }

            messageBuffer.addMessage(batch.message, 'user');
            await this.applyMode(this.acpSessionId, batch.mode);

            session.onThinkingChange(true);
            try {
                await backend.prompt(this.acpSessionId, [{ type: 'text', text: batch.message }], (message) => {
                    this.handleAgentMessage(message);
                });
            } catch (error) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                logger.warn('[agy-remote] prompt failed', { message: errorMessage });
                session.sendSessionEvent({ type: 'message', message: `Antigravity prompt failed: ${errorMessage}` });
                messageBuffer.addMessage(`Prompt failed: ${errorMessage}`, 'status');
            } finally {
                session.onThinkingChange(false);
                await this.permissionHandler?.cancelAll('Prompt finished');
                if (session.queue.size() === 0 && !this.shouldExit) {
                    session.sendSessionEvent({ type: 'ready' });
                }
            }
        }
    }

    protected async cleanup(): Promise<void> {
        this.clearAbortHandlers(this.session.client.rpcHandlerManager);
        await this.permissionHandler?.cancelAll('Session ended');
        this.permissionHandler = null;
        await this.backend?.disconnect();
        this.backend = null;
        this.happyServer?.stop();
        this.happyServer = null;
    }

    private async applyMode(sessionId: string, mode: AgyMode): Promise<void> {
        const backend = this.backend;
        if (!backend) {
            return;
        }
        const agyMode = toAgyMode(mode.permissionMode);
        if (agyMode !== this.appliedMode) {
            try {
                await backend.setMode(sessionId, agyMode);
                this.appliedMode = agyMode;
                this.messageBuffer.addMessage(`[MODE:${mode.permissionMode}]`, 'system');
            } catch (error) {
                logger.warn('[agy-remote] set_mode failed', { mode: agyMode, error });
            }
        }
        if (mode.model && mode.model !== this.appliedModel) {
            this.appliedModel = mode.model;
            try {
                await backend.setModel(sessionId, mode.model);
                this.syncModelMetadata();
            } catch (error) {
                const errMsg = error instanceof Error ? error.message : String(error);
                logger.warn('[agy-remote] set_model failed', { model: mode.model, error: errMsg });
                this.session.sendSessionEvent({ type: 'message', message: `Antigravity model switch failed: ${errMsg}` });
            }
        }
    }

    private syncModelMetadata(): void {
        const backend = this.backend;
        if (!backend) {
            return;
        }
        const currentId = backend.getCurrentModelId();
        const catalog = backend.getModelCatalog();
        const windowTokens = backend.getContextWindowTokens();
        if (currentId && currentId !== this.displayedModel) {
            this.displayedModel = currentId;
            this.messageBuffer.addMessage(`[MODEL:${currentId}]`, 'system');
        }
        this.session.client.updateMetadata((metadata) => ({
            ...metadata,
            ...(currentId ? { resolvedModel: currentId, resolvedModelProvider: 'agy', resolvedModelAt: Date.now() } : {}),
            ...(windowTokens ? { contextWindowTokens: windowTokens } : {}),
            ...(catalog.length > 0
                ? { agentModelCatalog: catalog.map(({ id, name, description, contextWindowTokens }) => ({ id, name, description, contextWindowTokens })) }
                : {})
        }));
    }

    private handleAgentMessage(message: AgentMessage): void {
        const converted = convertAgentMessage(message);
        if (converted) {
            this.session.sendCodexMessage(converted);
        }

        switch (message.type) {
            case 'text':
                this.messageBuffer.addMessage(message.text, 'assistant');
                break;
            case 'tool_call':
                this.messageBuffer.addMessage(`Tool call: ${message.name}`, 'tool');
                break;
            case 'tool_result':
                this.messageBuffer.addMessage('Tool result received', 'result');
                break;
            case 'plan':
                this.messageBuffer.addMessage('Plan updated', 'status');
                break;
            case 'error':
                this.messageBuffer.addMessage(message.message, 'status');
                break;
            case 'turn_complete':
                this.syncModelMetadata();
                this.messageBuffer.addMessage('Turn complete', 'status');
                break;
            default: {
                const _exhaustive: never = message;
                return _exhaustive;
            }
        }
    }

    private async handleAbort(): Promise<void> {
        if (this.backend && this.acpSessionId) {
            await this.backend.cancelPrompt(this.acpSessionId);
        }
        await this.permissionHandler?.cancelAll('User aborted');
        this.session.sendSessionEvent({ type: 'message', message: 'Session aborted' });
        this.session.queue.reset();
        this.session.onThinkingChange(false);
        this.abortController.abort();
        this.abortController = new AbortController();
        this.messageBuffer.addMessage('Turn aborted', 'status');
    }
}

function toAcpMcpServers(config: Record<string, { command: string; args: string[] }>): McpServerStdio[] {
    return Object.entries(config).map(([name, entry]) => ({
        name,
        command: entry.command,
        args: entry.args,
        env: []
    }));
}

export async function agyRemoteLauncher(session: AgySession): Promise<'switch' | 'exit'> {
    return new AgyRemoteLauncher(session).launch();
}
