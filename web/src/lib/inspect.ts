const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (body: string) => () => Promise<unknown>

/** Runs a script the owner sent with `hapi inspect` (remote debugging) and returns a JSON-safe answer. */
export async function runInspectScript(script: string): Promise<{ client: unknown; result?: unknown; error?: string }> {
    const client = {
        url: location.href,
        userAgent: navigator.userAgent,
        standalone: matchMedia('(display-mode: standalone)').matches,
        visibility: document.visibilityState,
        viewport: [innerWidth, innerHeight]
    }
    try {
        const result = await new AsyncFunction(script)()
        return { client, result: JSON.parse(JSON.stringify(result ?? null)) }
    } catch (error) {
        return { client, error: error instanceof Error ? error.stack ?? error.message : String(error) }
    }
}
