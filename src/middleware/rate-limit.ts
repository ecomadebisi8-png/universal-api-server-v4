/* ============================================================
   Rate limiting middleware (v3.3 hotfix: memory-first)
   ─────────────────────────────────────────────────────────────
   Problem (pre-3.3): every request did a D1 upsert + read for the
   counter. Login bursts saturated D1 writes -> intermittent 500s.
   Fix: per-isolate in-memory counters carry normal traffic (zero
   D1 writes below the escalation threshold); once an isolate sees
   MEMORY_ESCALATE_AT hits in a window it confirms against the
   global D1 counter, so the 100/min cap stays true-global under
   abuse. D1 failure still fails open.
   ============================================================ */

const RATE_LIMIT_MAX = 100
const RATE_LIMIT_WINDOW_MS = 60 * 1000
const MEMORY_ESCALATE_AT = 25 // per-isolate memory count that triggers the D1 check
const WINDOW_KEEP = 5 * 60 * 1000 // keep rows for 5 minutes for cleanup

/** Per-isolate counters, keyed ip:windowStart. Isolates share nothing. */
const memCounts = new Map<string, { count: number }>()

/** Drop stale windows so the map can't grow unbounded. */
function sweepMemory(now: number) {
  const cutoff = now - WINDOW_KEEP
  for (const key of memCounts.keys()) {
    const ws = Number(key.split(':')[1])
    if (ws < cutoff) memCounts.delete(key)
  }
}

export function rateLimitMiddleware() {
  return async (c: any, next: any) => {
    const ip = c.req.header('CF-Connecting-IP') ?? c.req.header('x-real-ip') ?? 'unknown'
    const now = Date.now()
    const windowStart = Math.floor(now / RATE_LIMIT_WINDOW_MS) * RATE_LIMIT_WINDOW_MS
    const key = `${ip}:${windowStart}`

    let mem = memCounts.get(key)
    if (!mem) {
      if (memCounts.size > 5000) sweepMemory(now)
      mem = { count: 0 }
      memCounts.set(key, mem)
    }
    mem.count += 1

    const resetEpoch = Math.ceil((windowStart + RATE_LIMIT_WINDOW_MS) / 1000)
        const retryAfter = Math.ceil((windowStart + RATE_LIMIT_WINDOW_MS - now) / 1000)

        /** v4.6: expose the standard X-RateLimit-* headers on the way out.
                Kill switch: RATE_LIMIT_HEADERS=false removes them (the limiting
                itself still happens — only the informational headers go away). */
            const headersOn = c.env.RATE_LIMIT_HEADERS !== 'false'
            const setHeaders = (remaining: number) => {
              if (!headersOn) return
              c.header('X-RateLimit-Limit', String(RATE_LIMIT_MAX))
              c.header('X-RateLimit-Remaining', String(Math.max(0, remaining)))
              c.header('X-RateLimit-Reset', String(resetEpoch))
            }

        // Fast path: normal traffic, memory only, zero D1 writes
        if (mem.count < MEMORY_ESCALATE_AT) {
          await next()
          setHeaders(RATE_LIMIT_MAX - mem.count)
          return
        }

    // Escalation: near/over the per-isolate view of the cap - confirm globally
    let row: { count: number } | null = null
    try {
      row = await c.env.DB.prepare(
        `INSERT INTO rate_limits (ip, window_start, count) VALUES (?, ?, 1)
         ON CONFLICT(ip, window_start) DO UPDATE SET count = count + 1
         RETURNING count`
      ).bind(ip, windowStart).first() as { count: number } | null
    } catch {
      // First-ever use on a fresh DB: table may not exist yet -> create + retry once
      try {
        await c.env.DB.prepare(
          `CREATE TABLE IF NOT EXISTS rate_limits (
             ip           TEXT NOT NULL,
             window_start INTEGER NOT NULL,
             count        INTEGER NOT NULL DEFAULT 1,
             PRIMARY KEY (ip, window_start)
           )`
        ).run()
        row = await c.env.DB.prepare(
          `INSERT INTO rate_limits (ip, window_start, count) VALUES (?, ?, 1)
           ON CONFLICT(ip, window_start) DO UPDATE SET count = count + 1
           RETURNING count`
        ).bind(ip, windowStart).first() as { count: number } | null
      } catch {
        // D1 unavailable: fail open so requests still work
      }
    }

    if (row) {
          const count = row.count ?? 1
          if (count > RATE_LIMIT_MAX) {
            setHeaders(0)
            c.header('Retry-After', String(retryAfter))
            return c.json({ error: 'Too many requests', retry_after: retryAfter }, 429)
          }
          setHeaders(RATE_LIMIT_MAX - count)
      // Opportunistic cleanup of stale windows (~1% of escalated requests)
      if (Math.random() < 0.01) {
        try {
          await c.env.DB.prepare(`DELETE FROM rate_limits WHERE window_start < ?`)
            .bind(now - WINDOW_KEEP).run()
        } catch {
          // cleanup is best-effort
        }
      }
    }

    await next()
  }
}
