/* ============================================================
   Auth routes (register, login, refresh, logout, me, OTP)
   ============================================================ */

import { Hono } from 'hono'
import type { Bindings, Variables } from '../types'
import {
  JWT_ACCESS_TTL_MS,
  JWT_REFRESH_TTL_MS,
  generateAccessToken,
  generateRefreshToken,
  verifyJWT,
} from '../lib/jwt'
import { hashPassword, verifyPassword } from '../lib/password'
import { generateOTP, hashApiKey, hashOtp } from '../lib/random'
import { isValidEmail, parseJson } from '../lib/request'
import {
  bumpOtpAttempts,
  bumpTokenVersion,
  clearLoginFailures,
  createUser,
  deleteAllUserRefreshTokens,
  deleteRefreshToken,
  deleteSessionRow,
  deleteUserCascade,
  ensureAuthTablesOnce,
  getUserByEmail,
  getUserById,
  getRefreshToken,
  getUsedRefreshTokenOwner,
  isLoginLocked,
  formatCountdown,
  lockRemainingSeconds,
  loginLockoutPolicy,
  isRefreshTokenReused,
  listSessionRows,
  logRequest,
  markOTPUsed,
  recordLoginFailure,
  recordUsedRefreshToken,
  sessionMatchesHash,
  storeOTP,
  storeRefreshToken,
  updateUserPassword,
  verifyOTP,
} from '../lib/db'
import { publishEvent } from '../lib/events'
import { createDefaultKeyForUser, getDefaultKeyPlain } from '../lib/default-key'
import { checkPasswordBreached, hibpEnabled } from '../lib/hibp'
import { emailDeliveryConfigured, otpEmailHtml, sendEmail, welcomeEmailHtml } from '../lib/email'
import { assertTokenFresh } from '../middleware/auth'
import {
  accountDeleteSchema,
  changePasswordSchema,
  forgotSchema,
  loginSchema,
  parseWith,
  registerSchema,
  resetSchema,
} from '../lib/validate'

/** Best-effort device label for a session row (browser UA, trimmed). */
function sessionLabel(c: any): string {
  const ua = String(c.req.header('User-Agent') ?? '').slice(0, 120)
  return ua || 'unknown device'
}

/**
 * v4.3.2: reject a password Pwned Passwords has already seen (k-anonymity
 * range query — the password never leaves the worker). Returns the 400
 * response to send, or null when the password is clean / the check is off
 * / the HIBP API is unreachable (fails open: an outage must not block
 * signups). Call sites fail fast — before any state change.
 */
async function rejectBreachedPassword(c: any, password: string) {
  if (!hibpEnabled(c.env)) return null
  const breach = await checkPasswordBreached(password)
  if (!breach.breached) return null
  return c.json(
    {
      error: `This password has appeared in a known data breach (seen ${breach.count.toLocaleString('en-US')} times). Please choose a different one.`,
      code: 'password_breached',
      breach_count: breach.count,
    },
    400
  )
}

const auth = new Hono<{ Bindings: Bindings; Variables: Variables }>()

auth.get('/', (c) => {
  return c.json({
    module: 'auth',
    version: 'v4.1',
    status: 'active',
    endpoints: [
      'POST /api/v1/auth/register',
      'POST /api/v1/auth/login',
      'POST /api/v1/auth/refresh',
      'POST /api/v1/auth/logout',
      'GET  /api/v1/auth/me',
      'POST /api/v1/auth/send-otp',
      'POST /api/v1/auth/verify-otp',
      'POST /api/v1/auth/forgot            (v4.1: start a password reset)',
      'POST /api/v1/auth/reset             (v4.1: finish a password reset)',
      'GET  /api/v1/auth/sessions          (v4.1: your live devices)',
      'DELETE /api/v1/auth/sessions/:id    (v4.1: sign out one device)',
      'POST /api/v1/auth/change-password',
      'DELETE /api/v1/auth/account         (v4.1: self-serve deletion)',
      'POST /api/v1/auth/logout-all',
    ],
  })
})

