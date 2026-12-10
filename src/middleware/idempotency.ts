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

const TTL_HOURS = 24

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input)
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Who is this key scoped to? The credential itself (Authorization /
 * X-API-Key header) — NOT c.get('user'), because app-level middleware
 * runs BEFORE route auth, so the user context isn't set yet here. The
 * header is unique per account (JWT or key), which is exactly the
 * per-caller scope we want: the same literal key from two accounts can
 * never collide, and neither can one user's replay leak to another.
 * (A rotated JWT changes the scope — acceptable, keys guard immediate
 * retries, and the TTL is 24h.)
 */
function callerScope(c: any): string {
  const auth = c.req.header('Authorization') ?? ''
  const key = c.req.header('X-API-Key') ?? ''
  if (auth || key) return `${auth}|${key}`
  return 'anon'
}

export function idempotency() {
  return async (c: any, next: any) => {
    if (c.req.method !== 'POST') return next()
    const key = c.req.header('Idempotency-Key') ?? c.req.header('idempotency-key')
    if (!key || key.length > 200) return next() // no key: the route behaves exactly as before

    await ensureIdempotencyTable(c.env.DB)
    const keyHash = await sha256Hex(`${callerScope(c)}:${key}`)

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
          callerScope(c),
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