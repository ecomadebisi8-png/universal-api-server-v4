/* ============================================================
   Idempotency-Key middleware (v4.6)
   ─────────────────────────────────────────────────────────────
   POST /create  is not naturally idempotent: a network retry can
   double-charge, double-insert, double-invite. This middleware
   gives clients the standard escape hatch:

   1. Client sends `Idempotency-Key: <unique>` on a POST.
   2. First use: the request runs, and we store key + request
      hash + response (status + body) for TTL_HOURS (24).
   3. Replay with the SAME key AND same body: the stored response
      is returned verbatim, tagged `Idempotent-Replay: true` —
      no second write happens.
   4. Same key, DIFFERENT body: 422 idempotency_key_reuse
      (that's a client bug — keys are meant to be single-intent).

   Storage is D1 (idempotency_keys). Writes fail open: if D1 is
   down the request still goes through — the key simply won't
   replay until D1 returns. Rows older than the TTL are pruned
   by the daily cron (pruneIdempotencyKeys).

   Mounted on the write-heavy routes only (items, webhooks, apps,
   rooms + room messages) — never on GET/DELETE, and never on
   streaming AI routes (their bodies can't be replayed safely).
   ============================================================ */

import { ensureIdempotencyTable } from '../lib/idempotency'
import { verifyJWT } from '../lib/jwt'

const TTL_HOURS = 24

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Who is this key scoped to? We can't use c.get('user') (app-level
 * middleware runs BEFORE route auth), but scoping by the raw JWT would
 * break replays every time the client refreshes its 15-minute token. So:
 *  - a Bearer token → resolve its `sub` (verifyJWT is CPU-only, no D1 read)
 *  - an API key → the key string itself is stable
 * The result is a stable per-ACCOUNT scope: the same literal key from two
 * accounts can never collide, and neither can one user's replay leak to
 * another — while a plain retry after a token refresh still replays.
 */
async function callerScope(c: any): Promise<string> {
  const auth = c.req.header('Authorization') ?? ''
  if (auth.startsWith('Bearer ')) {
    const payload = await verifyJWT(auth.slice(7), c.env.JWT_SECRET, 'access')
    if (payload?.sub) return `user:${payload.sub}`
    return `bearer:${await sha256Hex(auth)}` // invalid token: auth will reject it anyway
  }
  const key = c.req.header('X-API-Key') ?? ''
  if (key) return `key:${await sha256Hex(key)}`
  return 'anon'
}

export function idempotency() {
  return async (c: any, next: any) => {
    // Kill switch: IDEMPOTENCY_KEYS=false → the header is ignored entirely
    // and every POST behaves exactly as it did before v4.6.
    if (c.env.IDEMPOTENCY_KEYS === 'false') return next()
    if (c.req.method !== 'POST') return next()
    const key = c.req.header('Idempotency-Key') ?? c.req.header('idempotency-key')
    if (!key || key.length > 200) return next() // no key: the route behaves exactly as before

    await ensureIdempotencyTable(c.env.DB)
    const keyHash = await sha256Hex(`${await callerScope(c)}:${key}`)

    // Snapshot the body BEFORE the handler consumes it (the hash proves
    // the replay is the same intent).
    let bodyText = ''
    try {
      bodyText = await c.req.raw.clone().text()
    } catch {
      // no body: fine, the hash is of the empty string
    }
    const requestHash = await sha256Hex(bodyText)

    const existing = (await c.env.DB.prepare(
      `SELECT request_hash, status, response FROM idempotency_keys WHERE key_hash = ?`
    ).bind(keyHash).first()) as { request_hash: string; status: number; response: string } | null

    if (existing) {
      if (existing.request_hash !== requestHash) {
        return c.json(
          { error: 'This Idempotency-Key was already used with a different request body', code: 'idempotency_key_reuse' },
          422
        )
      }
      // Replay: the stored answer, byte-for-byte, flagged as a replay.
      c.header('Idempotent-Replay', 'true')
      try {
        return c.json(JSON.parse(existing.response || '{}'), existing.status ?? 200)
      } catch {
        return c.text(existing.response ?? '', existing.status ?? 200)
      }
    }

    await next()

    // Store the outcome so the NEXT identical request replays. Only 2xx/3xx
    // results are replayable — a 500 was a server fault, not a record of
    // the write, and replaying it would be lying.
    try {
      const res = c.res
      const status = res.status
      if (status < 500) {
        const text = await res.clone().text()
        const expiresAt = new Date(Date.now() + TTL_HOURS * 3600 * 1000).toISOString()
        await c.env.DB.prepare(
          `INSERT OR REPLACE INTO idempotency_keys (key_hash, user_id, endpoint, request_hash, status, response, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, datetime('now'), ?)`
        ).bind(
          keyHash,
          await callerScope(c),
          new URL(c.req.url).pathname,
          requestHash,
          status,
          text,
          expiresAt
        ).run()
      }
    } catch {
      // storing is best effort: a failed store only means no replay next time
    }
  }
}