/* -- Register -- */
auth.post('/register', async (c) => {
  const parsed = await parseWith(await parseJson(c), registerSchema)
  if (!parsed.ok) return parsed.response
  const body = parsed.data

  // v4.3.2: breached-password check, before any state change (fail fast)
  const breached = await rejectBreachedPassword(c, body.password)
  if (breached) return breached

  await ensureAuthTablesOnce(c.env.DB)

  const existing = await getUserByEmail(c.env.DB, body.email)
  if (existing) {
    return c.json({ error: 'Email already registered' }, 409)
  }

  const passwordHash = await hashPassword(body.password)
  // v4.8.6: optional biodata at signup (name, age, bio, … — all optional)
  const profile = c.env.ACCOUNT_BIODATA_ENABLED === 'false' ? undefined : {
    display_name: body.display_name, age: body.age, bio: body.bio,
    location: body.location, occupation: body.occupation, phone: body.phone,
    website: body.website, birthday: body.birthday, pronouns: body.pronouns,
  }
  const userId = await createUser(c.env.DB, body.email, passwordHash, 'user', profile)

  const accessToken = await generateAccessToken({ sub: userId, email: body.email, role: 'user', pv: 0 }, c.env.JWT_SECRET)
  const refreshToken = await generateRefreshToken({ sub: userId, email: body.email }, c.env.JWT_SECRET)
  const refreshHash = await hashApiKey(refreshToken)
  const refreshExpires = new Date(Date.now() + JWT_REFRESH_TTL_MS).toISOString()
  await storeRefreshToken(c.env.DB, userId, refreshHash, refreshExpires, sessionLabel(c))
  await publishEvent(c.env.DB, userId, 'user.registered', { email_domain: body.email.split('@')[1] ?? '' })

  // v3.4: every account gets its owner-class default API key at signup
  const defaultKey = await createDefaultKeyForUser(c.env.DB, userId, c.env.JWT_SECRET)
  await publishEvent(c.env.DB, userId, 'api_key.created', { key_id: 'default', class: 'owner' })

  // v4.7.3: the welcome mail carries the default API key (the only moment the
  // full key is ever shown alongside the account), and only fires when Brevo
  // delivery is switched on — the module no-ops instantly when it isn't.
  if (emailDeliveryConfigured(c.env)) {
    const mail = await sendEmail(c.env, {
      to: body.email,
      subject: 'Welcome to Universal API Server — your account is ready',
      html: welcomeEmailHtml(body.email, defaultKey),
    })
    if (!mail.sent) console.warn('[register] welcome mail not sent:', mail.reason)
  }

  await logRequest(c.env.DB, '/api/v1/auth/register', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 201, userId)

  return c.json({
    status: 'created',
    user: { id: userId, email: body.email, role: 'user' },
    access_token: accessToken,
    refresh_token: refreshToken,
    default_api_key: defaultKey,
    expires_in: JWT_ACCESS_TTL_MS / 1000,
  }, 201)
})

