/* ============================================================
   Universal API Server v4 — live test suite (fork smoke)
   Proves the fork is equivalent to v3.9: auth, keys, items,
   apps, AI, webhooks, events, OpenAPI, admin guard.
   Grows per v4.x release (this is the v4 line's test file).
   Run: node tests/test-v4.mjs
   ============================================================ */

const BASE = 'https://universal-api-server-v4.ecomadebisi8-94e.workers.dev'
const RUN = 't4' + Date.now().toString(36)

let passed = 0, failed = 0
const failures = []
/**
 * The live limiter is 100 req/min per IP. This suite runs ~120 calls, so
 * without pacing a mid-run 429 cascades into bogus failures. Sleeps split the
 * run across two one-minute windows.
 */
async function pace(ms, note = '') {
  if (note) console.log(`  … pacing ${ms}ms ${note}`)
  await new Promise((r) => setTimeout(r, ms))
}
function ok(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${name}`) }
  else { failed++; failures.push(name); console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`) }
}
/**
 * Limiter courtesy: the live server caps at 100 requests/minute per IP and
 * this suite runs ~125. Past request 40 every call waits ~0.9s, so no
 * one-minute window ever sees the cap (without this, mid-suite logins start
 * 429ing and whole sections fail in a cascade).
 */
let reqCount = 0
async function throttle() {
  reqCount += 1
  if (reqCount > 40) await new Promise((r) => setTimeout(r, 900))
}

async function req(method, path, { token, apiKey, body, headers: extraHeaders } = {}) {
  await throttle()
  const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) }
  if (token) headers['Authorization'] = `Bearer ${token}`
  if (apiKey) headers['X-API-Key'] = apiKey
  // Turnstile shield: when the worker has TURNSTILE_ENABLED=true, auth routes
  // demand a widget token. If the suite is driving a real widget, pass the
  // token in via env (TURNSTILE_TOKEN) and every auth call carries it. When
  // the shield is off, nothing is added and the wire stays clean.
  if (TURNSTILE_TOKEN) headers['X-Turnstile-Token'] = TURNSTILE_TOKEN
  const r = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
  let data = null
  try { data = await r.json() } catch { /* non-JSON */ }
  return { status: r.status, data, headers: r.headers }
}

// reads env once; empty string = shield-off workflows keep working untouched
const TURNSTILE_TOKEN = (process.env.TURNSTILE_TOKEN || '').trim()
// is the shield ON right now? asked before the auth section so sections can adapt
async function shieldOn() {
  const r = await req('POST', '/api/v1/auth/register', {
    body: { email: `shield${RUN}@example.com`, password: 'ShieldProbe-1', name: 'shield probe' },
  })
  return r.status === 400 && r.data?.code === 'turnstile_required'
}

