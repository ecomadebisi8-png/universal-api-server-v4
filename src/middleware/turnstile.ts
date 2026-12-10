/* ============================================================
   Turnstile route guard (v4.7)
   ─────────────────────────────────────────────────────────────
   Mount on the credential endpoints that bots farm:

     POST /api/v1/auth/register
     POST /api/v1/auth/login
     POST /api/v1/auth/forgot

   The token travels in X-Turnstile-Token (a body field would need
   the stream consumed here; the console widget sets the header).

   Guards, in order:
     1. TURNSTILE_SECRET_KEY missing or TURNSTILE_ENABLED=false → pass
        (feature off: the API is usable exactly as before)
     2. no token header → 400 turnstile_required (the client forgot
        the widget; the answer tells it what to send)
     3. Cloudflare says no → 403 turnstile_failed
     4. network blip → pass (soft fail, logged)
   ============================================================ */

import { turnstileConfigured, verifyTurnstile } from '../lib/turnstile'

export function turnstileGuard() {
  return async (c: any, next: any) => {
    if (!turnstileConfigured(c.env)) return next()
    const token = c.req.header('X-Turnstile-Token') ?? ''
    if (!token) {
      return c.json(
        { error: 'Bot protection expected a token — send the widget result in X-Turnstile-Token', code: 'turnstile_required' },
        400
      )
    }
    const ip = c.req.header('CF-Connecting-IP') ?? c.req.header('x-real-ip') ?? ''
    const verdict = await verifyTurnstile(token, c.env.TURNSTILE_SECRET_KEY as string, ip || undefined)
    if (!verdict.ok) {
      return c.json(
        { error: 'Bot protection failed this attempt', code: 'turnstile_failed', errors: verdict.errorCodes },
        403
      )
    }
    if (verdict.softFail) {
      console.warn('[turnstile] soft-failed open:', verdict.errorCodes.join(','))
    }
    await next()
  }
}