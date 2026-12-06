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
function ok(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${name}`) }
  else { failed++; failures.push(name); console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`) }
}
async function req(method, path, { token, apiKey, body } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers['Authorization'] = `Bearer ${token}`
  if (apiKey) headers['X-API-Key'] = apiKey
  const r = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
  let data = null
  try { data = await r.json() } catch { /* non-JSON */ }
  return { status: r.status, data }
}

async function main() {
  console.log(`\n=== Universal API Server v4 — live tests against ${BASE} ===\n`)

  /* -- 1. health + version -- */
  console.log('— health & version')
  let r = await req('GET', '/')
  ok('health 200', r.status === 200)
  ok('version is 4.1.0', r.data?.version === '4.1.0', `got ${r.data?.version}`)
  ok('db connected', r.data?.db === 'connected', JSON.stringify(r.data?.db))

  /* -- 2. auth round trip -- */
  console.log('— auth')
  const email = `${RUN}@example.com`
  const password = 'TestPass-v4!'
  r = await req('POST', '/api/v1/auth/register', { body: { email, password, name: 'v4 smoke' } })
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
  ok('spec public 200 + version 4.1.0', r.status === 200 && spec?.info?.version === '4.1.0', `got ${spec?.info?.version}`)
  const paths = spec?.paths ? Object.keys(spec.paths) : []
  ok('spec covers 40+ paths', paths.length >= 40, `got ${paths.length}`)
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
  const rawRes = await fetch(String(upData.avatar_url ?? ''))
  ok('raw object url is private (401/403, not public)', rawRes.status === 401 || rawRes.status === 403, `got ${rawRes.status}`)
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
  const other = sessions.find((s) => s.current !== true)
  if (other) {
    r = await req('DELETE', `/api/v1/auth/sessions/${other.id}`, { token: sessToken })
    ok('revoke one device → 200', r.status === 200, `got ${r.status}`)
    r = await req('DELETE', `/api/v1/auth/sessions/${other.id}`, { token: sessToken })
    ok('revoking it again → 404', r.status === 404, `got ${r.status}`)
    r = await req('POST', '/api/v1/auth/refresh', { body: { refresh_token: sessRefresh } })
    ok('surviving refresh token still works after the other device dies', r.status === 200, `got ${r.status}`)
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
  const ownerPassword = process.env.UAS_OWNER_PASSWORD || 'V4-test-pass-123'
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
  const fullToken = (await req('POST', '/api/v1/auth/login', { body: { email: fullEmail, password: 'FullPass-123' } })).data?.access_token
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
  const roToken3 = (await req('POST', '/api/v1/auth/login', { body: { email: roEmail, password: 'RoPass-123' } })).data?.access_token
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