/* -- Login -- */
auth.post('/login', async (c) => {
  const parsed = await parseWith(await parseJson(c), loginSchema)
  if (!parsed.ok) return parsed.response
  const body = parsed.data

  await ensureAuthTablesOnce(c.env.DB)

  const user = await getUserByEmail(c.env.DB, body.email)
  if (!user) {
    return c.json({ error: 'Invalid credentials' }, 401)
  }

  // v4.3.1: lockout policy is env-configurable (ENABLE_LOGIN_RATE_LIMIT,
  // MAX_LOGIN_ATTEMPTS, LOGIN_LOCKOUT_DURATION_SECONDS). The lock is checked
  // before the password comparison, so a locked email can't be probed, and
  // the remaining time always comes from the ORIGINAL locked_until timestamp
  // (attempts during a lock never extend it).
  const policy = loginLockoutPolicy(c.env)
  if (policy.enabled && (await isLoginLocked(c.env.DB, body.email))) {
    const remain = await lockRemainingSeconds(c.env.DB, body.email)
    return c.json(
      {
        error: `Too many failed attempts. Please try again in ${formatCountdown(remain)}.`,
        code: 'account_locked',
        retry_after_seconds: remain,
        retry_after_minutes: Math.ceil(remain / 60),
      },
      429
    )
  }

  const ok = await verifyPassword(body.password, user.password_hash)
  if (!ok) {
    if (policy.enabled) {
      const attempt = await recordLoginFailure(c.env.DB, body.email, policy)
      if (attempt.locked) {
        return c.json(
          {
            error: `Too many failed attempts. Please try again in ${formatCountdown(attempt.lockSeconds)}.`,
            code: 'account_locked',
            retry_after_seconds: attempt.lockSeconds,
            retry_after_minutes: Math.ceil(attempt.lockSeconds / 60),
          },
          429
        )
      }
      return c.json(
        { error: 'Invalid credentials', code: 'invalid_credentials', attempts_left: Math.max(0, policy.maxAttempts - attempt.failures) },
        401
      )
    }
    return c.json({ error: 'Invalid credentials', code: 'invalid_credentials' }, 401)
  }
  if (policy.enabled) await clearLoginFailures(c.env.DB, body.email)

  // v4.2: a suspended or banned account cannot log in at all (admins move
  // accounts between states and kill their sessions in the same action).
  const accountStatus = user.status ?? 'active'
  if (accountStatus !== 'active') {
    return c.json(
      {
        error: accountStatus === 'banned' ? 'This account is banned' : 'This account is suspended',
        code: `account_${accountStatus}`,
      },
      403
    )
  }

  const accessToken = await generateAccessToken({ sub: user.id, email: user.email, role: user.role, pv: user.token_version }, c.env.JWT_SECRET)
  const refreshToken = await generateRefreshToken({ sub: user.id, email: user.email }, c.env.JWT_SECRET)
  const refreshHash = await hashApiKey(refreshToken)
  const refreshExpires = new Date(Date.now() + JWT_REFRESH_TTL_MS).toISOString()
  await storeRefreshToken(c.env.DB, user.id, refreshHash, refreshExpires, sessionLabel(c))
  await publishEvent(c.env.DB, user.id, 'user.login', {})

  // v3.4: the default key is re-loaded on every login (decrypted per request)
  const defaultKey = await getDefaultKeyPlain(c.env.DB, user.id, c.env.JWT_SECRET)

  await logRequest(c.env.DB, '/api/v1/auth/login', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, user.id)

  return c.json({
    status: 'ok',
    user: { id: user.id, email: user.email, role: user.role },
    access_token: accessToken,
    refresh_token: refreshToken,
    default_api_key: defaultKey,
    expires_in: JWT_ACCESS_TTL_MS / 1000,
  })
})

/* -- Refresh (rotates the refresh token) -- */
auth.post('/refresh', async (c) => {
  const body = await parseJson<{ refresh_token?: string }>(c)
  if (!body?.refresh_token) {
    return c.json({ error: 'Refresh token required' }, 400)
  }

  const refreshHash = await hashApiKey(body.refresh_token)
  // v4.3: presenting an already-consumed refresh token means the family was
  // stolen (RTR reuse). Burn every session for that user: all refresh tokens
  // deleted + token version bumped, so even live access tokens die.
  if (await isRefreshTokenReused(c.env.DB, refreshHash)) {
    // The live row is already deleted (rotation), so the victim id comes from
    // the used-token record we wrote when the token was legitimately consumed.
    const victim = await getUsedRefreshTokenOwner(c.env.DB, refreshHash)
    if (victim) {
      await deleteAllUserRefreshTokens(c.env.DB, victim)
      await bumpTokenVersion(c.env.DB, victim)
      await logRequest(c.env.DB, '/api/v1/auth/refresh', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 401, victim)
    }
    return c.json(
      { error: 'Refresh token reuse detected: every session was signed out', code: 'refresh_reuse_detected' },
      401
    )
  }
  const row = await getRefreshToken(c.env.DB, refreshHash)
  if (!row) {
    return c.json({ error: 'Invalid or expired refresh token' }, 401)
  }

  const expiresAt = new Date(row.expires_at as string)
  if (expiresAt <= new Date()) {
    await deleteRefreshToken(c.env.DB, refreshHash)
    return c.json({ error: 'Refresh token expired' }, 401)
  }

  const user = await getUserById(c.env.DB, row.user_id as string)
  if (!user) {
    return c.json({ error: 'User not found' }, 401)
  }

  // Rotate refresh token: remember the consumed one so a replay is detectable
  await deleteRefreshToken(c.env.DB, refreshHash)
  await recordUsedRefreshToken(c.env.DB, refreshHash, row.user_id as string)
  const newRefreshToken = await generateRefreshToken({ sub: user.id, email: user.email }, c.env.JWT_SECRET)
  const newRefreshHash = await hashApiKey(newRefreshToken)
  const newRefreshExpires = new Date(Date.now() + JWT_REFRESH_TTL_MS).toISOString()
  await storeRefreshToken(c.env.DB, user.id, newRefreshHash, newRefreshExpires, sessionLabel(c))

  const accessToken = await generateAccessToken({ sub: user.id, email: user.email, role: user.role, pv: user.token_version }, c.env.JWT_SECRET)

  await logRequest(c.env.DB, '/api/v1/auth/refresh', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, user.id)

  return c.json({
    status: 'ok',
    access_token: accessToken,
    refresh_token: newRefreshToken,
    expires_in: JWT_ACCESS_TTL_MS / 1000,
  })
})

