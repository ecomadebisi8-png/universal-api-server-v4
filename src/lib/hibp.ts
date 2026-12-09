/* ============================================================
   HIBP breached-password check (v4.3.2)
   ─────────────────────────────────────────────────────────────
   Before we accept a new password (register / change / reset) we
   ask Have I Been Pwned whether it already appears in known
   breach corpora — so a user can't set "password123" and get
   pwned by credential stuffing.

   k-anonymity model: we SHA-1 the password, send only the FIRST
   5 chars of the hash to api.pwnedpasswords.com, and look for
   the remaining suffix in the response. The password itself
   never leaves the worker, and Pwned Passwords can't reverse it.

   Fails OPEN by design: if the API is unreachable or slow
   (> TIMEOUT_MS), the check passes. A security vendor's outage
   must never block signups on our API.
   ============================================================ */

const RANGE_URL = 'https://api.pwnedpasswords.com/range/'
const TIMEOUT_MS = 3500

export interface BreachResult {
  /** true only when Pwned Passwords positively reported the hash */
  breached: boolean
  /** times the password appears in the corpus (0 = clean) */
  count: number
  /** false when the check could not run (network/timeout) — callers treat it as clean */
  checked: boolean
}

/** The var only ever DISABLES the check: anything but an explicit off keeps it on. */
export function hibpEnabled(env: { HIBP_CHECK_ENABLED?: string }): boolean {
  return !['false', '0', 'off', 'no'].includes((env.HIBP_CHECK_ENABLED ?? '').trim().toLowerCase())
}

/**
 * Query Pwned Passwords with the k-anonymity range API.
 * Returns { breached: false, checked: false } on any failure (fail open).
 */
export async function checkPasswordBreached(password: string): Promise<BreachResult> {
  try {
    const digest = await sha1Hex(password)
    const suffix = digest.slice(5)
    const res = await fetch(RANGE_URL + digest.slice(0, 5), {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) return { breached: false, count: 0, checked: false }
    const text = await res.text()
    // Response lines look like: "1E4C9B93F3F0682250B6CF8331B7EE68FD8:1"
    for (const line of text.split('\n')) {
      const [hashSuffix, countStr] = line.trim().split(':')
      if (hashSuffix?.toUpperCase() === suffix) {
        return { breached: true, count: Number(countStr) || 1, checked: true }
      }
    }
    return { breached: false, count: 0, checked: true }
  } catch {
    return { breached: false, count: 0, checked: false }
  }
}

async function sha1Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input)
  const digest = await crypto.subtle.digest('SHA-1', bytes)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()
}