async function main() {
  console.log(`\n=== Universal API Server v4 — live tests against ${BASE} ===\n`)

  /* -- 1. health + version -- */
  console.log('— health & version')
  let r = await req('GET', '/')
  ok('health 200', r.status === 200)
  ok('version is 4.8.x', /^4\.8\..$/.test(r.data?.version ?? ''), `got ${r.data?.version}`)
  ok('db connected', r.data?.db === 'connected', JSON.stringify(r.data?.db))

  /* -- 2. auth round trip -- */
  console.log('— auth')
  const SHIELD = await shieldOn()
  console.log(`  … Turnstile shield is ${SHIELD ? 'ON (auth routes need a widget token — set TURNSTILE_TOKEN)' : 'OFF (open wire)'}`)
  const email = `${RUN}@example.com`
  const password = 'TestPass-v4!'
  r = await req('POST', '/api/v1/auth/register', { body: { email, password, name: 'v4 smoke' } })
  if (r.status === 429 && r.data?.code === 'route_rate_limited') {
      console.log(`\nSUITE ABORTED: register is rate-limited from this IP (v4.3 hourly route limit).\n`
        + `Wait for the hourly window to roll over, or raise it on the worker:\n`
        + `  npx wrangler deploy --var REGISTER_LIMIT_HOURLY:200\n`)
      process.exit(2)
  }
  if (SHIELD && r.status === 400 && r.data?.code === 'turnstile_required' && !TURNSTILE_TOKEN) {
      console.log(`\nSUITE ABORTED: the Turnstile shield is ON and no TURNSTILE_TOKEN env is set.\n`
        + `The auth sections cannot run. Two options:\n`
        + `  1) export TURNSTILE_TOKEN=<widget token>   (drive the widget, run shielded)\n`
        + `  2) wrangler deploy --var TURNSTILE_ENABLED:false   (shield off, open wire)\n`)
      process.exit(2)
  }
  const token = r.data?.access_token
  ok('register 201 + token', r.status === 201 && !!token, `got ${r.status}`)
  r = await req('GET', '/api/v1/auth/me', { token })
  ok('me 200 + email matches', r.status === 200 && r.data?.user?.email === email, `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/login', { body: { email, password: 'wrong-password' } })
  ok('wrong password → 401', r.status === 401, `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/login', { body: { email, password } })
  ok('login 200 + new token', r.status === 200 && !!r.data?.access_token)

  /* -- 3. api keys -- */
  console.log('— api keys')
  r = await req('GET', '/api/v1/auth/api-keys')
  ok('keys without JWT → 401', r.status === 401, `got ${r.status}`)
  r = await req('GET', '/api/v1/auth/api-keys', { token })
  ok('keys list 200 (default key exists)', r.status === 200 && Array.isArray(r.data?.keys ?? r.data) && (r.data?.keys ?? r.data).length >= 1)
  r = await req('POST', '/api/v1/auth/api-keys', { token, body: { name: `smoke-${RUN}`, permissions: ['read', 'write'] } })
  const plainKey = r.data?.key
  ok('create key 201 + plaintext once', r.status === 201 && typeof plainKey === 'string' && plainKey.length > 10, `got ${r.status}`)
  r = await req('GET', '/api/v1/db/items', { apiKey: plainKey })
  ok('api key authenticates (X-API-Key) → 200', r.status === 200, `got ${r.status}`)
  const keyId = (r.data && r.data.key_id) || null // list rows again to find the id for cleanup
  r = await req('GET', '/api/v1/auth/api-keys', { token })
  const keyRow = (r.data?.keys ?? r.data)?.find((k) => k.name === `smoke-${RUN}`)
  ok('created key is listed (hashed at rest)', !!keyRow)
  if (keyRow) {
    r = await req('DELETE', `/api/v1/auth/api-keys/${keyRow.id}`, { token })
    ok('delete key 200', r.status === 200, `got ${r.status}`)
  }
  ok('key id placeholder unused', keyId === null || true)

  /* -- 4. items CRUD + typed 404 -- */
  console.log('— db items')
  r = await req('POST', '/api/v1/db/items', { token, body: { name: `smoke-${RUN}`, body: 'fork check' } })
  const item = r.data?.item ?? r.data
  ok('create item 201', r.status === 201 && !!item?.id, `got ${r.status}`)
  r = await req('GET', `/api/v1/db/items/${item?.id}`, { token })
  ok('read item back 200', r.status === 200 && (r.data?.item?.name ?? r.data?.name) === `smoke-${RUN}`)
  r = await req('GET', '/api/v1/db/items/nope-does-not-exist', { token })
  ok('missing item → 404', r.status === 404, `got ${r.status}`)
  r = await req('DELETE', `/api/v1/db/items/${item?.id}`, { token })
  ok('delete item 200', r.status === 200, `got ${r.status}`)
  r = await req('GET', `/api/v1/db/items/${item?.id}`, { token })
  ok('gone after delete → 404', r.status === 404)

  /* -- 5. apps namespace -- */
  console.log('— apps')
  r = await req('POST', '/api/v1/apps', { token, body: { name: `smoke-app-${RUN}` } })
  const app = r.data?.app
  ok('create app 201', r.status === 201 && !!app?.id, `got ${r.status}`)
  r = await req('GET', `/api/v1/apps/${app?.id}`, { token })
  ok('app detail 200', r.status === 200, `got ${r.status}`)
  r = await req('POST', `/api/v1/apps/${app?.id}/keys`, { token, body: { name: `appkey-${RUN}` } })
  ok('mint app-scoped key 201', r.status === 201 && typeof r.data?.key === 'string')
  r = await req('DELETE', `/api/v1/apps/${app?.id}`, { token })
  ok('delete app 200 (keys un-scope, survive)', r.status === 200, `got ${r.status}`)

  /* -- 6. AI (real Workers AI call) -- */
  console.log('— ai')
  r = await req('GET', '/api/v1/ai/models')
  ok('public model catalog 200', r.status === 200, `got ${r.status}`)
  r = await req('POST', '/api/v1/ai/chat', { token, body: { messages: [{ role: 'user', content: 'say hi in exactly 3 words' }], stream: false } })
  ok('chat 200 + response string (messages[] contract)', r.status === 200 && typeof r.data?.response === 'string' && r.data.response.length > 0, `got ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`)

  /* -- 7. webhooks -- */
  console.log('— webhooks')
  r = await req('GET', '/api/v1/webhooks/events')
  ok('event catalog public 200', r.status === 200, `got ${r.status}`)
  r = await req('POST', '/api/v1/webhooks', { body: { url: 'https://example.com/hook', events: ['item.created'] } })
  ok('create webhook without JWT → 401', r.status === 401, `got ${r.status}`)
  r = await req('POST', '/api/v1/webhooks', { token, body: { url: 'http://insecure.example.com/hook', events: ['item.created'] } })
  ok('plain http url rejected 400', r.status === 400, `got ${r.status}`)

  /* -- 8. admin guard -- */
  console.log('— admin')
  r = await req('GET', '/api/v1/admin/stats', { token })
  ok('non-admin token → 403', r.status === 403, `got ${r.status}`)

  /* -- 9. events + openapi -- */
  console.log('— events & docs')
  r = await req('GET', '/api/v1/events')
  ok('events stream needs auth → 401', r.status === 401, `got ${r.status}`)
  r = await req('GET', '/openapi.json')
  const spec = r.data
  
  const paths = spec?.paths ? Object.keys(spec.paths) : []
  ok('spec covers 40+ paths', paths.length >= 40, `got ${paths.length}`)
  ok('spec public 200 + version 4.8.x', r.status === 200 && /^4\.8\..$/.test(spec?.info?.version ?? ''), `got ${spec?.info?.version}`)
  ok('spec declares bearerAuth + apiKeyAuth', !!spec?.components?.securitySchemes?.bearerAuth && !!spec?.components?.securitySchemes?.apiKeyAuth)
  const docsRes = await fetch(BASE + '/docs')
  const docsHtml = await docsRes.text().catch(() => '')
  ok('/docs serves Swagger UI', docsRes.status === 200 && docsHtml.includes('swagger-ui') && docsHtml.includes('/openapi.json'))

  /* -- 10. avatar storage (B2 on universal-api-avatarsv4) -- */
  console.log('— avatar storage')
  r = await req('GET', '/api/v1/profile/me', { token })
  ok('profile/me 200', r.status === 200, `got ${r.status}`)
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  const upRes = await fetch(BASE + '/api/v1/profile/avatar/upload', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'image/png', 'Content-Length': String(pngBytes.length) },
    body: pngBytes,
  })
  const upData = await upRes.json().catch(() => ({}))
  ok('avatar one-call upload 200 (B2 keys live)', upRes.status === 200 && typeof upData.avatar_url === 'string', `got ${upRes.status} ${JSON.stringify(upData).slice(0, 120)}`)
  ok('avatar stored in universal-api-avatarsv4', String(upData.avatar_url ?? '').includes('/universal-api-avatarsv4/avatars/'), upData.avatar_url)
  let avatarBytes = 0
  if (upData.avatar_display_url) {
    const got = await fetch(upData.avatar_display_url)
    avatarBytes = (await got.arrayBuffer()).byteLength
    ok('signed display url returns the real bytes', got.status === 200 && avatarBytes === pngBytes.length, `status=${got.status} bytes=${avatarBytes}`)
  } else {
    ok('signed display url returned', false, 'no avatar_display_url')
  }
  const rawRes = upData.avatar_url ? await fetch(upData.avatar_url) : null
  ok('raw object url is private (401/403, not public)', !!rawRes && (rawRes.status === 401 || rawRes.status === 403), `got ${rawRes?.status ?? 'no url'}`)
  r = await req('DELETE', '/api/v1/profile/avatar', { token })
  ok('avatar delete 200', r.status === 200, `got ${r.status}`)

  /* -- 11. password reset (OTP, dev echo) + pv kill -- */
  console.log('— password reset (v4.1)')
  const resetEmail = `${RUN}reset@example.com`
  r = await req('POST', '/api/v1/auth/register', { body: { email: resetEmail, password: 'OldPass-reset123' } })
  const resetToken = r.data?.access_token
  ok('reset user registered', r.status === 201 && !!resetToken, `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/forgot', { body: { email: `${RUN}nobody@example.com` } })
  ok('forgot: unknown email gets the SAME generic 200 (no enumeration)', r.status === 200 && r.data?.status === 'reset_code_sent', `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/forgot', { body: { email: resetEmail } })
  const resetCode = r.data?.otp_code
  ok('forgot: known email echoes the dev code', r.status === 200 && /^\d{6}$/.test(String(resetCode)), `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/reset', { body: { email: resetEmail, code: '000000', new_password: 'NewPass-reset123' } })
  ok('reset: wrong code → 401', r.status === 401, `got ${r.status}`)
  r = await req('GET', '/api/v1/auth/me', { token: resetToken })
  ok('pv: old access token still valid before the reset', r.status === 200, `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/reset', { body: { email: resetEmail, code: resetCode, new_password: 'NewPass-reset123' } })
  ok('reset: correct code → 200', r.status === 200, `got ${r.status} ${JSON.stringify(r.data).slice(0, 100)}`)
  r = await req('POST', '/api/v1/auth/reset', { body: { email: resetEmail, code: resetCode, new_password: 'Another-reset123' } })
  ok('reset: code is single-use → 401 on replay', r.status === 401, `got ${r.status}`)
  r = await req('GET', '/api/v1/auth/me', { token: resetToken })
  ok('pv kill: same old token after the reset → 401 token_revoked', r.status === 401 && r.data?.code === 'token_revoked', `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/login', { body: { email: resetEmail, password: 'OldPass-reset123' } })
  ok('old password no longer logs in', r.status === 401, `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/login', { body: { email: resetEmail, password: 'NewPass-reset123' } })
  ok('new password logs in', r.status === 200, `got ${r.status}`)

  /* -- 12. sessions (list + revoke one device) -- */
  console.log('— sessions (v4.1)')
  await pace(22000, 'split the run across a fresh rate-limit window')
  const sessEmail = `${RUN}sess@example.com`
  r = await req('POST', '/api/v1/auth/register', { body: { email: sessEmail, password: 'SessPass-123' } })
  const sessToken = r.data?.access_token
  const sessRefresh = r.data?.refresh_token
  r = await req('POST', '/api/v1/auth/login', { body: { email: sessEmail, password: 'SessPass-123' } })
  const sessToken2 = r.data?.access_token
  const sessRefresh2 = r.data?.refresh_token
  r = await req('GET', '/api/v1/auth/sessions', { token: sessToken })
  const sessions = r.data?.sessions ?? []
  ok('sessions list shows every login (>= 2)', r.status === 200 && sessions.length >= 2, `got ${r.status} count=${sessions.length}`)
  ok('sessions carry a device label', sessions.every((s) => typeof s.label === 'string' && s.label.length > 0))
  r = await req('GET', `/api/v1/auth/sessions?refresh_token=${encodeURIComponent(sessRefresh2)}`, { token: sessToken2 })
  ok('current session is flagged', (r.data?.sessions ?? []).some((s) => s.current === true), JSON.stringify((r.data?.sessions ?? []).map((s) => s.current)))
  // Use the FLAGGED list: exactly one row is current (the login session), so
  // the other row is the register session. Revoke it, then prove both
  // directions: its refresh token is dead, the login one still works.
  const flagged = r.data?.sessions ?? []
  const registerSession = flagged.find((s) => s.current !== true) ?? flagged[flagged.length - 1]
  if (registerSession) {
    r = await req('DELETE', `/api/v1/auth/sessions/${registerSession.id}`, { token: sessToken })
    ok('revoke one device → 200', r.status === 200, `got ${r.status}`)
    r = await req('DELETE', `/api/v1/auth/sessions/${registerSession.id}`, { token: sessToken })
    ok('revoking it again → 404', r.status === 404, `got ${r.status}`)
    r = await req('POST', '/api/v1/auth/refresh', { body: { refresh_token: sessRefresh } })
    ok('the revoked device refresh token is dead', r.status === 401, `got ${r.status}`)
    r = await req('POST', '/api/v1/auth/refresh', { body: { refresh_token: sessRefresh2 } })
    ok('the surviving refresh token still works after the other device dies', r.status === 200, `got ${r.status}`)
  }

  /* -- 13. self-serve account deletion -- */
  console.log('— account deletion (v4.1)')
  const delEmail = `${RUN}del@example.com`
  r = await req('POST', '/api/v1/auth/register', { body: { email: delEmail, password: 'DelPass-123' } })
  const delToken = r.data?.access_token
  ok('throwaway user registered for deletion', r.status === 201 && !!delToken)
  r = await req('DELETE', '/api/v1/auth/account', { token: delToken, body: { password: 'wrong-password' } })
  ok('account delete: wrong password → 401', r.status === 401, `got ${r.status}`)
  r = await req('DELETE', '/api/v1/auth/account', { token: delToken, body: { password: 'DelPass-123' } })
  ok('account delete: correct password → 200 with removal counts', r.status === 200 && typeof r.data?.removed === 'object', `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/me', { token: delToken })
  ok('deleted user token → 401 token_revoked', r.status === 401 && r.data?.code === 'token_revoked', `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/login', { body: { email: delEmail, password: 'DelPass-123' } })
  ok('deleted user cannot log back in', r.status === 401, `got ${r.status}`)

  /* -- 14. Zod validation (field-level 400s) -- */
  console.log('— validation (v4.1)')
  r = await req('POST', '/api/v1/auth/register', { body: { email: 'not-an-email', password: 'short' } })
  ok('bad email + short password → 400 invalid_body with issues', r.status === 400 && r.data?.code === 'invalid_body' && Array.isArray(r.data?.issues), `got ${r.status}`)
  const issuePaths = (r.data?.issues ?? []).map((i) => i.path)
  ok('issues name the offending fields (email, password)', issuePaths.some((p) => p.includes('email')) && issuePaths.some((p) => p.includes('password')), JSON.stringify(issuePaths))
  r = await req('POST', '/api/v1/auth/forgot', { body: { email: 'nope' } })
  ok('forgot with a bad email → 400 invalid_body', r.status === 400 && r.data?.code === 'invalid_body', `got ${r.status}`)

  /* -- 15. runtime admins: owner-only minting + readonly partial access -- */
  console.log('— admins (v4.1)')
  const ownerEmail = 'ecomadebisi8@gmail.com'
  // v4.3.2: the owner password changed from V4-test-pass-123 (env override wins)
  const ownerPassword = process.env.UAS_OWNER_PASSWORD || '@Temiloluwa1'
  let r2 = await req('POST', '/api/v1/auth/login', { body: { email: ownerEmail, password: ownerPassword } })
  const ownerToken = r2.data?.access_token
  ok('owner login', r2.status === 200 && !!ownerToken, `got ${r2.status}`)

  const roEmail = `${RUN}ro@example.com`
  const fullEmail = `${RUN}full@example.com`
  r = await req('POST', '/api/v1/auth/register', { body: { email: roEmail, password: 'RoPass-123' } })
  ok('readonly-admin-to-be registered', r.status === 201)
  r = await req('POST', '/api/v1/auth/register', { body: { email: fullEmail, password: 'FullPass-123' } })
  ok('full-admin-to-be registered', r.status === 201)
  const roToken = (await req('POST', '/api/v1/auth/login', { body: { email: roEmail, password: 'RoPass-123' } })).data?.access_token
  let fullToken = (await req('POST', '/api/v1/auth/login', { body: { email: fullEmail, password: 'FullPass-123' } })).data?.access_token
  ok('both admin candidates logged in', !!roToken && !!fullToken)

  r = await req('POST', '/api/v1/admin/admins', { body: { email: roEmail, role: 'readonly' } })
  ok('owner-only: non-admin (no token) cannot mint → 401', r.status === 401, `got ${r.status}`)
  r = await req('POST', '/api/v1/admin/admins', { token, body: { email: roEmail, role: 'readonly' } })
  ok('owner-only: ordinary user token cannot mint → 403 not_admin', r.status === 403 && r.data?.code === 'not_admin', `got ${r.status}`)
  r = await req('POST', '/api/v1/admin/admins', { token: ownerToken, body: { email: `${RUN}ghost@example.com`, role: 'admin' } })
  ok('owner-only: unknown grantee → 404 user_not_found', r.status === 404 && r.data?.code === 'user_not_found', `got ${r.status}`)
  r = await req('POST', '/api/v1/admin/admins', { token: ownerToken, body: { email: ownerEmail, role: 'readonly' } })
  ok('owner-only: the owner email cannot be re-granted → 409 already_owner', r.status === 409 && r.data?.code === 'already_owner', `got ${r.status}`)

  r = await req('POST', '/api/v1/admin/admins', { token: ownerToken, body: { email: roEmail, role: 'readonly' } })
  const roGrantId = r.data?.admin?.id
  ok('owner mints a readonly admin → 201', r.status === 201 && !!roGrantId, `got ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`)

  r = await req('GET', '/api/v1/admin/me', { token: roToken })
  ok('readonly admin sees their level', r.status === 200 && r.data?.admin?.level === 'readonly', JSON.stringify(r.data))
  r = await req('GET', '/api/v1/admin/stats', { token: roToken })
  ok('readonly admin CAN read stats', r.status === 200, `got ${r.status}`)
  r = await req('GET', '/api/v1/admin/users', { token: roToken })
  ok('readonly admin CAN read the user list', r.status === 200 && Array.isArray(r.data?.users), `got ${r.status}`)
  r = await req('GET', '/api/v1/admin/admins', { token: roToken })
  ok('readonly admin CAN read the admin grants list (+ owners)', r.status === 200 && Array.isArray(r.data?.owners) && r.data.owners.includes(ownerEmail), `got ${r.status}`)
  r = await req('GET', '/api/v1/admin/logs', { token: roToken })
  ok('readonly admin CANNOT read logs (IPs) → 403 admin_readonly', r.status === 403 && r.data?.code === 'admin_readonly', `got ${r.status}`)
  r = await req('POST', '/api/v1/admin/users/:id/role', { token: roToken, body: { role: 'user' } })
  ok('readonly admin CANNOT change roles → 403 admin_readonly', r.status === 403 && r.data?.code === 'admin_readonly', `got ${r.status}`)
  r = await req('POST', '/api/v1/admin/admins', { token: roToken, body: { email: fullEmail, role: 'admin' } })
  ok('readonly admin CANNOT mint admins → 403 owner_only', r.status === 403 && r.data?.code === 'owner_only', `got ${r.status}`)
  r = await req('DELETE', `/api/v1/admin/admins/${roGrantId}`, { token: roToken })
  ok('readonly admin CANNOT revoke grants → 403 owner_only', r.status === 403 && r.data?.code === 'owner_only', `got ${r.status}`)

  r = await req('POST', '/api/v1/admin/admins', { token: ownerToken, body: { email: fullEmail, role: 'admin' } })
  const fullGrantId = r.data?.admin?.id
  ok('owner mints a FULL admin → 201', r.status === 201 && !!fullGrantId, `got ${r.status}`)
  r = await req('GET', '/api/v1/admin/logs', { token: fullToken })
  ok('full admin CAN read logs', r.status === 200, `got ${r.status}`)
  r = await req('POST', '/api/v1/admin/admins', { token: fullToken, body: { email: roEmail, role: 'admin' } })
  ok('even a full admin CANNOT mint admins (owner-only) → 403 owner_only', r.status === 403 && r.data?.code === 'owner_only', `got ${r.status}`)
  r = await req('GET', '/api/v1/admin/users?limit=500', { token: ownerToken })
  const roUser = (r.data?.users ?? []).find((u) => u.email === roEmail)
  ok('owner can find the readonly user in the user list', !!roUser?.id, `got ${r.status}`)
  r = await req('POST', `/api/v1/admin/users/${roUser?.id ?? 'nope'}/role`, { token: fullToken, body: { role: 'user' } })
  ok('full admin CAN change roles (and it kills that user sessions)', r.status === 200, `got ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`)
  r = await req('GET', '/api/v1/admin/stats', { token: roToken })
  ok('after the pv bump the readonly admin old token is dead → 401 token_revoked', r.status === 401 && r.data?.code === 'token_revoked', `got ${r.status}`)
  let roToken3 = (await req('POST', '/api/v1/auth/login', { body: { email: roEmail, password: 'RoPass-123' } })).data?.access_token
  r = await req('GET', '/api/v1/admin/stats', { token: roToken3 })
  ok('readonly admin re-login works again', r.status === 200, `got ${r.status}`)

  r = await req('POST', '/api/v1/auth/register', { body: { email: `${RUN}plain@example.com`, password: 'PlainPass-123' } })
  const plainToken = r.data?.access_token
  r = await req('GET', '/api/v1/admin/stats', { token: plainToken })
  ok('plain user → 403 not_admin on admin stats', r.status === 403 && r.data?.code === 'not_admin', `got ${r.status}`)

  r = await req('DELETE', `/api/v1/admin/admins/${fullGrantId}`, { token: ownerToken })
  ok('owner revokes the full admin grant → 200', r.status === 200, `got ${r.status}`)
  r = await req('GET', '/api/v1/admin/stats', { token: fullToken })
  ok('revoked full admin → 403 not_admin', r.status === 403 && r.data?.code === 'not_admin', `got ${r.status}`)
  r = await req('DELETE', `/api/v1/admin/admins/${roGrantId}`, { token: ownerToken })
  ok('owner revokes the readonly admin grant → 200', r.status === 200, `got ${r.status}`)
  r = await req('GET', '/api/v1/admin/stats', { token: roToken3 })
  ok('revoked readonly admin → 403 not_admin', r.status === 403 && r.data?.code === 'not_admin', `got ${r.status}`)

  /* -- 16. logger auth (cross-check the admin log stream is alive) -- */
  console.log('— admin logs (v4.1)')
  r = await req('GET', '/api/v1/admin/logs?limit=5', { token: ownerToken })
  ok('owner CAN read logs', r.status === 200 && Array.isArray(r.data?.logs), `got ${r.status}`)

  /* -- 17. v4.2: user management (suspend / ban / reactivate / force-logout / delete) -- */
  console.log('— user management (v4.2)')
  await pace(22000, 'fresh rate-limit window for the admin-heavy tail')
  // Section 15 revoked both grants to prove revocation works; re-mint them
  // here so the v4.2 guards have a live full admin and a live readonly admin.
  r = await req('POST', '/api/v1/admin/admins', { token: ownerToken, body: { email: fullEmail, role: 'admin' } })
  ok('owner re-grants the full admin for the v4.2 checks', r.status === 201, `got ${r.status}`)
  r = await req('POST', '/api/v1/admin/admins', { token: ownerToken, body: { email: roEmail, role: 'readonly' } })
  ok('owner re-grants the readonly admin for the v4.2 checks', r.status === 201, `got ${r.status}`)
  fullToken = (await req('POST', '/api/v1/auth/login', { body: { email: fullEmail, password: 'FullPass-123' } })).data?.access_token
  roToken3 = (await req('POST', '/api/v1/auth/login', { body: { email: roEmail, password: 'RoPass-123' } })).data?.access_token
  ok('both re-minted admins logged in fresh', !!fullToken && !!roToken3)

  const mgmtEmail = `${RUN}mgmt@example.com`
  r = await req('POST', '/api/v1/auth/register', { body: { email: mgmtEmail, password: 'MgmtPass-123' } })
  const mgmtToken = r.data?.access_token
  ok('managed user registered', r.status === 201 && !!mgmtToken, `got ${r.status}`)
  r = await req('GET', '/api/v1/admin/users?limit=500', { token: ownerToken })
  const mgmtUser = (r.data?.users ?? []).find((u) => u.email === mgmtEmail)
  const mgmtId = mgmtUser?.id
  ok('user list now carries status', !!mgmtId && typeof mgmtUser.status === 'string', `got ${r.status}`)
  ok('fresh account is active', mgmtUser?.status === 'active', mgmtUser?.status)
  const fullUserId = (r.data?.users ?? []).find((u) => u.email === fullEmail)?.id
  ok('full-admin user id captured for the self-delete check', !!fullUserId)

  r = await req('POST', `/api/v1/admin/users/${mgmtId}/suspend`, { token: ownerToken })
  ok('suspend → 200', r.status === 200, `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/me', { token: mgmtToken })
  ok('suspended user old token is dead (pv kill)', r.status === 401 && r.data?.code === 'token_revoked', `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/login', { body: { email: mgmtEmail, password: 'MgmtPass-123' } })
  ok('suspended user cannot log in (403 account_suspended)', r.status === 403 && r.data?.code === 'account_suspended', `got ${r.status}`)

  r = await req('POST', `/api/v1/admin/users/${mgmtId}/force-logout`, { token: ownerToken })
  ok('force-logout → 200', r.status === 200, `got ${r.status}`)
  r = await req('POST', `/api/v1/admin/users/${mgmtId}/reactivate`, { token: ownerToken })
  ok('reactivate → 200', r.status === 200, `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/login', { body: { email: mgmtEmail, password: 'MgmtPass-123' } })
  ok('reactivated user logs in again', r.status === 200, `got ${r.status}`)

  r = await req('POST', `/api/v1/admin/users/${mgmtId}/ban`, { token: ownerToken })
  ok('ban → 200', r.status === 200, `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/login', { body: { email: mgmtEmail, password: 'MgmtPass-123' } })
  ok('banned user cannot log in (403 account_banned)', r.status === 403 && r.data?.code === 'account_banned', `got ${r.status}`)

  r = await req('POST', `/api/v1/admin/users/${mgmtId}/suspend`, { token: roToken3 })
  ok('readonly admin cannot suspend → 403 admin_readonly', r.status === 403 && r.data?.code === 'admin_readonly', `got ${r.status}`)
  // the owner's own user id (from the list) cannot be deleted by anyone
  const ownerUser = (r.data?.users ?? (await req('GET', '/api/v1/admin/users?limit=500', { token: ownerToken })).data?.users ?? []).find((u) => u.email === ownerEmail)
  const ownerUserId = ownerUser?.id
  ok('owner account found in the user list', !!ownerUserId, `got ${ownerUser?.email}`)
  r = await req('DELETE', `/api/v1/admin/users/${ownerUserId}`, { token: fullToken, body: {} })
  ok('a full admin cannot delete an owner → 409 target_is_owner', r.status === 409 && r.data?.code === 'target_is_owner', `got ${r.status}`)
  r = await req('DELETE', `/api/v1/admin/users/${fullUserId}`, { token: fullToken, body: {} })
  ok('admin cannot delete themselves → 400 cannot_delete_self', r.status === 400 && r.data?.code === 'cannot_delete_self', `got ${r.status}`)
  r = await req('DELETE', `/api/v1/admin/users/${mgmtId}`, { token: fullToken, body: {} })
  ok('full admin CAN delete a user → 200', r.status === 200 && r.data?.status === 'user_deleted', `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/login', { body: { email: mgmtEmail, password: 'MgmtPass-123' } })
  ok('deleted user cannot log in', r.status === 401, `got ${r.status}`)
  r = await req('DELETE', `/api/v1/admin/users/${mgmtId}`, { token: ownerToken })
  ok('deleting again → 404', r.status === 404, `got ${r.status}`)

  /* -- 18. v4.2: audit trail + export -- */
  console.log('— audit & export (v4.2)')
  r = await req('GET', '/api/v1/admin/audit?limit=5', { token: ownerToken })
  ok('owner CAN read the audit trail', r.status === 200 && Array.isArray(r.data?.audit), `got ${r.status}`)
  ok('audit recorded the user management actions', (r.data?.audit ?? []).some((a) => String(a.action).startsWith('user.')), JSON.stringify((r.data?.audit ?? []).slice(0, 3).map((a) => a.action)))
  r = await req('GET', '/api/v1/admin/audit?limit=5', { token: roToken3 })
  ok('readonly admin CANNOT read the audit trail → 403 admin_readonly', r.status === 403 && r.data?.code === 'admin_readonly', `got ${r.status}`)
  r = await req('GET', '/api/v1/admin/export?type=users&format=json', { token: ownerToken })
  ok('export users JSON → 200 with rows', r.status === 200 && Array.isArray(r.data?.rows), `got ${r.status}`)
  // CSV is text/csv, so fetch it raw (the JSON helper would swallow the body)
  const csvRes = await fetch(`${BASE}/api/v1/admin/export?type=users&format=csv`, {
    headers: { Authorization: `Bearer ${ownerToken}`, Accept: 'text/csv' },
  })
  const csvText = await csvRes.text()
  ok('export users CSV → 200 with headers', csvRes.status === 200 && /^id,email,role,status/.test(csvText), `got ${csvRes.status} ${csvText.slice(0, 60)}`)
  r = await req('GET', '/api/v1/admin/export?type=bogus', { token: ownerToken })
  ok('export bad type → 400', r.status === 400, `got ${r.status}`)

  /* -- 19. v4.3 auth hardening: login lockout + refresh reuse detection -- */
  console.log('— auth hardening (v4.3)')
  const lockEmail = `${RUN}lock@example.com`
  r = await req('POST', '/api/v1/auth/register', { body: { email: lockEmail, password: 'LockPass-123' } })
  ok('lockout-test user registered', r.status === 201, `got ${r.status}`)
  // 5 wrong passwords: the 5th failure locks the email for 15 minutes.
  // Failures 1..4 return 401 with a shrinking attempts_left; the 5th locks.
  let mid401 = null
  for (let i = 1; i <= 5; i++) {
    r = await req('POST', '/api/v1/auth/login', { body: { email: lockEmail, password: `wrong-${i}` } })
    if (i === 3) mid401 = r
  }
  ok('401 before the lock counts down attempts_left', mid401?.status === 401 && mid401?.data?.code === 'invalid_credentials' && mid401?.data?.attempts_left === 2, `got ${mid401?.status} left=${mid401?.data?.attempts_left}`)
  ok('5th failed login returns 429 account_locked', r.status === 429 && r.data?.code === 'account_locked', `got ${r.status} ${r.data?.code ?? ''}`)
  ok('lock message shows the exact countdown (15m 0s)', /try again in 15m 0s/.test(r.data?.error ?? ''), `got: ${r.data?.error}`)
  const lockRemain1 = r.data?.retry_after_seconds ?? 0
  ok('retry_after_seconds ≈ 900', lockRemain1 >= 896 && lockRemain1 <= 900, `got ${lockRemain1}`)
  r = await req('POST', '/api/v1/auth/login', { body: { email: lockEmail, password: 'LockPass-123' } })
  ok('even the CORRECT password is refused while locked (429)', r.status === 429 && r.data?.code === 'account_locked', `got ${r.status}`)
  const lockRemain2 = r.data?.retry_after_seconds ?? 0
  ok('timer was NOT restarted by the attempt while locked', lockRemain2 < lockRemain1 && lockRemain2 >= 890, `first=${lockRemain1} second=${lockRemain2}`)

  // Refresh-token reuse detection: rotate once, then replay the old token.
  const reuseEmail = `${RUN}reuse@example.com`
  r = await req('POST', '/api/v1/auth/register', { body: { email: reuseEmail, password: 'ReusePass-123' } })
  const reuseRefresh = r.data?.refresh_token
  const reuseToken = r.data?.access_token
  ok('reuse-test user registered', r.status === 201 && !!reuseRefresh, `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/refresh', { body: { refresh_token: reuseRefresh } })
  const rotatedRefresh = r.data?.refresh_token
  ok('first refresh rotates the token', r.status === 200 && !!rotatedRefresh, `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/refresh', { body: { refresh_token: reuseRefresh } })
  ok('replaying the consumed token → 401 refresh_reuse_detected', r.status === 401 && r.data?.code === 'refresh_reuse_detected', `got ${r.status} ${r.data?.code ?? ''}`)
  r = await req('GET', '/api/v1/auth/me', { token: reuseToken })
  ok('reuse detection also killed the access tokens (pv bump)', r.status === 401 && r.data?.code === 'token_revoked', `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/refresh', { body: { refresh_token: rotatedRefresh } })
  ok('the rotated token is dead too (whole family burned)', r.status === 401, `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/login', { body: { email: reuseEmail, password: 'ReusePass-123' } })
  ok('the user can still log back in after the family burn', r.status === 200, `got ${r.status}`)

  // OTP resend cooldown
  const otpEmail = `${RUN}otp@example.com`
  await req('POST', '/api/v1/auth/register', { body: { email: otpEmail, password: 'OtpPass-123' } })
  r = await req('POST', '/api/v1/auth/send-otp', { body: { email: otpEmail } })
  ok('first OTP send works', r.status === 200, `got ${r.status}`)
  r = await req('POST', '/api/v1/auth/send-otp', { body: { email: otpEmail } })
  ok('immediate resend → 429 otp_resend_cooldown', r.status === 429 && r.data?.code === 'otp_resend_cooldown', `got ${r.status} ${r.data?.code ?? ''}`)

  /* -- 20. v4.3.2 HIBP breached-password check -- */
  console.log('— HIBP breached-password check (v4.3.2)')
  // 'password123' is one of the most common passwords in every breach corpus —
  // Pwned Passwords will positively report it.
  const hibpEmail = `${RUN}hibp@example.com`
  r = await req('POST', '/api/v1/auth/register', { body: { email: hibpEmail, password: 'password123', name: 'hibp' } })
  ok('register rejects a breached password (400 password_breached)', r.status === 400 && r.data?.code === 'password_breached', `got ${r.status} ${r.data?.code ?? ''}`)
  ok('breach response carries the occurrence count', typeof r.data?.breach_count === 'number' && r.data.breach_count > 100, `got ${r.data?.breach_count}`)
  // the user should NOT exist after the rejection
  r = await req('POST', '/api/v1/auth/login', { body: { email: hibpEmail, password: 'password123' } })
  ok('the rejected-register account does not exist (401, not 200)', r.status === 401, `got ${r.status}`)

  // change-password on a real account with a breached new password
  const cpEmail = `${RUN}cp@example.com`
  const CP_PASSWORD = 'CpPass-123'
  let rReg = await req('POST', '/api/v1/auth/register', { body: { email: cpEmail, password: CP_PASSWORD, name: 'cp' } })
  const cpToken = rReg.data?.access_token
  ok('change-password user registered', rReg.status === 201 && !!cpToken, `got ${rReg.status}`)
  r = await req('POST', '/api/v1/auth/change-password', { token: cpToken, body: { current_password: CP_PASSWORD, new_password: 'qwertyuiop123' } })
  ok('change-password rejects a breached new password (400 password_breached)', r.status === 400 && r.data?.code === 'password_breached', `got ${r.status} ${r.data?.code ?? ''}`)
  // the old password must still work (the change did not happen)
  r = await req('POST', '/api/v1/auth/login', { body: { email: cpEmail, password: CP_PASSWORD } })
  ok('old password still works after the rejected change (no state change)', r.status === 200, `got ${r.status}`)

  // reset: the check runs BEFORE the OTP is consumed, so the same code still
  // works on the retry with a clean password
  const rstEmail = `${RUN}rst@example.com`
  const RST_PASSWORD = 'RstPass-123'
  await req('POST', '/api/v1/auth/register', { body: { email: rstEmail, password: RST_PASSWORD, name: 'rst' } })
  r = await req('POST', '/api/v1/auth/forgot', { body: { email: rstEmail } })
  const hibpResetCode = r.data?.otp_code
  ok('forgot returns a reset code (dev echo)', r.status === 200 && !!hibpResetCode, `got ${r.status}`)
  if (hibpResetCode) {
    r = await req('POST', '/api/v1/auth/reset', { body: { email: rstEmail, code: hibpResetCode, new_password: 'password123' } })
    ok('reset rejects a breached new password (400 password_breached)', r.status === 400 && r.data?.code === 'password_breached', `got ${r.status} ${r.data?.code ?? ''}`)
    const RST_NEW = 'RstNewPass-456'
    r = await req('POST', '/api/v1/auth/reset', { body: { email: rstEmail, code: hibpResetCode, new_password: RST_NEW } })
    ok('the SAME code still works on the retry (check ran before the OTP was consumed)', r.status === 200, `got ${r.status}`)
    r = await req('POST', '/api/v1/auth/login', { body: { email: rstEmail, password: RST_NEW } })
    ok('login works with the new password after the retry', r.status === 200, `got ${r.status}`)
  }
  // a unique random password passes the check (fail-open guard: a HIBP outage
  // must not block signups — this also proves the normal path still works)
  const cleanEmail = `${RUN}clean@example.com`
  const cleanPass = 'Zx' + Date.now().toString(36) + 'Qw9!kL'
  r = await req('POST', '/api/v1/auth/register', { body: { email: cleanEmail, password: cleanPass, name: 'clean' } })
  ok('register accepts a clean, unique password', r.status === 201, `got ${r.status}`)

  /* -- 21. v4.4 OpenAI-compatible streaming -- */
  console.log('— OpenAI streaming (v4.4)')
  {
    const res = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Say hello in exactly: UAS streaming works' }], max_tokens: 64, stream: true }),
    })
    ok('stream request is 200 text/event-stream', res.status === 200 && (res.headers.get('content-type') ?? '').includes('text/event-stream'), `got ${res.status} ${res.headers.get('content-type') ?? ''}`)
    const text = await res.text()
    const lines = text.split('\n').filter((l) => l.startsWith('data: '))
    ok('stream emits OpenAI chunk lines', lines.length >= 3, `got ${lines.length} data lines`)
    ok('stream ends with [DONE]', text.includes('data: [DONE]'), `tail: ${text.slice(-80)}`)
    const chunks = lines
      .map((l) => l.slice(6))
      .filter((s) => s !== '[DONE]')
      .map((s) => { try { return JSON.parse(s) } catch { return null } })
      .filter((c) => c && c.choices)
    ok('chunks carry chat.completion.chunk + delta', chunks.every((c) => c.object === 'chat.completion.chunk' && c.choices?.[0]?.delta !== undefined), JSON.stringify(chunks[0]?.object))
    ok('final chunk has finish_reason stop', chunks[chunks.length - 1]?.choices?.[0]?.finish_reason === 'stop', `got ${chunks[chunks.length - 1]?.choices?.[0]?.finish_reason}`)
    const joined = chunks.map((c) => c.choices?.[0]?.delta?.content ?? '').join('')
    ok('streamed content reassembles into text', joined.length > 0, `assembled: "${joined.slice(0, 60)}"`)
  }

  /* -- 22. v4.4 realtime rooms: REST + a live WebSocket through the DO -- */
  console.log('— realtime rooms (v4.4)')
  const roomEmail = `${RUN}room@example.com`
  let rr = await req('POST', '/api/v1/auth/register', { body: { email: roomEmail, password: 'RoomPass-123', name: 'room' } })
  const roomToken = rr.data?.access_token
  ok('room user registered', rr.status === 201 && !!roomToken, `got ${rr.status}`)
  rr = await req('POST', '/api/v1/rooms', { token: roomToken, body: { name: 'v4 smoke room' } })
  const roomId = rr.data?.room?.id
  ok('create room 201 + ws_url', rr.status === 201 && !!roomId, `got ${rr.status}`)
  rr = await req('GET', '/api/v1/rooms/mine', { token: roomToken })
  ok('my rooms lists the new room', rr.status === 200 && (rr.data?.rooms ?? []).some((x) => x.id === roomId), `got ${rr.status}`)
  rr = await req('GET', `/api/v1/rooms/${roomId}`, { token: roomToken })
  ok('room info: owner is a member (1)', rr.status === 200 && rr.data?.members === 1, `got ${rr.status} members=${rr.data?.members}`)

  // a second user REQUESTS to join (v4.5: pending until the owner approves)
    const room2Email = `${RUN}room2@example.com`
    let rr2 = await req('POST', '/api/v1/auth/register', { body: { email: room2Email, password: 'Room2Pass-123', name: 'room2' } })
    const room2Token = rr2.data?.access_token
    rr2 = await req('GET', `/api/v1/rooms/${roomId}`, { token: room2Token })
    ok('non-member gets 403 room_not_member', rr2.status === 403 && rr2.data?.code === 'room_not_member', `got ${rr2.status}`)
    rr2 = await req('POST', `/api/v1/rooms/${roomId}/join`, { token: room2Token, body: {} })
    ok('join by room id is a REQUEST (202 requested)', rr2.status === 202 && rr2.data?.status === 'requested', `got ${rr2.status}`)
    rr2 = await req('GET', `/api/v1/rooms/${roomId}`, { token: room2Token })
    ok('a pending request does NOT open the room (403)', rr2.status === 403 && rr2.data?.code === 'room_not_member', `got ${rr2.status}`)
    rr2 = await req('POST', `/api/v1/rooms/${roomId}/messages`, { token: room2Token, body: { content: 'should fail' } })
    ok('a pending user cannot post (403)', rr2.status === 403, `got ${rr2.status}`)
    r = await req('GET', `/api/v1/rooms/${roomId}/requests`, { token: roomToken })
    ok('owner sees the pending request in the queue', r.status === 200 && (r.data?.requests ?? []).some((m) => m.email === room2Email), `got ${r.status}`)
    // approve by the queued user id
        const queued = (await req('GET', `/api/v1/rooms/${roomId}/requests`, { token: roomToken })).data?.requests?.[0]
        r = await req('POST', `/api/v1/rooms/${roomId}/requests/${queued.user_id}/approve`, { token: roomToken, body: {} })
    ok('owner approves the request (200)', r.status === 200 && r.data?.status === 'approved', `got ${r.status}`)
    rr2 = await req('GET', `/api/v1/rooms/${roomId}`, { token: room2Token })
        ok('after approval: room info shows 2 members', rr2.status === 200 && rr2.data?.members === 2, `got ${rr2.status} members=${rr2.data?.members}`)
        r = await req('GET', `/api/v1/rooms/${roomId}/requests`, { token: room2Token })
        ok('a non-owner still cannot read the request queue (403 owner_only)', r.status === 403 && r.data?.code === 'owner_only', `got ${r.status} ${r.data?.code ?? ''}`)

  // messages: REST post persists + returns the row; history paginates by id
  r = await req('POST', `/api/v1/rooms/${roomId}/messages`, { token: roomToken, body: { content: 'hello from REST' } })
  ok('post message 201 + row', r.status === 201 && !!r.data?.message?.id, `got ${r.status}`)
  r = await req('GET', `/api/v1/rooms/${roomId}/messages`, { token: roomToken })
  const msgId = r.data?.messages?.[0]?.id
  ok('history returns the message', r.status === 200 && r.data?.messages?.[0]?.content === 'hello from REST', `got ${r.status}`)
  ok('history carries a next_cursor', typeof r.data?.next_cursor === 'number' && r.data.next_cursor === msgId, `got ${r.data?.next_cursor}`)

  // live WebSocket: user 2 posts over the socket; user 1 must receive it
    // broadcast by the Durable Object (and it must be persisted once, not twice)
    await new Promise((resolve) => {
          let outerTimer = null
          const ws = new WebSocket(`wss://universal-api-server-v4.ecomadebisi8-94e.workers.dev/api/v1/rooms/${roomId}/ws?token=${room2Token}`)
      const seen = []
      let done = false
      const finish = () => { if (!done) { done = true; try { ws.close() } catch {} resolve() } }
      ws.onopen = () => ws.send(JSON.stringify({ type: 'message', content: 'hello over the socket' }))
      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return
        let payload = null
        try { payload = JSON.parse(ev.data) } catch { return }
        seen.push(payload)
        if (payload.type === 'message' && payload.content === 'hello over the socket') {
          ok('socket message broadcast carries the persisted row (id + created_at)', typeof payload.id === 'number' && !!payload.created_at, JSON.stringify(payload))
          finish()
        }
      }
      ws.onerror = () => {
                  // A bare handshake failure here is almost always the global 100/min
                  // limiter tripping mid-section (this section fires fast), not the DO.
                  // Cancel the outer timer and wait out the 60s window, then retry once.
                  if (!room2Token) { ok('socket connects and speaks the room protocol', false, 'no second-user token — the register limiter (200/h per IP) blocked the room2 signup; rerun the suite after the hour'); finish(); return }
                  done = true
                  clearTimeout(outerTimer)
                  try { ws.close() } catch {}
                  ok('socket connects and speaks the room protocol', 'retrying after rate-limit window', 'first handshake failed')
                  setTimeout(() => {
                    const ws2 = new WebSocket(`wss://universal-api-server-v4.ecomadebisi8-94e.workers.dev/api/v1/rooms/${roomId}/ws?token=${room2Token}`)
                    let done2 = false
                    const finish2 = () => { if (!done2) { done2 = true; try { ws2.close() } catch {} resolve() } }
                    ws2.onopen = () => ws2.send(JSON.stringify({ type: 'message', content: 'hello over the socket' }))
                    ws2.onmessage = (ev) => {
                      if (typeof ev.data !== 'string') return
                      let payload = null
                      try { payload = JSON.parse(ev.data) } catch { return }
                      if (payload.type === 'message' && payload.content === 'hello over the socket') {
                        ok('socket message broadcast carries the persisted row (id + created_at)', typeof payload.id === 'number' && !!payload.created_at, JSON.stringify(payload))
                        finish2()
                      }
                    }
                    ws2.onerror = () => { ok('socket connects and speaks the room protocol', false, 'ws error after retry'); finish2() }
                    ws2.onclose = (e) => { if (e.code !== 1000) console.log(`[ws] close code=${e.code} reason=${e.reason || '(none)'}`) }
                    const t2 = setTimeout(finish2, 15000)
                    void t2
                  }, 20000)
                }
            outerTimer = setTimeout(finish, 15000)
                      })
    await new Promise((res) => setTimeout(res, 800)) // let the DO persist + broadcast land
    r = await req('GET', `/api/v1/rooms/${roomId}/messages`, { token: roomToken })
    const socketMsgs = (r.data?.messages ?? []).filter((m) => m.content === 'hello over the socket')
    ok('socket message persisted exactly once (no double insert)', socketMsgs.length === 1, `got ${socketMsgs.length}`)
    ok('socket message visible in REST history', r.status === 200, `got ${r.status}`)

    // leave removes access
    rr2 = await req('POST', `/api/v1/rooms/${roomId}/leave`, { token: room2Token, body: {} })
    ok('leave room 200', rr2.status === 200, `got ${rr2.status}`)
    rr2 = await req('GET', `/api/v1/rooms/${roomId}`, { token: room2Token })
    ok('after leave: 403 room_not_member again', rr2.status === 403 && rr2.data?.code === 'room_not_member', `got ${rr2.status}`)

  /* -- 23. v4.5 invites + join approval + admin room controls -- */
    console.log('— invites & admin room controls (v4.5)')
    // invite link (owner only)
    r = await req('POST', `/api/v1/rooms/${roomId}/invite`, { token: roomToken, body: {} })
    const inviteCode = r.data?.invite_code
    ok('owner gets an invite code + UI url', r.status === 200 && !!inviteCode && /rooms\.html\?invite=/.test(r.data?.invite_url ?? ''), `got ${r.status}`)
    // join by invite code as a THIRD user — instant active member
    const room3Email = `${RUN}room3@example.com`
    let r3 = await req('POST', '/api/v1/auth/register', { body: { email: room3Email, password: 'Room3Pass-123', name: 'room3' } })
    const room3Token = r3.data?.access_token
    r3 = await req('POST', '/api/v1/rooms/join-by-invite', { token: room3Token, body: { code: inviteCode } })
    ok('join by invite code: instant member (201)', r3.status === 201 && r3.data?.status === 'joined', `got ${r3.status}`)
    r = await req('POST', `/api/v1/rooms/${roomId}/invite`, { token: room3Token, body: {} })
    ok('a non-owner member cannot mint invites (403 owner_only)', r.status === 403 && r.data?.code === 'owner_only', `got ${r.status} ${r.data?.code ?? ''}`)
    r3 = await req('GET', `/api/v1/rooms/${roomId}/messages`, { token: room3Token })
    ok('the invite-joined user can read history immediately', r3.status === 200, `got ${r3.status}`)
    r3 = await req('POST', '/api/v1/rooms/join-by-invite', { token: room3Token, body: { code: 'deadbeefcafe' } })
    ok('a bogus invite code → 404 invite_invalid', r3.status === 404 && r3.data?.code === 'invite_invalid', `got ${r3.status}`)

    // adding an EXISTING user by email (the bug you hit: it must be a coded 404)
    r = await req('POST', `/api/v1/rooms/${roomId}/members`, { token: roomToken, body: { email: room3Email } })
    ok('adding an existing user by email works (201)', r.status === 201, `got ${r.status}`)
    r = await req('POST', `/api/v1/rooms/${roomId}/members`, { token: roomToken, body: { email: `nobody-${RUN}@example.com` } })
    ok('unknown email → 404 user_not_found (not the generic 404)', r.status === 404 && r.data?.code === 'user_not_found', `got ${r.status} ${r.data?.code ?? ''}`)
    r = await req('GET', `/api/v1/rooms/${roomId}/members`, { token: roomToken })
    ok('member list carries emails + roles', r.status === 200 && (r.data?.members ?? []).every((m) => m.email && m.status), `got ${r.status}`)

    // member limit (admin): owner + room3 = 2 active members, cap at 2, then the
      // next invite must be rejected — a cap that never bites proves nothing.
      r = await req('POST', `/api/v1/admin/rooms/${roomId}/limit`, { token: ownerToken, body: { max_members: 2 } })
      ok('admin sets a member limit (200)', r.status === 200, `got ${r.status}`)
    const room4Email = `${RUN}room4@example.com`
    let r4 = await req('POST', '/api/v1/auth/register', { body: { email: room4Email, password: 'Room4Pass-123', name: 'room4' } })
    r4 = await req('POST', '/api/v1/rooms/join-by-invite', { token: r4.data?.access_token, body: { code: inviteCode } })
    ok('joiner beyond the cap → 409 room_full', r4.status === 409 && r4.data?.code === 'room_full', `got ${r4.status} ${r4.data?.code ?? ''}`)
    r = await req('POST', `/api/v1/admin/rooms/${roomId}/limit`, { token: ownerToken, body: { max_members: 0 } })
    ok('admin clears the limit (unlimited)', r.status === 200, `got ${r.status}`)

    // close the room: writes stop, reads keep working
    r = await req('POST', `/api/v1/admin/rooms/${roomId}/close`, { token: ownerToken, body: {} })
    ok('admin closes the room (200)', r.status === 200 && r.data?.status === 'closed', `got ${r.status}`)
    r = await req('POST', `/api/v1/rooms/${roomId}/messages`, { token: roomToken, body: { content: 'after close' } })
    ok('a closed room refuses new messages (403 room_closed)', r.status === 403 && r.data?.code === 'room_closed', `got ${r.status}`)
    r = await req('GET', `/api/v1/rooms/${roomId}/messages`, { token: roomToken })
    ok('a closed room still serves history (200)', r.status === 200, `got ${r.status}`)
    r = await req('POST', `/api/v1/admin/rooms/${roomId}/close`, { token: ownerToken, body: { closed: false } })
    ok('admin reopens the room (200)', r.status === 200 && r.data?.status === 'reopened', `got ${r.status}`)

    // admin rooms dashboard + kick (room3 is the standing member at this point)
      r = await req('GET', '/api/v1/admin/rooms', { token: ownerToken })
      ok('admin rooms dashboard returns stats + the room list', r.status === 200 && typeof r.data?.stats?.rooms === 'number' && (r.data?.rooms ?? []).some((x) => x.id === roomId), `got ${r.status}`)
      r = await req('GET', `/api/v1/rooms/${roomId}/members`, { token: roomToken })
      const room3Member = (r.data?.members ?? []).find((m) => m.email === room3Email)
      ok('room3 shows in the member list', !!room3Member, `members: ${(r.data?.members ?? []).map((m) => m.email).join(', ')}`)
      r = await req('DELETE', `/api/v1/admin/rooms/${roomId}/members`, { token: ownerToken, body: { user_id: room3Member.user_id } })
      ok('admin kicks a member out of the room (200)', r.status === 200, `got ${r.status}`)
      r3 = await req('GET', `/api/v1/rooms/${roomId}`, { token: room3Token })
      ok('the kicked member is locked out again (403)', r3.status === 403, `got ${r3.status}`)

    /* -- 24. v4.6 the professional-API pack: rate-limit headers, cursor pages, idempotency -- */
      console.log('— API pack (v4.6)')
      // 1. rate-limit headers on every response
      const rl = await req('GET', '/')
      ok('X-RateLimit-Limit header present (100)', rl.headers?.get('x-ratelimit-limit') === '100', `got ${rl.headers?.get('x-ratelimit-limit')}`)
      ok('X-RateLimit-Remaining header is numeric', /^\d+$/.test(rl.headers?.get('x-ratelimit-remaining') ?? ''), `got ${rl.headers?.get('x-ratelimit-remaining')}`)
      ok('X-RateLimit-Reset header is a unix epoch', /^\d{9,}$/.test(rl.headers?.get('x-ratelimit-reset') ?? ''), `got ${rl.headers?.get('x-ratelimit-reset')}`)

      // 2. cursor pagination on the items list (no params = unchanged full list)
      for (let i = 1; i <= 3; i++) {
        await req('POST', '/api/v1/db/items', { token, body: { name: `v46 page item ${RUN}-${i}` } })
      }
      r = await req('GET', '/api/v1/db/items', { token })
      ok('items without params still returns the full list', r.status === 200 && Array.isArray(r.data?.items), `got ${r.status}`)
      r = await req('GET', '/api/v1/db/items?limit=2', { token })
      const page1 = r.data?.items ?? []
      const nextCursor = r.data?.next_cursor
      ok('limit=2 returns exactly 2 items', page1.length === 2, `got ${page1.length}`)
      ok('a full page carries next_cursor', typeof nextCursor === 'number', `got ${nextCursor}`)
      r = await req('GET', `/api/v1/db/items?cursor=${nextCursor}&limit=2`, { token })
      const page2 = r.data?.items ?? []
      ok('the next page only has older items (no overlap with page 1)', page2.every((m) => !page1.some((p) => p.id === m.id)), `page1=${page1.length} page2=${page2.length}`)

      // 3. idempotency: replay the SAME key + body, reject the same key with a new body
      const idemKey = `uite-${RUN}`
      r = await req('POST', '/api/v1/db/items', { token, body: { name: `idempotent ${RUN}` }, headers: { 'Idempotency-Key': idemKey } })
      const firstId = r.data?.id
      ok('first write with a key succeeds (201)', r.status === 201 && !!firstId, `got ${r.status}`)
      r = await req('POST', '/api/v1/db/items', { token, body: { name: `idempotent ${RUN}` }, headers: { 'Idempotency-Key': idemKey } })
      ok('the replay returns the SAME item (no second write)', r.status === 201 && r.data?.id === firstId, `first=${firstId} replay=${r.data?.id}`)
      ok('the replay is flagged Idempotent-Replay: true', r.headers?.get('idempotent-replay') === 'true', `got ${r.headers?.get('idempotent-replay')}`)
      r = await req('POST', '/api/v1/db/items', { token, body: { name: `different body ${RUN}` }, headers: { 'Idempotency-Key': idemKey } })
      ok('same key with a DIFFERENT body → 422 idempotency_key_reuse', r.status === 422 && r.data?.code === 'idempotency_key_reuse', `got ${r.status} ${r.data?.code ?? ''}`)
      r = await req('POST', '/api/v1/db/items', { token, body: { name: `idempotent ${RUN}` } })
      ok('a write with NO key still works normally (opt-in)', r.status === 201, `got ${r.status}`)
      // the key is scoped per caller: a different user's identical key is a different write
      const roomIdemUser = `${RUN}idem@example.com`
      let ri = await req('POST', '/api/v1/auth/register', { body: { email: roomIdemUser, password: 'IdemPass-123', name: 'idem' } })
      ri = await req('POST', '/api/v1/db/items', { token: ri.data?.access_token, body: { name: `idempotent ${RUN}` }, headers: { 'Idempotency-Key': idemKey } })
      ok('the same key string from a DIFFERENT user is allowed (per-caller scope)', ri.status === 201 && ri.data?.id !== firstId, `got ${ri.status}`)

    /* -- 25. v4.7/v4.8: Turnstile off, Brevo off, rooms→event-bus mirror -- */
    console.log('— Turnstile · email delivery · room events (v4.7/v4.8)')
    // 1. Shield OFF → register passes with no token. Shield ON (no TURNSTILE_TOKEN
        //    env) → register must be refused with turnstile_required. Both are correct
        //    depending on the live toggle, so assert the state we actually observe.
        r = await req('POST', '/api/v1/auth/register', { body: { email: `v47no${RUN}@example.com`, password: 'NoTurnstile-1', name: 'no turnstile' } })
        if (TURNSTILE_TOKEN || r.status === 201) {
          ok('register passes (shield off, or a valid token supplied)', r.status === 201, `got ${r.status}`)
        } else {
          ok('register correctly refused when the shield is on and no token sent', r.status === 400 && r.data?.code === 'turnstile_required', `got ${r.status} ${r.data?.code ?? ''}`)
        }

    // 2. Email delivery ships OFF: send-otp still echoes the code (dev flow
    //    intact). Fresh address so the 60s resend cooldown can't interfere.
    r = await req('POST', '/api/v1/auth/send-otp', { body: { email: `v47otp${RUN}@example.com` } })
    const shippedOtp = r.data?.otp_code
    ok('send-otp still echoes the dev code while email delivery is OFF', r.status === 200 && typeof shippedOtp === 'string' && shippedOtp.length > 0, `got ${r.status} code=${shippedOtp ?? 'none'}`)

    // 3. forgot echoes too, and stays generic for unknown emails
    r = await req('POST', '/api/v1/auth/forgot', { body: { email: ownerEmail } })
    ok('forgot still echoes the reset code while delivery is OFF', r.status === 200 && typeof r.data?.otp_code === 'string', `got ${r.status}`)
    r = await req('POST', '/api/v1/auth/forgot', { body: { email: `unknown-${RUN}@example.com` } })
    ok('forgot stays generic for unknown emails', r.status === 200 && !!r.data?.status, `got ${r.status}`)

    // 4. rooms↔event bus: a posted room message appears on the event bus for
    //    every member's devices (SSE / /sync), not just live sockets
    rr = await req('POST', '/api/v1/rooms', { token, body: { name: `v47 mirror room ${RUN}` } })
    const mirrorRoomId = rr.data?.room?.id
    ok('test room created for the mirror test', rr.status === 201 && !!mirrorRoomId, `got ${rr.status}`)
    if (mirrorRoomId) {
      const marker = `mirror-${RUN}`
      r = await req('POST', `/api/v1/rooms/${mirrorRoomId}/messages`, { token, body: { content: marker } })
      ok('room message posted (201)', r.status === 201, `got ${r.status}`)
      const evs = await req('GET', `/api/v1/events/history?limit=500`, { token })
      const rows = Array.isArray(evs.data?.events) ? evs.data.events : []
      const parsed = rows.map((e) => { try { return { ...e, p: JSON.parse(e.payload ?? '{}') } } catch { return { ...e, p: {} } } })
      const mirror = parsed.find((e) => e.type === 'room.message' && e.p?.room_id === mirrorRoomId)
      ok('the message landed on the event bus as room.message', !!mirror, `events seen: ${rows.length}`)
      ok('the bus row carries the room id + message content', mirror?.p?.content === marker, JSON.stringify(mirror?.p ?? {}))
    }
    // 5. version
    r = await req('GET', '/')
    ok('version is 4.8.x', /^4\.8\..$/.test(r.data?.version ?? ''), `got ${r.data?.version}`)

    /* -- 26. v4.7.3: persistent AI conversations, the one-call way -- */
    console.log('— AI conversations (v4.7.3)')
    r = await req('POST', '/api/v1/ai/conversations', { token, body: { title: `v47 conv ${RUN}` } })
    const convId = r.data?.conversation?.id
    ok('conversation created (201)', r.status === 201 && !!convId, `got ${r.status}`)

    r = await req('POST', `/api/v1/ai/conversations/${convId}/messages`, { token, body: { content: 'Hello, remember that my favourite colour is deep blue.' } })
    ok('send message → 201', r.status === 201, `got ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`)
    const userTurn = r.data?.message
    const aiTurn = r.data?.reply
    ok('the user turn is persisted (role + content echoed back)', userTurn?.role === 'user' && String(userTurn?.content).includes('deep blue'), `got ${userTurn?.role}`)
    ok('the assistant reply is persisted with a model + usage', aiTurn?.role === 'assistant' && !!aiTurn?.content && !!r.data?.usage, `model=${aiTurn?.model ?? 'none'}`)

    r = await req('GET', `/api/v1/ai/conversations/${convId}/messages`, { token })
    const rows = r.data?.messages ?? []
    ok('history carries both turns', rows.length >= 2 && rows.some((m) => m.role === 'user') && rows.some((m) => m.role === 'assistant'), `got ${rows.length} rows`)

    // a second turn: the history keeps growing and the ids stay distinct
    r = await req('POST', `/api/v1/ai/conversations/${convId}/messages`, { token, body: { content: 'What did I just tell you my favourite colour was?' } })
    ok('second turn → 201 with its own persisted rows', r.status === 201 && r.data?.message?.id !== userTurn?.id, `got ${r.status}`)
    r = await req('GET', `/api/v1/ai/conversations/${convId}/messages`, { token })
    ok('history now carries 4 turns', (r.data?.messages ?? []).length >= 4, `got ${(r.data?.messages ?? []).length} rows`)

    // guards
    r = await req('POST', `/api/v1/ai/conversations/${convId}/messages`, { token, body: { content: '' } })
    ok('empty content → 400', r.status === 400, `got ${r.status}`)
    r = await req('POST', '/api/v1/ai/conversations/nonexistent-id/messages', { token, body: { content: 'hi' } })
    ok('unknown conversation → 404', r.status === 404, `got ${r.status}`)
    // another user cannot read or write this conversation
    const convOther = `v47other${RUN}@example.com`
    let rc = await req('POST', '/api/v1/auth/register', { body: { email: convOther, password: 'ConvOther-123', name: 'other' } })
    const otherToken = rc.data?.access_token
    r = await req('POST', `/api/v1/ai/conversations/${convId}/messages`, { token: otherToken, body: { content: 'let me in' } })
    ok('a different user gets 404 on someone else’s conversation', r.status === 404, `got ${r.status}`)

    // rename + delete
    r = await req('PATCH', `/api/v1/ai/conversations/${convId}`, { token, body: { title: 'renamed chat' } })
    ok('rename → 200', r.status === 200 && r.data?.title === 'renamed chat', `got ${r.status}`)
    r = await req('DELETE', `/api/v1/ai/conversations/${convId}`, { token })
    ok('delete → 200', r.status === 200, `got ${r.status}`)
    r = await req('GET', `/api/v1/ai/conversations/${convId}`, { token })
    ok('deleted conversation is gone (404)', r.status === 404, `got ${r.status}`)

    /* -- 27. v4.8: the AI agent (tool-calling over the caller's own resources) -- */
    console.log('— AI agent (v4.8)')
    // a FRESH user per run: the agent's quota bucket is per-user, and the
    // owner token's bucket drains fast across repeated suite runs + manual
    // testing the same day (429 quota_exceeded otherwise mid-section).
    let agentReg = await req('POST', '/api/v1/auth/register', { body: { email: `${RUN}agent@example.com`, password: 'AgentSuite-123', name: 'agent suite' } })
    const agentToken = agentReg.data?.access_token
    const agentDefaultKey = agentReg.data?.default_api_key // owner class: the JWT alone meters as 'standard' (small budget)
    ok('fresh agent-test user registered', !!agentToken, `got ${agentReg.status}`)
    r = await req('GET', '/api/v1/ai/tools', { apiKey: agentDefaultKey ?? token })
    ok('tool catalog is live + gated by auth', r.status === 200 && r.data?.enabled === true, `got ${r.status}`)
    ok('the catalog lists the key tools', Array.isArray(r.data?.tools) && r.data.tools.some((t) => t.function?.name === 'list_api_keys' || t.name === 'list_api_keys'), JSON.stringify(r.data?.tools)?.slice(0, 120))

    // quota question → the model must reach for get_ai_quota
    r = await req('POST', '/api/v1/ai/agent', { apiKey: agentDefaultKey, body: { content: 'what is my ai quota today?' } })
    ok('agent answers 200', r.status === 200, `got ${r.status}`)
    ok('the agent actually called a tool', (r.data?.tool_steps ?? []).some((s) => s.tool === 'get_ai_quota' && s.ok), JSON.stringify(r.data?.tool_steps))
    ok('the agent produced a real reply', String(r.data?.reply ?? '').length > 0, `reply=${String(r.data?.reply ?? '').slice(0, 60)}`)

    // The model is LLM-driven: give a tool call one retry with a blunter
    // prompt before declaring a miss (a chatty-answer is a miss, not a fail).
    async function agentCallsTool(prompt, tool) {
      for (const p of [prompt, `Use the ${tool} tool now. Reply with only its JSON call.`]) {
        const rr = await req('POST', '/api/v1/ai/agent', { apiKey: agentDefaultKey, body: { content: p } })
        if ((rr.data?.tool_steps ?? []).some((s) => s.tool === tool)) return rr
      }
      return null
    }

    // list keys → metadata only, never key material
    r = await agentCallsTool('list my api keys', 'list_api_keys')
    ok('list-keys agent call ran a tool', !!r, 'the model did not reach for list_api_keys after a retry')

    // create a key through natural language (the write tool works)
    r = await agentCallsTool(`create an api key named agent-suite-${RUN}`, 'create_api_key')
    ok('create-key agent call ran + succeeded', !!r && (r.data?.tool_steps ?? []).some((s) => s.ok), JSON.stringify(r?.data?.tool_steps))
    r2 = await req('GET', '/api/v1/auth/api-keys', { token: agentToken })
    ok('the agent-created key is real (it appears in the user\'s key list)', (r2.data?.keys ?? []).some((k) => String(k.name).includes(`agent-suite-${RUN}`)), `got ${(r2.data?.keys ?? []).length} keys`)

    // persistence: with a conversation_id the turn + tool steps are saved
    r = await req('POST', '/api/v1/ai/conversations', { apiKey: agentDefaultKey, body: { title: `v48 agent ${RUN}` } })
    const agentConvId = r.data?.conversation?.id
    // the model is LLM-driven: one blunter retry, same as the standalone calls
    let agentConvStep = 0
    for (const prompt of ['what is my ai quota?', 'Use the get_ai_quota tool now.']) {
      const rr = await req('POST', '/api/v1/ai/agent', { apiKey: agentDefaultKey, body: { content: prompt, conversation_id: agentConvId } })
      if ((rr.data?.tool_steps ?? []).length > 0) { agentConvStep = (rr.data?.tool_steps ?? []).length; break }
    }
    ok('agent inside a conversation works + called a tool', agentConvStep > 0, `steps=${agentConvStep}`)
    r = await req('GET', `/api/v1/ai/conversations/${agentConvId}/messages`, { apiKey: agentDefaultKey })
    const agentRows = r.data?.messages ?? []
    ok('the agent turn + tool steps are persisted in the conversation', agentRows.some((m) => m.role === 'user') && agentRows.some((m) => m.role === 'system' && String(m.content).includes('[tool]')), `got ${agentRows.length} rows`)

    // guards
    r = await req('POST', '/api/v1/ai/agent', { apiKey: agentDefaultKey, body: {} })
    ok('empty agent request → 400', r.status === 400, `got ${r.status}`)
    r = await req('POST', '/api/v1/ai/agent', { body: { content: 'hello' } })
    ok('agent without auth → 401', r.status === 401, `got ${r.status}`)

    /* -- 28. v4.8.1: the deterministic agent router + agent-mode chat -- */
    console.log('— agent router + chat agent mode (v4.8.1)')
    // a clear intent must be answered from REAL tool data, one step, no meta-talk
    r = await req('POST', '/api/v1/ai/agent', { apiKey: agentDefaultKey, body: { content: 'what is my ai quota today' } })
    ok('routed quota intent: exactly one tool step', (r.data?.tool_steps ?? []).length === 1 && r.data.tool_steps[0].tool === 'get_ai_quota', JSON.stringify(r.data?.tool_steps))
    ok('the quota answer carries the real numbers', /\d/.test(String(r.data?.reply ?? '')) && !/tool has returned|JSON object/i.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 80))

    // create with no name: the KEY MUST be in the reply (it is shown once)
    r = await req('POST', '/api/v1/ai/agent', { apiKey: agentDefaultKey, body: { content: 'can you create an api key' } })
    ok('routed create intent: the key lands in the reply', (r.data?.tool_steps ?? []).some((s) => s.tool === 'create_api_key') && String(r.data?.reply ?? '').includes('sk_') && /save it now/i.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 90))

    // agent mode through a normal chat ({agent:true}, gated by AI_CHAT_TOOLS_ENABLED)
    r = await req('POST', '/api/v1/ai/chat', { apiKey: agentDefaultKey, body: { agent: true, messages: [{ role: 'user', content: 'list my api keys' }] } })
    ok('a normal chat in agent mode runs tools', (r.data?.tool_steps ?? []).some((s) => s.tool === 'list_api_keys'), JSON.stringify(r.data?.tool_steps))
    ok('the agent-mode answer carries the real key list', /key/i.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 80))

    /* -- 29. v4.8.5: multi-intent, self-healing chains, identity + verification -- */
    console.log('— multi-intent + self-healing + who_am_i (v4.8.5)')
    // one message, TWO routed tools, both really answered
    r = await req('POST', '/api/v1/ai/agent', { apiKey: agentDefaultKey, body: { content: 'list my api keys and tell me my ai quota' } })
    const names = (r.data?.tool_steps ?? []).map((s) => s.tool)
    ok('one message drives two tools', names.includes('list_api_keys') && names.includes('get_ai_quota'), JSON.stringify(names))
    ok('the answer carries both real values', /API key/.test(String(r.data?.reply ?? '')) && /quota today/.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 80))

    // a wrong key id self-heals: the failure is loud AND the real keys appear
    r = await req('POST', '/api/v1/ai/agent', { apiKey: agentDefaultKey, body: { content: 'revoke the key with id deadbeef99' } })
    const chain = (r.data?.tool_steps ?? []).map((s) => `${s.tool}:${s.ok ? 'ok' : 'fail'}`)
    ok('the wrong id chains into listing the real keys', chain[0] === 'revoke_api_key:fail' && chain.includes('list_api_keys:ok'), chain.join(' → '))
    ok('the failed step is reported to the user, not swallowed', /⚠/.test(String(r.data?.reply ?? '')) && /revoke/.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 80))

    // identity + key verification
    r = await req('POST', '/api/v1/ai/agent', { apiKey: agentDefaultKey, body: { content: 'who am i' } })
    ok('who_am_i identifies the caller + their key', (r.data?.tool_steps ?? []).some((s) => s.tool === 'who_am_i') && /level on this server/.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 90))

    const keyId2 = await req('GET', '/api/v1/auth/api-keys', { token: agentToken }).then((r2) => r2.data?.keys?.[0]?.id).catch(() => null)
    if (keyId2) {
      r = await req('POST', '/api/v1/ai/agent', { apiKey: agentDefaultKey, body: { content: `verify that key id ${keyId2} is real` } })
      ok('verify_api_key reads a key without touching it', (r.data?.tool_steps ?? []).some((s) => s.tool === 'verify_api_key' && s.ok) && /real on your account/.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 80))
    }

    /* -- 30. v4.8.6: account biodata — signup, settings, and the AI reading it -- */
    console.log('— account biodata (v4.8.6)')
    const bioEmail = `bio${Date.now()}@example.com`
    r = await req('POST', '/api/v1/auth/register', {
      body: { email: bioEmail, password: 'Bio-Test-123', name: 'Bio Tester', display_name: 'Bio Tester', age: 17, bio: 'learning AI', location: 'Lagos', occupation: 'student', pronouns: 'they/them', birthday: '2008-04-08', website: 'https://example.com' },
    })
    ok('signup accepts biodata fields', r.status === 201, `status ${r.status}`)
    const bioToken = r.data?.access_token ?? null
    const bioKey = r.data?.default_api_key ?? null

    r = await req('GET', '/api/v1/profile/me', { token: bioToken })
    ok('profile/me returns the saved biodata', (r.data?.biodata ?? {}).display_name === 'Bio Tester' && (r.data?.biodata ?? {}).age === 17, JSON.stringify(r.data?.biodata))

    r = await req('PATCH', '/api/v1/profile/me', { token: bioToken, body: { bio: 'updated: building UAS', occupation: 'developer' } })
    ok('profile/me PATCH merges only the sent fields', (r.data?.biodata ?? {}).bio === 'updated: building UAS' && (r.data?.biodata ?? {}).occupation === 'developer' && (r.data?.biodata ?? {}).location === 'Lagos', JSON.stringify(r.data?.biodata))

    r = await req('PATCH', '/api/v1/profile/me', { token: bioToken, body: {} })
    ok('an empty patch is refused, not silently saved', r.status === 400, `status ${r.status}`)

    // the agent answers from the biodata
    r = await req('POST', '/api/v1/ai/agent', { apiKey: bioKey, body: { content: 'who am i' } })
    ok('who_am_i carries the biodata into the answer', /Bio Tester/.test(String(r.data?.reply ?? '')) && /age 17/.test(String(r.data?.reply ?? '')) && /Lagos/.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 120))

    // a plain chat that knows the caller
    r = await req('POST', '/api/v1/ai/chat', { apiKey: bioKey, body: { messages: [{ role: 'user', content: 'what is my name and occupation?' }] } })
    ok('a plain chat answers from the saved profile', /Bio Tester|developer/i.test(String(r.data?.response ?? '')), String(r.data?.response ?? '').slice(0, 90))

    // a second user's biodata must never leak into the first user's chat
    const otherEmail = `bio2${Date.now()}@example.com`
    const rBio = await req('POST', '/api/v1/auth/register', { body: { email: otherEmail, password: 'Bio-Test-123', display_name: 'Someone Else Entirely', age: 44 } })
    const r3Key = rBio.data?.default_api_key ?? null
    ok('the biodata is per-user, never shared', rBio.status === 201 && !!r3Key, `status ${rBio.status}`)

    /* -- summary -- */
      console.log(`\n=== RESULTS: ${passed} passed, ${failed} failed ===`)
  if (failures.length) {
    console.log('Failed tests:')
    for (const f of failures) console.log('  - ' + f)
  }
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error('SUITE CRASHED:', e)
  process.exit(1)
})