/* ============================================================
   Transactional email via Brevo (v4.7)
   ─────────────────────────────────────────────────────────────
   Real delivery for the codes that used to be dev-echoed: the
   login OTP, the reset OTP, the welcome mail on register — which
   now also hands over the account's default API key, because a
   user who cannot see their key cannot use the server.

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

   Templates are table-free, inline-styled divs — safe across the
   mainstream clients (Gmail, Outlook, Apple Mail) without the old
   table gymnastics. Gradients live on a wrapper div; the code/key
   blocks use solid fills so they survive even aggressive clients.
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
      textContent: mail.text ?? mail.html.replace(/<[^>]+>/g, ' '),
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

/* -- shared chrome -------------------------------------------------- */

function shell(title: string, inner: string): string {
  return `
<div style="margin:0;padding:0;background:#f4f6fb">
  <div style="max-width:520px;margin:0 auto;padding:28px 16px 40px;font-family:Inter,'Segoe UI',Arial,sans-serif">
    <div style="background:linear-gradient(120deg,#0ea5e9,#6366f1);border-radius:14px 14px 0 0;padding:22px 26px">
      <div style="font-size:20px;font-weight:700;color:#ffffff;letter-spacing:.2px">Universal API Server</div>
      <div style="font-size:12px;color:rgba(255,255,255,.82);margin-top:3px">${title}</div>
    </div>
    <div style="background:#ffffff;border-radius:0 0 14px 14px;padding:26px;border:1px solid #e5e9f2;border-top:none">
      ${inner}
    </div>
    <div style="text-align:center;font-size:11px;color:#8a94a6;margin-top:16px;line-height:1.6">
      Sent automatically by your Universal API Server · you are receiving this because<br>
      someone used this address on the service.
    </div>
  </div>
</div>`.trim()
}

function codeBlock(code: string, caption: string): string {
  return `
<div style="margin:18px 0 6px">
  <div style="background:#0f172a;border-radius:12px;padding:18px 10px;text-align:center">
    <div style="font-size:11px;color:#7dd3fc;letter-spacing:2px;text-transform:uppercase;margin-bottom:8px">${caption}</div>
    <div style="font-family:'JetBrains Mono',ui-monospace,Menlo,Consolas,monospace;font-size:32px;font-weight:700;letter-spacing:7px;color:#ffffff">${code}</div>
  </div>
</div>`
}

function keyBlock(key: string): string {
  return `
<div style="margin:18px 0 6px">
  <div style="background:#f0fdf4;border:1px dashed #86efac;border-radius:12px;padding:14px 16px">
    <div style="font-size:11px;color:#15803d;letter-spacing:1.5px;text-transform:uppercase;margin-bottom:8px">Your default API key · owner class</div>
    <div style="font-family:'JetBrains Mono',ui-monospace,Menlo,Consolas,monospace;font-size:14px;font-weight:600;color:#14532d;word-break:break-all">${key}</div>
  </div>
  <div style="font-size:12px;color:#64748b;margin-top:8px;line-height:1.6">Keep it somewhere safe — this is the only time it is shown in full. It carries the largest daily AI budget; you can rotate it anytime from the console.</div>
</div>`
}

function footerNote(text: string): string {
  return `<p style="margin:14px 0 0;font-size:12px;color:#94a3b8;line-height:1.6">${text}</p>`
}

/* -- the three templates --------------------------------------------- */

/** The login / reset OTP body. Same code the dev echo shows. */
export function otpEmailHtml(code: string, purpose: 'login' | 'reset', minutes = 10): string {
  const what = purpose === 'reset'
    ? 'reset your password'
    : 'sign in to your account'
  const soon = purpose === 'reset'
    ? 'If this wasn\'t you, ignore this mail — your password stays untouched.'
    : 'If this wasn\'t you, someone may be trying to get in — consider changing your password.'
  return shell(
    purpose === 'reset' ? 'Password reset verification' : 'Sign-in verification',
    `
    <p style="margin:0 0 4px;font-size:15px;color:#334155">Use this code to <strong style="color:#0f172a">${what}</strong>:</p>
    ${codeBlock(code, `Expires in ${minutes} minutes`)}
    ${footerNote(soon)}
    `
  )
}

/** The welcome mail for a freshly registered account — carries the default key. */
export function welcomeEmailHtml(email: string, defaultApiKey?: string): string {
  return shell(
    'Welcome aboard',
    `
    <p style="margin:0 0 4px;font-size:15px;color:#334155">Your account <strong style="color:#0f172a">${email}</strong> is ready. Here is what you can do with it right now:</p>
    <ul style="margin:14px 0 0;padding:0 0 0 18px;color:#475569;font-size:14px;line-height:2">
      <li>Chat with the AI and keep every conversation, on any device</li>
      <li>Store your own data, apps and webhooks</li>
      <li>Create extra API keys with their own limits</li>
    </ul>
    ${defaultApiKey ? keyBlock(defaultApiKey) : ''}
    ${footerNote('The console, docs and every endpoint live behind this server — reply to this mail anytime.')}
    `
  )
}