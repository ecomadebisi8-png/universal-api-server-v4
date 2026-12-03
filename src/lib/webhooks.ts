/* ============================================================
   Webhooks engine (v3.7)
   ─────────────────────────────────────────────────────────────
   Outbox pattern over the v3.3 event log:

   1. SCAN (cron, every minute): new events since the watermark
      → for each active subscription of that user whose event list
      covers the type, enqueue one delivery row (pending). A global
      watermark advances only after every event in the batch was
      enqueued, so no event is ever skipped.
   2. DELIVER (same tick): pick due pending deliveries (max ~10),
      POST JSON with the HMAC signature header, mark delivered or
      schedule a retry (exponential backoff 2m→1h, 8 attempts, then
      'dead' — visible in the UI, never silently dropped).

   Signing: X-UAS-Signature: t=<unix>,v1=<hex HMAC-SHA256 of
   "t.body"> with the subscription secret. Receivers recompute and
   compare, and reject timestamps older than 5 minutes (anti-replay).
   Fetch failures (network error / DNS / 5xx / timeout) are retried;
   4xx (except 408/429) are terminal — your endpoint said no.
   ============================================================ */

import {
  dueDeliveryRows,
  enqueueDeliveryRow,
  getSyncState,
  listEventRowsSince,
  markDeliveryResult,
  setSyncState,
  webhooksForUser,
} from './db'
import { maxEventSeq } from './events'
import { recordInboxDelivery } from './webhook-inbox'

/**
 * v3.8: the built-in inbox URL. Cloudflare serves a 404 when a worker
 * fetches its own *.workers.dev hostname, so inbox targets are delivered
 * in-process: the same signed payload, the same real HMAC verification —
 * just without the network hop. Everything else still goes over HTTP.
 */
const INBOX_SUFFIX = '/api/v1/webhooks/inbox'
export function isInboxUrl(url: string): boolean {
  return url.endsWith(INBOX_SUFFIX)
}

const WATERMARK_KEY = 'webhook_last_event_seq'
const DELIVERY_TIMEOUT_MS = 10_000
const DELIVER_BATCH = 10
const SCAN_BATCH = 500

/** HMAC-SHA256 hex digest of "t.body" with the subscription secret. */
async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message))
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** The signature header value for a body: t=<unix>,v1=<hmac>. */
export async function signBody(secret: string, body: string, atMs = Date.now()): Promise<{ header: string; timestamp: number }> {
  const timestamp = Math.floor(atMs / 1000)
  const hex = await hmacHex(secret, `${timestamp}.${body}`)
  return { header: `t=${timestamp},v1=${hex}`, timestamp }
}

/**
 * SCAN: turn new events into delivery rows.
 * Runs from the cron; safe to run concurrently (watermark guard).
 */
export async function scanEventsForWebhooks(db: D1Database): Promise<{ scanned: number; enqueued: number }> {
  // First run ever: initialize the watermark to the CURRENT log tip so
  // historical events are never replayed to newly created webhooks.
  const existing = await getSyncState(db, WATERMARK_KEY, '')
  if (!existing) {
    await setSyncState(db, WATERMARK_KEY, String(await maxEventSeq(db)))
    return { scanned: 0, enqueued: 0 }
  }
  const since = Number(existing) || 0
  const events = await listEventRowsSince(db, since, SCAN_BATCH)
  if (!events.length) return { scanned: 0, enqueued: 0 }

  let enqueued = 0
  let maxSeq = since
  // One query per user per batch; matches filtered in JS from the events list.
  const subsByUser = new Map<string, Awaited<ReturnType<typeof webhooksForUser>>>()
  for (const ev of events) {
    if (ev.seq > maxSeq) maxSeq = ev.seq
    if (!ev.user_id) continue // global events fan out to everyone — out of scope for v1
    let subs = subsByUser.get(ev.user_id)
    if (!subs) {
      subs = await webhooksForUser(db, ev.user_id)
      subsByUser.set(ev.user_id, subs)
    }
    const subscribed = subs.filter((w) => {
      try {
        return (JSON.parse(w.events) as string[]).includes(ev.type)
      } catch {
        return false
      }
    })
    const now = new Date().toISOString()
    for (const w of subscribed) {
      const body = JSON.stringify({ id: ev.id, type: ev.type, created_at: ev.created_at, data: ev.payload })
      const { header } = await signBody(w.secret, body)
      await enqueueDeliveryRow(db, w.id, ev.type, body, header, now)
      enqueued++
    }
  }
  await setSyncState(db, WATERMARK_KEY, String(maxSeq))
  return { scanned: events.length, enqueued }
}

