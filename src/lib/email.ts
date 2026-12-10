/* ============================================================
   Transactional email via Brevo (v4.7)
   ─────────────────────────────────────────────────────────────
   Real delivery for the codes that used to be dev-echoed: the
   login OTP, the reset OTP, and a welcome mail on register.

   The switchboard:
     EMAIL_DELIVERY_ENABLED = "true"   → send real email, NEVER echo
                                         the code in the response
     anything else (default)            → dev echo stays on, nothing
                                         is sent (the pre-v4.7 flow)

   Delivery is best-effort from the caller's perspective: a Brevo
   outage (or an unset API key while the flag is on) falls back to
   the dev echo so login/reset flows keep working locally — and the
   fallback is loud in the logs. Never silently swallow.

   Keys (worker SECRETS, never vars):
     BREVO_API_KEY        xkeysib-… from brevo.com
     BREVO_SENDER_EMAIL   a verified sender in that Brevo account
     BREVO_SENDER_NAME    display name (optional)
   ============================================================ */

const BREVO_URL = 'https://api.brevo.com/v3/smtp/email'
const TIMEOUT_MS = 8000

export interface EnvEmail {
  EMAIL_DELIVERY_ENABLED?: string
  BREVO_API_KEY?: string
  BREVO_SENDER_EMAIL?: string
  BREVO_SENDER_NAME?: string
}

/** Real delivery is on only when the flag is on AND a key exists. */
export function emailDeliveryConfigured(env: EnvEmail): boolean {
  return env.EMAIL_DELIVERY_ENABLED === 'true' && !!env.BREVO_API_KEY && !!env.BREVO_SENDER_EMAIL
}

export interface EmailResult {
  sent: boolean
  /** why nothing was sent (flag off / no key / upstream error) */
  reason?: string
  messageId?: string
}

/** Send one transactional email. Never throws. */
export async function sendEmail(
  env: EnvEmail,
  mail: { to: string; subject: string; html: string; text?: string }
): Promise<EmailResult> {
  if (!emailDeliveryConfigured(env)) {
    return { sent: false, reason: 'email_delivery_disabled' }
  }
  try {
    const payload = {
      sender: { email: env.BREVO_SENDER_EMAIL, name: env.BREVO_SENDER_NAME || 'Universal API Server' },
      to: [{ email: mail.to }],
      subject: mail.subject,
      htmlContent: mail.html,
      textContent: mail.text ?? mail.html.replace(/<[^>]+>/g, ''),
    }
    const res = await fetch(BREVO_URL, {
      method: 'POST',
      headers: {
        'api-key': env.BREVO_API_KEY as string,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      console.error('[email] Brevo rejected the send:', res.status, body.slice(0, 300))
      return { sent: false, reason: `brevo_${res.status}` }
    }
    const data = (await res.json().catch(() => ({}))) as { messageId?: string }
    return { sent: true, messageId: data.messageId }
  } catch (e) {
    console.error('[email] Brevo unreachable:', e instanceof Error ? e.message : String(e))
    return { sent: false, reason: 'network_error' }
  }
}

/** The login / reset OTP body. Same code the dev echo shows. */
export function otpEmailHtml(code: string, purpose: 'login' | 'reset', minutes = 10): string {
  const what = purpose === 'reset' ? 'reset your password' : 'sign in'
  return `
<div style="font-family:Inter,Arial,sans-serif;max-width:480px;margin:0 auto">
  <h2 style="margin:0 0 8px">Your Universal API Server code</h2>
  <p style="margin:0 0 16px;color:#444">Use this code to ${what}:</p>
  <div style="font-size:32px;font-weight:700;letter-spacing:6px;padding:16px 0">${code}</div>
  <p style="margin:0;color:#777;font-size:13px">The code expires in ${minutes} minutes. If you didn't request it, ignore this email.</p>
</div>`.trim()
}

/** The welcome mail for a freshly registered account. */
export function welcomeEmailHtml(email: string): string {
  return `
<div style="font-family:Inter,Arial,sans-serif;max-width:480px;margin:0 auto">
  <h2 style="margin:0 0 8px">Welcome to Universal API Server</h2>
  <p style="margin:0 0 12px;color:#444">Your account <strong>${email}</strong> is ready.</p>
  <p style="margin:0;color:#777;font-size:13px">You now have an API key, the AI playground, and the realtime rooms. Reply to this mail anytime.</p>
</div>`.trim()
}