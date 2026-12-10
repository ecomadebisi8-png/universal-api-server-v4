/* ============================================================
   Cloudflare Turnstile verification (v4.7)
   ─────────────────────────────────────────────────────────────
   Bot shield for the credential endpoints (register / login /
   forgot). The browser renders the Turnstile widget and hands the
   API a one-time token; we exchange it with Cloudflare:

     POST https://challenges.cloudflare.com/turnstile/v0/siteverify
          secret=<TURNSTILE_SECRET_KEY>  (a worker SECRET, never a var)
          response=<token>              (from the X-Turnstile-Token header)
          remoteip=<caller ip>          (optional, strengthens the check)

   Failure policy: an explicit `success:false` from Cloudflare is a
   rejection (real bot or replayed token). A NETWORK failure (the
   verify endpoint unreachable) fails OPEN, same house rule as the
   HIBP check — a vendor outage must not lock everyone out of login.
   Both behaviours are logged for audit.

   The whole feature is off unless: TURNSTILE_ENABLED != "false" AND a
   TURNSTILE_SECRET_KEY secret exists on the worker.
   ============================================================ */

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const TIMEOUT_MS = 5000

export interface TurnstileVerdict {
  ok: boolean
  /** false when the endpoint was unreachable and we failed open */
  softFail: boolean
  errorCodes: string[]
}

export function turnstileConfigured(env: {
  TURNSTILE_ENABLED?: string
  TURNSTILE_SECRET_KEY?: string
}): boolean {
  return env.TURNSTILE_ENABLED !== 'false' && !!env.TURNSTILE_SECRET_KEY
}

export async function verifyTurnstile(
  token: string,
  secret: string,
  remoteIp?: string
): Promise<TurnstileVerdict> {
  const form = new URLSearchParams()
  form.set('secret', secret)
  form.set('response', token)
  if (remoteIp) form.set('remoteip', remoteIp)
  try {
    const res = await fetch(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) {
      // Cloudflare-side 4xx/5xx: fail open, but mark it soft.
      return { ok: true, softFail: true, errorCodes: [`http_${res.status}`] }
    }
    const data = (await res.json()) as { success?: boolean; 'error-codes'?: string[] }
    return {
      ok: data.success === true,
      softFail: false,
      errorCodes: Array.isArray(data['error-codes']) ? data['error-codes'] : [],
    }
  } catch {
    // Network/timeout: fail open (same rule as HIBP) — availability wins.
    return { ok: true, softFail: true, errorCodes: ['network_error'] }
  }
}