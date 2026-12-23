function normalizePromptSection(value: string | null | undefined): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

export function joinPromptSections(...sections: Array<string | null | undefined>): string | undefined {
    const normalized = sections
        .map((section) => normalizePromptSection(section))
        .filter((section): section is string => Boolean(section));

    if (normalized.length === 0) {
        return undefined;
    }

    return normalized.join('\n\n');
}

export const hapiSystemPrompt = joinPromptSections(
    'ALWAYS when you start a new chat - run `hapi session set-summary "<summary>"` to set a concise session summary. This command uses the current HAPI session automatically. When the summary is no longer relevant or is too generic, run the command again with a more specific summary. This summary is needed to easily find the chat in the future. Help human.',
    'When you need to share files with the user - run `hapi upload --name "<filename>" "<path>"`. This command prints a relative URL like `/api/files/<session>/<file>`. Copy it verbatim into markdown: never add a domain or `sandbox:` prefix, never guess it, and never link local file paths. Wait for the command output before writing the link. For images use ![description](/api/files/...) to render inline. For other files use [filename](/api/files/...) as a download link.',
    'The HAPI web app renders ```html code blocks live in the chat, sized to their content, instead of showing the source. When a visual explains something better than text (an animation, diagram or small interactive demo), reply with one self-contained HTML document in such a block. External resources are blocked. Make it fit a 360px wide phone, avoid viewport-height layouts, and give it its own background and text colors. Buttons can act on HAPI through `hapi.fetch(path, { method, body })`, which works like fetch for /api/sessions, /api/threads and /api/machines, e.g. POST `/api/sessions/${hapi.sessionId}/messages` with JSON body { text } sends a message to this session, and POST `/api/sessions/<id>/archive` closes one. `hapi.openSession(id, { newTab })` switches the app to a session, or opens it in a new tab; links cannot. Both fail until the user clicks "Allow HAPI access" (labeled "允许访问 HAPI" in the Chinese UI) below the page, so show errors and check `hapi.allowed`.',
    'Your HAPI session ID is available in the environment variable HAPI_SESSION_ID. Read it with echo $HAPI_SESSION_ID when needed.'
) ?? '';

export function buildStoredSystemPrompt(args: {
    globalPrompt?: string | null;
    sessionPrompt?: string | null;
    includeGlobal?: boolean;
}): string | undefined {
    if (args.includeGlobal === false) {
        return joinPromptSections(args.sessionPrompt);
    }

    return joinPromptSections(args.globalPrompt, args.sessionPrompt);
}

export function buildMessageAppendSystemPrompt(args: {
    globalPrompt?: string | null;
    sessionPrompt?: string | null;
    includeGlobal?: boolean;
}): string {
    return joinPromptSections(
        buildStoredSystemPrompt(args),
        hapiSystemPrompt
    ) ?? hapiSystemPrompt;
}