/* -- Logout -- */
auth.post('/logout', async (c) => {
  const body = await parseJson<{ refresh_token?: string }>(c)
  if (body?.refresh_token) {
    const refreshHash = await hashApiKey(body.refresh_token)
    await deleteRefreshToken(c.env.DB, refreshHash)
  }
  return c.json({ status: 'logged_out' })
})

/* -- Logout everywhere (all refresh tokens + every access token) -- */
auth.post('/logout-all', async (c) => {
  const authHeader = c.req.header('Authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401)
  }
  const payload = await verifyJWT(authHeader.slice(7), c.env.JWT_SECRET, 'access')
  if (!payload) {
    return c.json({ error: 'Invalid or expired token' }, 401)
  }
  const stale = await assertTokenFresh(c, payload)
  if (stale) return stale
  await deleteAllUserRefreshTokens(c.env.DB, payload.sub)
  // v4.1: bumping the token version kills the access tokens too, not just
  // the refresh tokens — otherwise the 15-minute windows survive a logout.
  await bumpTokenVersion(c.env.DB, payload.sub)
  await publishEvent(c.env.DB, payload.sub, 'user.logout_all', {})
  await logRequest(c.env.DB, '/api/v1/auth/logout-all', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, payload.sub)
  return c.json({ status: 'logged_out_everywhere' })
})

/* -- Change password (revokes all refresh tokens + all access tokens) -- */
auth.post('/change-password', async (c) => {
  const authHeader = c.req.header('Authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401)
  }
  const payload = await verifyJWT(authHeader.slice(7), c.env.JWT_SECRET, 'access')
  if (!payload) {
    return c.json({ error: 'Invalid or expired token' }, 401)
  }
  const stale = await assertTokenFresh(c, payload)
  if (stale) return stale

  const parsed = await parseWith(await parseJson(c), changePasswordSchema)
  if (!parsed.ok) return parsed.response
  const body = parsed.data

  // v4.3.2: breached-password check, before the current-password verification
  const breached = await rejectBreachedPassword(c, body.new_password)
  if (breached) return breached

  const user = await getUserById(c.env.DB, payload.sub)
  if (!user) {
    return c.json({ error: 'User not found' }, 401)
  }
  const ok = await verifyPassword(body.current_password, user.password_hash)
  if (!ok) {
    return c.json({ error: 'Current password is incorrect' }, 401)
  }

  const newHash = await hashPassword(body.new_password)
  await updateUserPassword(c.env.DB, user.id, newHash)
  await deleteAllUserRefreshTokens(c.env.DB, user.id)
  // v4.1: bumping the token version kills every access token minted before
  // the password changed (they were signed with the old session).
  await bumpTokenVersion(c.env.DB, user.id)
  await publishEvent(c.env.DB, user.id, 'user.password_changed', {})

  await logRequest(c.env.DB, '/api/v1/auth/change-password', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, user.id)
  return c.json({ status: 'password_changed', note: 'All sessions were signed out - log in again' })
})

