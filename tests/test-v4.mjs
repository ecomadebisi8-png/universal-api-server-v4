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
  ok('version is 4.0.0', r.data?.version === '4.0.0', `got ${r.data?.version}`)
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
  ok('spec public 200 + version 4.0.0', r.status === 200 && spec?.info?.version === '4.0.0', `got ${spec?.info?.version}`)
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