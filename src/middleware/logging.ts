/* ============================================================
   Request logging middleware (v3.3 hotfix: sampled)
   ─────────────────────────────────────────────────────────────
   Problem (pre-3.3): one D1 INSERT for api_logs on EVERY request
   before the response returned - a second write path that
   saturated D1 under load. Fix: 100% of errors + security paths,
   20% sample of 2xx. Analytics stay representative; the write
   load drops ~5x.
   ============================================================ */

import { logRequest } from '../lib/db'

const SAMPLE_2XX = 0.2

/** Paths that are always logged regardless of status or sampling. */
const ALWAYS_LOG = new Set([
  '/api/v1/auth/register',
  '/api/v1/auth/login',
  '/api/v1/auth/refresh',
  '/api/v1/auth/change-password',
  '/api/v1/auth/logout-all',
])

export async function requestLogMiddleware(c: any, next: any) {
  await next()
  const status = c.res.status
  const path = c.req.path

  const shouldLog =
    status >= 400 || ALWAYS_LOG.has(path) || Math.random() < SAMPLE_2XX
  if (!shouldLog) return

  const ip = c.req.header('CF-Connecting-IP') ?? c.req.header('x-real-ip') ?? 'unknown'
  const method = c.req.method
  const user = c.get('user')
  const apiKey = c.get('apiKey')

  try {
    await logRequest(c.env.DB, path, method, ip, status, user?.sub, apiKey?.id)
  } catch {
    // Logging failures are non-fatal
  }
}