/* -- Me (protected) -- */
auth.get('/me', async (c) => {
  const authHeader = c.req.header('Authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401)
  }

  const token = authHeader.slice(7)
  const payload = await verifyJWT(token, c.env.JWT_SECRET, 'access')
  if (!payload) {
    return c.json({ error: 'Invalid or expired token' }, 401)
  }
  const stale = await assertTokenFresh(c, payload)
  if (stale) return stale

  return c.json({
    status: 'ok',
    user: {
      id: payload.sub,
      email: payload.email,
      role: payload.role,
    },
  })
})

/* -- Send OTP -- */
auth.post('/send-otp', async (c) => {
  const body = await parseJson<{ email?: string }>(c)
  if (!body?.email) {
    return c.json({ error: 'Email required' }, 400)
  }
  if (!isValidEmail(body.email)) {
    return c.json({ error: 'Invalid email format' }, 400)
  }

  await ensureAuthTablesOnce(c.env.DB)

  // v4.3: resend cooldown — a fresh code may only be minted 60s after the
  // newest unused one, so the endpoint cannot be used as an email cannon.
  const newest = await c.env.DB.prepare(
    `SELECT created_at FROM otp_codes WHERE email = ? AND used = 0 AND purpose = 'login'
     ORDER BY created_at DESC LIMIT 1`
  ).bind(body.email).first<{ created_at: string }>()
  if (newest?.created_at) {
    const ageMs = Date.now() - new Date(newest.created_at.replace(' ', 'T') + 'Z').getTime()
    if (ageMs < 60_000) {
      const wait = Math.ceil((60_000 - ageMs) / 1000)
      return c.json(
        { error: 'Please wait before requesting another code', code: 'otp_resend_cooldown', retry_after_seconds: wait },
        429
      )
    }
  }

  const code = generateOTP()
  const codeHash = await hashOtp(body.email, code)
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
  await storeOTP(c.env.DB, body.email, codeHash, expiresAt)

  // v4.7: with Brevo delivery ON the code goes to the inbox and is NEVER
  // echoed. With it OFF (the default) the dev echo stays — same as before.
  let emailed = false
  if (emailDeliveryConfigured(c.env)) {
    const mail = await sendEmail(c.env, {
      to: body.email,
      subject: 'Your sign-in code',
      html: otpEmailHtml(code, 'login'),
    })
    emailed = mail.sent
    if (!mail.sent) console.warn('[send-otp] delivery failed, keeping dev echo:', mail.reason)
  }

  await logRequest(c.env.DB, '/api/v1/auth/send-otp', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200)

  const echoCode = !emailed && (c.env.DEV_OTP_ECHO === 'true' || c.env.ENVIRONMENT !== 'production')

  return c.json({
    status: 'otp_sent',
    email: body.email,
    ...(echoCode ? { otp_code: code } : {}),
    expires_in: 600,
    note: emailed
      ? 'Code sent to your inbox. It expires in 10 minutes.'
      : (echoCode
          ? 'Dev mode: code echoed in response. Hook up an email provider before production use.'
          : 'Code delivered out-of-band. It expires in 10 minutes.'),
  })
})

