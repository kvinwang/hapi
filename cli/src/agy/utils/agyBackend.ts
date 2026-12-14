import { AcpSdkBackend } from '@/agent/backends/acp';

export function createAgyBackend(): AcpSdkBackend {
    return new AcpSdkBackend({
        command: 'agy',
        args: ['acp'],
        env: Object.fromEntries(
            Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
        ),
        buildSessionMeta: ({ rules }) => rules?.trim()
            ? { antigravity: { systemPrompt: { append: rules.trim() } } }
            : {}
    });
}
