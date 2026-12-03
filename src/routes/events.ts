/* ============================================================
   Real-time events module (v3.3)
   ─────────────────────────────────────────────────────────────
   GET /events              Server-Sent Events stream (auth).
                            Push something anywhere on this
                            account -> it appears here instantly.
   GET /events/history      JSON poll fallback (?since=&limit=)
   GET /sync/changes        Offline-first delta pull (?since=N)

   SSE details: cursor starts at MAX(seq) (only newer events),
   honours Last-Event-ID / ?since= to resume, polls D1 every 2s
   (the truth) with an in-isolate emitter as the fast path,
   heartbeats every 15s. Kill switch: REALTIME_ENABLED=false.
   ============================================================ */

import { Hono } from 'hono'
import type { Bindings, Variables } from '../types'
import { authOrApiKey } from '../middleware/auth'
import {
  listEventsSince,
  maxEventSeq,
  subscribeLocal,
  unsubscribeLocal,
  EVENT_TYPES,
} from '../lib/events'
import { ensureEventsTable } from '../lib/db'

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>()

app.use('*', authOrApiKey)

const POLL_MS = 2000
const HEARTBEAT_MS = 15000

function realtimeDisabled(c: any): boolean {
  return c.env.REALTIME_ENABLED === 'false'
}

/** Audience: the authenticated user, or the owner of the API key. */
function audienceId(c: any): string | null {
  return c.get('user')?.sub ?? c.get('apiKey')?.user_id ?? null
}

/* -- Module info -- */
app.get('/', (c) => {
  if (realtimeDisabled(c)) return c.json({ error: 'Realtime disabled', enabled: false }, 503)
  return c.json({
    status: 'ok',
    module: 'events',
    version: 'v3.3',
    enabled: true,
    endpoints: [
      'GET /api/v1/events (text/event-stream — live)',
      'GET /api/v1/events/history?since=0&limit=100 (JSON poll)',
      'GET /api/v1/sync/changes?since=N (offline-first delta pull)',
    ],
    event_types: EVENT_TYPES,
    notes: 'Cursor = event seq. user-scoped events go only to their owner; user_id=null events are global.',
  })
})

/* -- SSE live stream -- */
app.get('/events', async (c) => {
  if (realtimeDisabled(c)) return c.json({ error: 'Realtime disabled', enabled: false }, 503)

  const who = audienceId(c)
  if (!who) return c.json({ error: 'Unauthorized' }, 401)

  await ensureEventsTable(c.env.DB)

  const lastEventId = Number(c.req.header('Last-Event-ID') ?? c.req.query('since') ?? '')
  let cursor = Number.isFinite(lastEventId) && lastEventId > 0 ? lastEventId : await maxEventSeq(c.env.DB)

  const signal = c.req.raw.signal
  let cancelled = false

  const frame = (row: {
    seq: number
    id: string
    type: string
    payload: string
    created_at: string
    user_id?: string | null
  }) => `id: ${row.seq}\nevent: ${row.type}\ndata: ${row.payload}\n\n`

  const stream = new ReadableStream({
    start(controller) {
      let wakeResolve: (() => void) | null = null
      const wake = () => {
        const r = wakeResolve
        wakeResolve = null
        r?.()
      }
      const interruptibleSleep = (ms: number) =>
        new Promise<void>((resolve) => {
          wakeResolve = resolve
          setTimeout(() => {
            if (wakeResolve === resolve) wakeResolve = null
            resolve()
          }, ms)
        })

      subscribeLocal(who, wake)

      const close = () => {
        if (cancelled) return
        cancelled = true
        unsubscribeLocal(who, wake)
        try {
          controller.close()
        } catch {
          // already closed
        }
      }
      signal?.addEventListener('abort', close)

      const send = (chunk: string) => {
        if (cancelled) return
        try {
          controller.enqueue(new TextEncoder().encode(chunk))
        } catch {
          close()
        }
      }

      send(':ok\nretry: 3000\n\n')

      let idleMs = 0
      void (async () => {
        while (!cancelled && !signal?.aborted) {
          let rows: Awaited<ReturnType<typeof listEventsSince>> = []
          try {
            rows = await listEventsSince(c.env.DB, cursor, who, 100)
          } catch {
            // transient D1 error: keep the stream open, retry next tick
          }
          if (rows.length > 0) {
            for (const row of rows) send(frame(row))
            cursor = rows[rows.length - 1].seq
            idleMs = 0
            continue
          }
          idleMs += POLL_MS
          if (idleMs >= HEARTBEAT_MS) {
            send(': hb\n\n')
            idleMs = 0
          }
          await interruptibleSleep(POLL_MS)
        }
        close()
      })()
    },
    cancel() {
      cancelled = true
    },
  })

  c.header('Content-Type', 'text/event-stream')
  c.header('Cache-Control', 'no-store')
  c.header('Connection', 'keep-alive')
  c.header('X-Accel-Buffering', 'no')
  return c.body(stream)
})

/* -- JSON poll history (clients that can't hold a stream) -- */
app.get('/events/history', async (c) => {
  if (realtimeDisabled(c)) return c.json({ error: 'Realtime disabled', enabled: false }, 503)
  const who = audienceId(c)
  if (!who) return c.json({ error: 'Unauthorized' }, 401)

  const since = Math.max(0, Number(c.req.query('since') ?? '0') || 0)
  const limit = Math.min(500, Math.max(1, Number(c.req.query('limit') ?? '100') || 100))
  const rows = await listEventsSince(c.env.DB, since, who, limit)
  return c.json({
    events: rows,
    count: rows.length,
    cursor: rows.length ? rows[rows.length - 1].seq : since,
  })
})

/* -- Offline-first delta pull -- */
app.get('/sync/changes', async (c) => {
  if (realtimeDisabled(c)) return c.json({ error: 'Realtime disabled', enabled: false }, 503)
  const who = audienceId(c)
  if (!who) return c.json({ error: 'Unauthorized' }, 401)

  const since = Math.max(0, Number(c.req.query('since') ?? '0') || 0)
  const rows = await listEventsSince(c.env.DB, since, who, 500)
  return c.json({
    changes: rows,
    count: rows.length,
    cursor: rows.length ? rows[rows.length - 1].seq : since,
    server_time: new Date().toISOString(),
  })
})

export default app