/* -- Verify OTP -- */
auth.post('/verify-otp', async (c) => {
  const body = await parseJson<{ email?: string; code?: string }>(c)
  if (!body?.email || !body.code) {
    return c.json({ error: 'Email and code required' }, 400)
  }

  await ensureAuthTablesOnce(c.env.DB)

  const otp = await verifyOTP(c.env.DB, body.email, await hashOtp(body.email, body.code))
  if (!otp) {
    // Brute-force guard: count the attempt, the code dies after 5 tries
    await bumpOtpAttempts(c.env.DB, body.email)
    return c.json({ error: 'Invalid or expired OTP' }, 401)
  }

  const expiresAt = new Date(otp.expires_at as string)
  if (expiresAt <= new Date()) {
    return c.json({ error: 'OTP expired' }, 401)
  }

  await markOTPUsed(c.env.DB, otp.id as string)

  const user = await getUserByEmail(c.env.DB, body.email)
  if (!user) {
    return c.json({ error: 'User not found' }, 401)
  }

  const accessToken = await generateAccessToken({ sub: user.id, email: user.email, role: user.role, pv: user.token_version }, c.env.JWT_SECRET)
  const refreshToken = await generateRefreshToken({ sub: user.id, email: user.email }, c.env.JWT_SECRET)
  const refreshHash = await hashApiKey(refreshToken)
  const refreshExpires = new Date(Date.now() + JWT_REFRESH_TTL_MS).toISOString()
  await storeRefreshToken(c.env.DB, user.id, refreshHash, refreshExpires, sessionLabel(c))

  // v3.4: OTP login is a login path too — the default key comes along
  const defaultKey = await getDefaultKeyPlain(c.env.DB, user.id, c.env.JWT_SECRET)

  await logRequest(c.env.DB, '/api/v1/auth/verify-otp', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, user.id)

  return c.json({
    status: 'ok',
    user: { id: user.id, email: user.email, role: user.role },
    access_token: accessToken,
    refresh_token: refreshToken,
    default_api_key: defaultKey,
    expires_in: JWT_ACCESS_TTL_MS / 1000,
  })
})

/* -- Forgot password: start a reset (v4.1) -- */
auth.post('/forgot', async (c) => {
  const parsed = await parseWith(await parseJson(c), forgotSchema)
  if (!parsed.ok) return parsed.response
  const email = parsed.data.email

  await ensureAuthTablesOnce(c.env.DB)

  // Same status either way: this route must never reveal whether an
  // email has an account (no user enumeration).
  const generic = { status: 'reset_code_sent', message: 'If an account exists, a reset code is on its way.' }

  const user = await getUserByEmail(c.env.DB, email)
  if (!user) {
    await logRequest(c.env.DB, '/api/v1/auth/forgot', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200)
    return c.json(generic)
  }

  const code = generateOTP()
  const codeHash = await hashOtp(email, code)
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
  // purpose 'reset' keeps these codes apart from login OTPs
  await storeOTP(c.env.DB, email, codeHash, expiresAt, 'reset')
  await logRequest(c.env.DB, '/api/v1/auth/forgot', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, user.id)

  // v4.7: real delivery when configured; the dev echo is suppressed then.
  let emailed = false
  if (emailDeliveryConfigured(c.env)) {
    const mail = await sendEmail(c.env, {
      to: email,
      subject: 'Your password reset code',
      html: otpEmailHtml(code, 'reset'),
    })
    emailed = mail.sent
    if (!mail.sent) console.warn('[forgot] delivery failed, keeping dev echo:', mail.reason)
  }

  const echoCode = !emailed && (c.env.DEV_OTP_ECHO === 'true' || c.env.ENVIRONMENT !== 'production')
  return c.json({
    ...generic,
    ...(echoCode ? { otp_code: code, note: 'Dev mode: code echoed in response. Wire email delivery before production use.' } : {}),
  })
})

/* -- Reset password: finish a reset (v4.1) -- */
auth.post('/reset', async (c) => {
  const parsed = await parseWith(await parseJson(c), resetSchema)
  if (!parsed.ok) return parsed.response
  const { email, code, new_password } = parsed.data

  // v4.3.2: breached-password check BEFORE the OTP is consumed, so a rejected
  // reset leaves the code valid for the retry with a better password.
  const breached = await rejectBreachedPassword(c, new_password)
  if (breached) return breached

  await ensureAuthTablesOnce(c.env.DB)

  const otp = await verifyOTP(c.env.DB, email, await hashOtp(email, code), 'reset')
  if (!otp) {
    await bumpOtpAttempts(c.env.DB, email)
    return c.json({ error: 'Invalid or expired reset code' }, 401)
  }
  const expiresAt = new Date(otp.expires_at as string)
  if (expiresAt <= new Date()) {
    return c.json({ error: 'Reset code expired' }, 401)
  }
  await markOTPUsed(c.env.DB, otp.id as string)

  const user = await getUserByEmail(c.env.DB, email)
  if (!user) {
    return c.json({ error: 'Invalid or expired reset code' }, 401)
  }

  const newHash = await hashPassword(new_password)
  await updateUserPassword(c.env.DB, user.id, newHash)
  // A reset is a full re-login: every session dies, refresh and access alike.
  await deleteAllUserRefreshTokens(c.env.DB, user.id)
  await bumpTokenVersion(c.env.DB, user.id)
  await publishEvent(c.env.DB, user.id, 'user.password_reset', {})
  await logRequest(c.env.DB, '/api/v1/auth/reset', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, user.id)

  return c.json({
    status: 'password_reset',
    note: 'All sessions were signed out. Log in with the new password.',
  })
})

