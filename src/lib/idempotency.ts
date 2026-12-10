/* ============================================================
   Idempotency storage (v4.6) — D1 table + TTL prune
   ─────────────────────────────────────────────────────────────
   One row per consumed Idempotency-Key: the request fingerprint
   it was first used with, and the response to replay. Keys are
   scoped per caller (the middleware hashes user:key), so two
   accounts can never collide even with the same literal key.
   ============================================================ */

let tableReady = false

export async function ensureIdempotencyTable(db: D1Database): Promise<void> {
  if (tableReady) return
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key_hash     TEXT PRIMARY KEY,
      user_id      TEXT,
      endpoint     TEXT,
      request_hash TEXT NOT NULL,
      status       INTEGER NOT NULL,
      response     TEXT,
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at   TEXT
    )
  `).run()
  tableReady = true
}

/** Reset the lazy bootstrap flag (tests / fresh isolates). */
export function resetIdempotencyFlag(): void {
  tableReady = false
}

/** Cron helper: drop expired keys (called by the daily job). */
export async function pruneIdempotencyKeys(db: D1Database): Promise<number> {
  try {
    await ensureIdempotencyTable(db)
    const res = await db.prepare(
      `DELETE FROM idempotency_keys WHERE expires_at IS NOT NULL AND expires_at < datetime('now')`
    ).run()
    return res.meta?.changes ?? 0
  } catch {
    return 0
  }
}