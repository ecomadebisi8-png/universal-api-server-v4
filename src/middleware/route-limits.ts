/* ============================================================
   Per-route rate limits (v4.3) — the rare, expensive auth paths
   ─────────────────────────────────────────────────────────────
   The global middleware caps 100 req/min per IP. That is too coarse
   for paths that cost real money or real mail: register creates an
   account (and B2 bytes), forgot sends an email. This limiter is
   D1-first (not memory-first) because these routes are rare by
   definition — a handful of writes per hour is nothing, and only a
   global counter stops an attacker spreading hits across isolates.

   Login is deliberately NOT here: its protection is the v4.3 login
   lockout (5 failures per email, 15 minutes), which is already
   global and per-account rather than per-IP.

   Mounted per route in src/index.ts. Limits are env-tunable so a
   legitimate shared NAT (or a test suite) can be accommodated
   without touching code.
   ============================================================ */

import { hitRouteLimit } from '../lib/db'

const HOUR_MS = 60 * 60 * 1000

/** Fixed hourly bucket (no sliding-window races). */
function windowStart(now: number): number {
  return Math.floor(now / HOUR_MS) * HOUR_MS
}

function ipOf(c: any): string {
  return c.req.header('CF-Connecting-IP') ?? c.req.header('x-real-ip') ?? 'unknown'
}

/**
 * Returns a Hono middleware allowing `defaultLimit` hits per hour per IP on
 * `route`. A var named <ROUTE>_LIMIT_HOURLY overrides the default per
 * environment (so shared NATs / test suites can be accommodated without a
 * code change). Fail-open on D1 errors: a limiter outage must not take the
 * API down.
 */
export function routeLimit(route: string, defaultLimit: number) {
  return async (c: any, next: any) => {
    const now = Date.now()
    const ws = windowStart(now)
    const retryAfter = Math.ceil((ws + HOUR_MS - now) / 1000)
    const override = Number(c.env[`${route.toUpperCase()}_LIMIT_HOURLY`])
    const limit = Number.isFinite(override) && override >= 1 ? override : defaultLimit
    try {
      const count = await hitRouteLimit(c.env.DB, route, ipOf(c), ws)
      if (count > limit) {
        return c.json(
          {
            error: `Too many requests on ${route}. Try again later.`,
            code: 'route_rate_limited',
            route,
            retry_after_seconds: retryAfter,
          },
          429
        )
      }
    } catch {
      // D1 unavailable: allow the request (fail open, logged by observability)
    }
    await next()
  }
}