/* -- Sessions: your live devices (v4.1) -- */
auth.get('/sessions', async (c) => {
  const authHeader = c.req.header('Authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401)
  }
  const payload = await verifyJWT(authHeader.slice(7), c.env.JWT_SECRET, 'access')
  if (!payload) {
    return c.json({ error: 'Invalid or expired token' }, 401)
  }
  const stale = await assertTokenFresh(c, payload)
  if (stale) return stale

  await ensureAuthTablesOnce(c.env.DB)
  const rows = await listSessionRows(c.env.DB, payload.sub)

  // The client may hand its current refresh token so the list can flag
  // which row is the caller (we compare hashes, never expose one).
  const currentToken = c.req.query('refresh_token') ?? ''
  const sessions = []
  for (const row of rows) {
    const isCurrent = currentToken
      ? await sessionMatchesHash(c.env.DB, row.id, payload.sub, await hashApiKey(currentToken))
      : false
    sessions.push({ id: row.id, label: row.label, created_at: row.created_at, expires_at: row.expires_at, current: isCurrent })
  }
  return c.json({ status: 'ok', sessions, count: sessions.length })
})

/* -- Sign out one device (v4.1) -- */
auth.delete('/sessions/:id', async (c) => {
  const authHeader = c.req.header('Authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401)
  }
  const payload = await verifyJWT(authHeader.slice(7), c.env.JWT_SECRET, 'access')
  if (!payload) {
    return c.json({ error: 'Invalid or expired token' }, 401)
  }
  const stale = await assertTokenFresh(c, payload)
  if (stale) return stale

  const removed = await deleteSessionRow(c.env.DB, c.req.param('id'), payload.sub)
  if (!removed) {
    return c.json({ error: 'Session not found' }, 404)
  }
  await logRequest(c.env.DB, '/api/v1/auth/sessions/:id', 'DELETE', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, payload.sub)
  return c.json({ status: 'session_revoked', id: c.req.param('id') })
})

/* -- Self-serve account deletion (v4.1) -- */
auth.delete('/account', async (c) => {
  const authHeader = c.req.header('Authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401)
  }
  const payload = await verifyJWT(authHeader.slice(7), c.env.JWT_SECRET, 'access')
  if (!payload) {
    return c.json({ error: 'Invalid or expired token' }, 401)
  }
  const stale = await assertTokenFresh(c, payload)
  if (stale) return stale

  const parsed = await parseWith(await parseJson(c), accountDeleteSchema)
  if (!parsed.ok) return parsed.response

  const user = await getUserById(c.env.DB, payload.sub)
  if (!user) {
    return c.json({ error: 'User not found' }, 404)
  }
  const ok = await verifyPassword(parsed.data.password, user.password_hash)
  if (!ok) {
    return c.json({ error: 'Password is incorrect' }, 401)
  }
  // An owner deleting their own account would lock everyone out of admin.
  const owners = (c.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e: string) => e.trim().toLowerCase())
    .filter(Boolean)
  if (owners.includes(user.email.toLowerCase())) {
    return c.json(
      { error: 'Owner accounts cannot self-delete: that would lock the server out of admin. Ask another owner, or change ADMIN_EMAILS first.', code: 'owner_cannot_delete' },
      409
    )
  }

  const counts = await deleteUserCascade(c.env.DB, user.id, user.email)
  await logRequest(c.env.DB, '/api/v1/auth/account', 'DELETE', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, user.id)

  return c.json({
    status: 'account_deleted',
    removed: counts,
    note: 'Your account, keys, sessions, conversations, webhooks and admin grants are erased.',
  })
})

export default auth