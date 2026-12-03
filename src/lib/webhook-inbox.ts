/* ============================================================
   Webhook test inbox (v3.8) — the built-in receiver.
   Any webhook can point at /api/v1/webhooks/inbox: the worker
   itself answers 200, so you can watch real signed deliveries
   land WITHOUT any external service. The worker knows the
   subscription secret, so it verifies the HMAC for real and
   stores the verified row in webhook_inbox for the UI to show.
   ============================================================ */

import { createInboxTable, insertInboxRow, webhookByIdAny } from './db'

/** Verify "t.unix,v1.hex" over the exact raw body, 5-min anti-replay. */
export async function verifySignature(secret: string, header: string, body: string): Promise<{ ok: boolean; reason?: string }> {
  const m = String(header ?? '').match(/^t=(\d+),v1=([0-9a-f]+)$/)
  if (!m) return { ok: false, reason: 'malformed' }
  const ts = Number(m[1])
  if (Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) return { ok: false, reason: 'stale timestamp' }
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${ts}.${body}`))
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
  return hex === m[2] ? { ok: true } : { ok: false, reason: 'digest mismatch' }
}

export async function ensureInboxTable(db: D1Database) {
  await createInboxTable(db)
}

/**
 * The receiver itself: verify + record one delivered payload.
 * Returns 200 either way (a rejecting receiver would only feed
 * the retry machinery); the row records whether the signature
 * verified, which is what the UI shows.
 */
export async function recordInboxDelivery(
  db: D1Database,
  webhookId: string | null,
  eventType: string,
  body: string,
  signature: string | null,
): Promise<{ ok: boolean; reason?: string }> {
  let verified = false
  let reason: string | undefined

  if (webhookId) {
    const wh = await webhookByIdAny(db, webhookId)
    if (wh) {
      if (signature) {
        const v = await verifySignature(wh.secret, signature, body)
        verified = v.ok
        reason = v.reason
      } else reason = 'no signature header'
    } else reason = 'unknown webhook'
  } else reason = 'no delivery id'

  await insertInboxRow(db, webhookId, eventType, body, signature, verified, reason ?? null)
  return { ok: verified, reason }
}