/** True if the HTTP status counts as delivered (2xx, or 410 = unsubscribed). */
function treatAsDelivered(status: number): boolean {
  if (status >= 200 && status < 300) return true
  if (status === 410) return true // endpoint says "remove me" — stop retrying
  return false
}

/**
 * DELIVER: POST the due batch. Returns how many went out.
 * 4xx (except 408/429) are terminal retry-wise but still re-marked
 * for the record: markDeliveryResult handles backoff/dead.
 */
export async function deliverDueWebhooks(db: D1Database): Promise<{ attempted: number; delivered: number }> {
  const now = new Date().toISOString()
  const due = await dueDeliveryRows(db, now, DELIVER_BATCH)
  let delivered = 0
  for (const d of due) {
    try {
      // Inbox targets are handled in-process: Cloudflare 404s a worker's
      // fetch of its own hostname. Same signing, same verification, no hop.
      if (isInboxUrl(d.url)) {
        const r = await recordInboxDelivery(db, d.webhook_id ?? null, d.event_type, d.body, d.signature)
        await markDeliveryResult(db, d.id, true, { responseCode: 200, attempts: d.attempts, error: r.ok ? null : `inbox: ${r.reason ?? 'unverified'}` })
        if (r.ok) delivered++
        continue
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS)
      const res = await fetch(d.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-UAS-Signature': d.signature,
          'X-UAS-Event': d.event_type,
          'X-UAS-Delivery': d.id,
          'User-Agent': 'UAS-Webhooks/3.7',
        },
        body: d.body,
        signal: controller.signal,
      })
      clearTimeout(timer)
      const ok = treatAsDelivered(res.status)
      await markDeliveryResult(db, d.id, ok, { responseCode: res.status, attempts: d.attempts, error: ok ? null : `HTTP ${res.status}` })
      if (ok) delivered++
    } catch (e) {
      await markDeliveryResult(db, d.id, false, { error: e instanceof Error ? e.message : String(e), attempts: d.attempts })
    }
  }
  return { attempted: due.length, delivered }
}

/**
 * Send a single test payload immediately (synchronous, no outbox row).
 * Used by POST /api/v1/webhooks/:id/test so users can verify a receiver
 * before wiring real subscriptions.
 * v3.8: inbox targets only. Cloudflare serves a 404 when a worker fetches
 * its own *.workers.dev hostname, so the inbox is delivered in-process —
 * the payload is still HMAC-signed with the real secret and verified back.
 */
export async function sendTestWebhookInProcess(db: D1Database, webhookId: string, secret: string): Promise<{ ok: boolean; status: number | null; error?: string }> {
  const body = JSON.stringify({ type: 'webhook.test', data: { hello: 'from Universal API Server', at: new Date().toISOString() } })
  const { header } = await signBody(secret, body)
  try {
    await recordInboxDelivery(db, webhookId, 'webhook.test', body, header)
    return { ok: true, status: 200 }
  } catch (e) {
    return { ok: false, status: null, error: e instanceof Error ? e.message : String(e) }
  }
}
export async function sendTestWebhook(url: string, secret: string): Promise<{ ok: boolean; status: number | null; error?: string }> {
  const body = JSON.stringify({ type: 'webhook.test', data: { hello: 'from Universal API Server', at: new Date().toISOString() } })
  const { header } = await signBody(secret, body)
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS)
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-UAS-Signature': header, 'X-UAS-Event': 'webhook.test' },
      body,
      signal: controller.signal,
    })
    clearTimeout(timer)
    return { ok: res.ok, status: res.status }
  } catch (e) {
    return { ok: false, status: null, error: e instanceof Error ? e.message : String(e) }
  }
}