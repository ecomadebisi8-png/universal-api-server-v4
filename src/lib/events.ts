/* ============================================================
   Event bus — append-only D1 log + in-isolate instant fan-out
   ─────────────────────────────────────────────────────────────
   Why a log: Workers isolates share NO memory (Cloudflare spreads
   requests across isolates), so a plain in-memory emitter can't
   reach subscribers living on another isolate. The D1 table is
   the source of truth; the in-isolate emitter below is the fast
   path that skips the 2s poll latency for subscribers colocated
   with the publisher.

   Visibility rule: user_id = NULL means a global event (every
   subscriber sees it); otherwise only that user (and API keys
   owned by that user) receive it.
   ============================================================ */

export type EventRow = {
  seq: number
  id: string
  type: string
  user_id: string | null
  actor: string
  payload: string
  created_at: string
  /** v3.5: app scope (NULL = personal/global event) */
  app_id?: string | null
}

export const EVENT_TYPES = [
  'user.registered',
  'user.login',
  'user.password_changed',
  'api_key.created',
  'api_key.revoked',
  'item.created',
  'item.deleted',
  'profile.avatar_updated',
  'profile.avatar_removed',
  'app.created',
  'app.deleted',
  'ai.conversation.created',
  'ai.conversation.deleted',
  'ai.message.created',
  'ai.memory.added',
  'webhook.created',
  'webhook.deleted',
] as const

export async function publishEvent(
  db: D1Database,
  userId: string | null,
  type: string,
  payload: Record<string, unknown> = {},
  actor: 'user' | 'api_key' | 'system' = 'user',
  appId: string | null = null
): Promise<number | null> {
  try {
    const row = await db
      .prepare(
        `INSERT INTO events (type, user_id, actor, payload, app_id)
         VALUES (?, ?, ?, ?, ?) RETURNING seq, id, created_at`
      )
      .bind(type, userId, actor, JSON.stringify(payload), appId)
      .first<{ seq: number; id: string; created_at: string }>()
    if (!row) return null
    notifyLocal({
      seq: row.seq,
      id: row.id,
      type,
      user_id: userId,
      actor,
      payload: JSON.stringify(payload),
      created_at: row.created_at,
      app_id: appId,
    })
    return row.seq
  } catch (e) {
    // Events are a side-channel: never break the primary request
    console.warn('[EVENTS] publish failed:', type, e instanceof Error ? e.message : String(e))
    return null
  }
}

export async function listEventsSince(
  db: D1Database,
  since: number,
  userId: string,
  limit = 100
): Promise<EventRow[]> {
  const { results } = await db
    .prepare(
      `SELECT seq, id, type, user_id, actor, payload, created_at
       FROM events WHERE seq > ? AND (user_id = ? OR user_id IS NULL)
       ORDER BY seq ASC LIMIT ?`
    )
    .bind(since, userId, limit)
    .all<EventRow>()
  return results ?? []
}

/** Highest seq currently in the log (SSE start cursor: "only newer"). */
export async function maxEventSeq(db: D1Database): Promise<number> {
  try {
    const row = await db.prepare(`SELECT MAX(seq) AS m FROM events`).first<{ m: number | null }>()
    return row?.m ?? 0
  } catch {
    return 0
  }
}

/* -- In-isolate subscribers (fast path only; D1 remains the truth) -- */

type Subscriber = (event: EventRow) => void
const localSubs = new Map<string, Set<Subscriber>>()

export function subscribeLocal(userId: string, cb: Subscriber) {
  let set = localSubs.get(userId)
  if (!set) {
    set = new Set()
    localSubs.set(userId, set)
  }
  set.add(cb)
}

export function unsubscribeLocal(userId: string, cb: Subscriber) {
  const set = localSubs.get(userId)
  if (!set) return
  set.delete(cb)
  if (set.size === 0) localSubs.delete(userId)
}

function notifyLocal(event: EventRow) {
  if (event.user_id === null) {
    for (const set of localSubs.values()) for (const cb of set) safeCall(cb, event)
    return
  }
  const set = localSubs.get(event.user_id)
  if (set) for (const cb of set) safeCall(cb, event)
}

function safeCall(cb: Subscriber, event: EventRow) {
  try {
    cb(event)
  } catch {
    // subscriber errors never touch the publisher's request
  }
}