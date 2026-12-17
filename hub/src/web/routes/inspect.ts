import { Hono } from 'hono'
import { z } from 'zod'
import type { InspectBroker } from '../../inspect/inspectBroker'
import type { WebAppEnv } from '../middleware/auth'

const answerSchema = z.object({
    client: z.unknown().optional(),
    result: z.unknown().optional(),
    error: z.string().optional()
})

/** Where web clients answer an `inspect-request` they received over SSE. */
export function createInspectRoutes(inspect: InspectBroker): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.post('/inspect/:requestId', async (c) => {
        const parsed = answerSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body' }, 400)
        if (!inspect.answer(c.get('namespace'), c.req.param('requestId'), parsed.data)) {
            return c.json({ error: 'Unknown or expired request' }, 404)
        }
        return c.json({ ok: true })
    })
    return app
}
