/* ============================================================
   AI usage quotas (v3.4)
   ─────────────────────────────────────────────────────────────
   Per-API-key daily budget, metered in D1 (ai_usage table).

   Why tokens and not neurons: Cloudflare returns token counts in
   `usage` for every run; neurons are a billing-side number that is
   NOT exposed per request. We meter tokens and enforce a daily
   budget sized to stay well inside the free 10k-neuron/day tier.

   Key classes (see src/lib/key-class.ts):
     owner   — the default key created at signup: biggest budget
     standard — keys the user creates themselves: smaller budget
   ============================================================ */

/** Daily token budgets (in+out), deliberately conservative. */
export const DAILY_TOKEN_BUDGET: Record<'owner' | 'standard', number> = {
  owner: 20_000, // ~8k-neuron-equivalent on mistral-7b-class models
  standard: 5_000, // ~2k-neuron-equivalent
}

export type QuotaVerdict =
  | { ok: true; remaining: number; used: number; budget: number; day: string }
  | { ok: false; remaining: 0; used: number; budget: number; day: string; retry_after_seconds: number }

function utcDay(d = new Date()): string {
  return d.toISOString().slice(0, 10)
}

/** Seconds until the next UTC midnight (quota reset). */
function secondsToReset(d = new Date()): number {
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0)
  return Math.max(60, Math.ceil((next - d.getTime()) / 1000))
}

export async function ensureAiUsageTable(db: D1Database) {
  await db.prepare(
    `CREATE TABLE IF NOT EXISTS ai_usage (
       key_id        TEXT NOT NULL,
       user_id       TEXT,
       day           TEXT NOT NULL,
       prompt_tokens INTEGER NOT NULL DEFAULT 0,
       output_tokens INTEGER NOT NULL DEFAULT 0,
       requests      INTEGER NOT NULL DEFAULT 0,
       updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
       PRIMARY KEY (key_id, day)
     )`
  ).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_ai_usage_user_day ON ai_usage(user_id, day)`).run()
}

/** Read a key's usage for today (creates nothing). */
export async function getDailyUsage(
  db: D1Database,
  keyId: string
): Promise<{ used: number; requests: number }> {
  const row = await db
    .prepare(
      `SELECT prompt_tokens, output_tokens, requests FROM ai_usage WHERE key_id = ? AND day = ?`
    )
    .bind(keyId, utcDay())
    .first<{ prompt_tokens: number; output_tokens: number; requests: number }>()
  return { used: (row?.prompt_tokens ?? 0) + (row?.output_tokens ?? 0), requests: row?.requests ?? 0 }
}

/** Check a key against its class budget. No writes. */
export async function checkQuota(
  db: D1Database,
  keyId: string,
  keyClass: 'owner' | 'standard'
): Promise<QuotaVerdict> {
  const budget = DAILY_TOKEN_BUDGET[keyClass] ?? DAILY_TOKEN_BUDGET.standard
  const day = utcDay()
  const { used } = await getDailyUsage(db, keyId)
  const remaining = Math.max(0, budget - used)
  if (remaining <= 0) {
    return { ok: false, remaining: 0, used, budget, day, retry_after_seconds: secondsToReset() }
  }
  return { ok: true, remaining, used, budget, day }
}

/**
 * Record usage after a successful run. Never throws (billing
 * must not break the response the user already paid for).
 */
export async function recordUsage(
  db: D1Database,
  keyId: string,
  userId: string | null,
  tokens: { prompt_tokens: number; completion_tokens: number }
) {
  try {
    await db
      .prepare(
        `INSERT INTO ai_usage (key_id, user_id, day, prompt_tokens, output_tokens, requests)
         VALUES (?, ?, ?, ?, ?, 1)
         ON CONFLICT(key_id, day) DO UPDATE SET
           prompt_tokens = prompt_tokens + excluded.prompt_tokens,
           output_tokens = output_tokens + excluded.output_tokens,
           requests = requests + 1,
           updated_at = datetime('now')`
      )
      .bind(keyId, userId, utcDay(), tokens.prompt_tokens, tokens.completion_tokens)
      .run()
  } catch {
    // Usage metering is best-effort; never fail the response over it
  }
}