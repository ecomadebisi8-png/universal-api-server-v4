/* ============================================================
   Universal API Server v3.5 — live test suite
   Multi-app namespacing: apps, app-scoped keys, app-scoped
   items, app-tagged events + the default-key regressions.
   Run: node tests/test-v3.5.mjs
   Lessons baked in:
   - D1 read-after-write lags ~1s → poll fresh keys before use
   - /api/v1/apps must be reachable for a plain JWT (mount order)
   ============================================================ */

const BASE = 'https://universal-api-server-v3.ecomadebisi8-94e.workers.dev'
const RUN = 't35' + Date.now().toString(36)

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
/** D1 read-after-write lag: poll until the key authenticates (max ~8s). */
async function pollUntil(fn, ms = 8000) {
  const start = Date.now()
  while (Date.now() - start < ms) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 500))
  }
  return null
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  console.log(`\n=== Universal API Server v3.5 — live tests against ${BASE} ===\n`)

  /* -- 1. health + version -- */
  console.log('— health & version')
  let r = await req('GET', '/')
  ok('health 200', r.status === 200)
  ok('version is 3.5.0', r.data?.version === '3.5.0', `got ${r.data?.version}`)

  /* -- 2. public routes still public (mount-order regression) -- */
  r = await req('GET', '/api/v1/ai/models')
  ok('GET /ai/models public (no auth) → 200', r.status === 200, `got ${r.status}`)

  /* -- 3. register + default key -- */
  console.log('— register / login / default key')
  const email = `${RUN}@example.com`
  const password = 'TestPass-v35!'
  r = await req('POST', '/api/v1/auth/register', { body: { email, password } })
  ok('register 201', r.status === 201, `got ${r.status}`)
  const defaultKey1 = r.data?.default_api_key
  ok('register returns default_api_key', !!defaultKey1)
  ok('default key is owner-shaped (sk_live_)', typeof defaultKey1 === 'string' && defaultKey1.startsWith('sk_live_'))
  const token = r.data?.access_token
  ok('register returns access_token', !!token)

  r = await req('POST', '/api/v1/auth/login', { body: { email, password } })
  ok('login 200', r.status === 200)
  ok('login re-loads the same default key', r.data?.default_api_key === defaultKey1)
  ok('login returns access_token', !!r.data?.access_token)

  r = await req('GET', '/api/v1/auth/me', { token })
  ok('GET /auth/me 200', r.status === 200 && r.data?.user?.email === email)

  /* -- 4. apps CRUD -- */
  console.log('— apps: create / list / detail')
  r = await req('POST', '/api/v1/apps', { token, body: { name: 'Test App A', description: 'first v3.5 app' } })
  ok('create app 201', r.status === 201, `got ${r.status}`)
  const appA = r.data?.app
  ok('app has id + slug', !!appA?.id && appA?.slug === 'test-app-a', `slug=${appA?.slug}`)
  ok('app is ownership-scoped', appA?.owner_user_id != null)

  r = await req('POST', '/api/v1/apps', { token, body: { name: 'Test App A' } })
  const appA2 = r.data?.app
  ok('duplicate-name app gets suffixed slug', r.status === 201 && appA2?.slug === 'test-app-a-2', `slug=${appA2?.slug}`)

  r = await req('POST', '/api/v1/apps', { token, body: { name: 'Test App B' } })
  const appB = r.data?.app
  ok('second distinct app created', r.status === 201 && appB?.slug === 'test-app-b')

  r = await req('POST', '/api/v1/apps', { token, body: { name: '' } })
  ok('empty name rejected 400', r.status === 400)

  r = await req('GET', '/api/v1/apps', { token })
  ok('list apps 200 + count', r.status === 200 && r.data?.count >= 3)

  r = await req('GET', `/api/v1/apps/${appA.id}`, { token })
  ok('app detail 200 with counters', r.status === 200 && r.data?.app?.key_count === 0 && r.data?.app?.item_count === 0)

  r = await req('POST', '/api/v1/apps', { body: { name: 'NoToken App' } })
  ok('apps are JWT-only (401 without token)', r.status === 401, `got ${r.status}`)

  /* -- 5. app-scoped key minting -- */
  console.log('— app-scoped keys')
  r = await req('POST', `/api/v1/apps/${appA.id}/keys`, { token, body: { name: 'appA-backend', permissions: ['read', 'write'] } })
  ok('mint app key 201', r.status === 201, `got ${r.status}`)
  const appAKey = r.data?.key
  ok('app key plaintext returned', !!appAKey && appAKey.startsWith('sk_live_'))
  ok('app key is standard class', r.data?.key_class === 'standard')

  r = await req('POST', `/api/v1/apps/nope-${RUN}/keys`, { token, body: {} })
  ok('mint key on foreign app → 404', r.status === 404)

  // D1 read-after-write lag: poll until the fresh key authenticates.
  // /auth/me is JWT-only — probe an API-key-capable route instead.
  const keyWorks = await pollUntil(() => req('GET', '/api/v1/project-alpha', { apiKey: appAKey }).then((x) => (x.status === 200 ? true : null)))
  ok('fresh app key authenticates (after D1 lag)', keyWorks === true)

  /* -- 6. app scoping enforcement on items -- */
  console.log('— item scoping')
  r = await req('POST', '/api/v1/db/items', { apiKey: appAKey, body: { name: 'scoped-item-1' } })
  ok('app key creates an item (auto-scoped)', r.status === 201 && r.data?.app_id === appA.id, JSON.stringify(r.data))

  r = await req('POST', '/api/v1/db/items', { apiKey: appAKey, body: { name: 'cross-app-attempt', app_id: appB.id } })
  ok('app key writing to another app → 403', r.status === 403, `got ${r.status}`)

  r = await req('GET', '/api/v1/db/items', { apiKey: appAKey })
  const scoped = r.data?.items ?? []
  ok('app key list is forced to its app', r.status === 200 && scoped.every((i) => i.app_id === appA.id) && scoped.length >= 1)
  ok('list echoes app_id', r.data?.app_id === appA.id)

  // JWT caller: create + filter by app
  r = await req('POST', '/api/v1/db/items', { token, body: { name: 'jwt-item-a', app_id: appA.id } })
  ok('JWT creates an item in owned app', r.status === 201 && r.data?.app_id === appA.id)
  r = await req('POST', '/api/v1/db/items', { token, body: { name: 'jwt-item-b', app_id: appB.id } })
  ok('JWT creates an item in second app', r.status === 201)

  r = await req('GET', `/api/v1/db/items?app_id=${appA.id}`, { token })
  ok('JWT list filtered by app_id', r.status === 200 && (r.data?.items ?? []).every((i) => i.app_id === appA.id) && (r.data?.items ?? []).length >= 2)

  r = await req('POST', '/api/v1/db/items', { token, body: { name: 'foreign', app_id: 'not-mine' } })
  ok('JWT item in foreign app → 404', r.status === 404)

  // Unscoped item (no app) still works — backwards compatible
  r = await req('POST', '/api/v1/db/items', { token, body: { name: 'personal-item' } })
  ok('personal (unscoped) item still 201', r.status === 201 && (r.data?.app_id === null || r.data?.app_id === undefined))

  /* -- 7. personal key with app scope via /auth/api-keys -- */
  console.log('— personal keys with app scope')
  r = await req('POST', '/api/v1/auth/api-keys', { token, body: { name: 'scoped-via-keys', permissions: ['read'], app_id: appA.id } })
  ok('create key with owned app_id 201', r.status === 201 && r.data?.app_id === appA.id, JSON.stringify(r.data))
  r = await req('POST', '/api/v1/auth/api-keys', { token, body: { name: 'bad-app-key', permissions: ['read'], app_id: 'not-mine' } })
  ok('create key with foreign app_id → 404', r.status === 404)

  r = await req('GET', '/api/v1/auth/api-keys', { token })
  const mine = r.data?.keys ?? []
  ok('key list shows app_name for scoped keys', mine.some((k) => k.app_name === 'Test App A'))

  /* -- 8. events are app-tagged (live SSE: history is oldest-first) -- */
  console.log('— events carry app_id (live stream)')
  {
    const sse = await fetch(`${BASE}/api/v1/events`, { headers: { Authorization: `Bearer ${token}` } })
    const frames = []
    const reader = sse.body.getReader()
    const decoder = new TextDecoder()
    const done = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          frames.push(...decoder.decode(value).split('\n\n').filter(Boolean))
          if (frames.some((f) => f.includes('event: app.created')) && frames.some((f) => f.includes('event: item.created'))) break
        }
      } catch { /* stream closed */ }
    })()
    // Generate fresh app-tagged events while the stream is open
    r = await req('POST', '/api/v1/apps', { token, body: { name: 'Test App C' } })
    const appC = r.data?.app
    await req('POST', '/api/v1/db/items', { token, body: { name: 'sse-item-c', app_id: appC.id } })
    await Promise.race([done, sleep(8000).then(() => reader.cancel())])
    try { await reader.cancel() } catch { /* already closed */ }
    const createdFrame = frames.find((f) => f.includes('event: app.created'))
    const itemFrame = frames.find((f) => f.includes('event: item.created'))
    ok('SSE delivers app.created live', !!createdFrame)
    ok('app.created carries app id in payload', !!createdFrame && createdFrame.includes(appC.id))
    ok('SSE delivers item.created live', !!itemFrame)
    ok('item.created carries app id in payload', !!itemFrame && itemFrame.includes(appC.id))
    r = await req('DELETE', `/api/v1/apps/${appC.id}`, { token })
  }

  /* -- 9. default-key regression (rotate, revoke guard) -- */
  console.log('— default key regressions')
  r = await req('GET', '/api/v1/auth/api-keys/default', { token })
  ok('GET default info 200', r.status === 200 && r.data?.default_key?.key_class === 'owner')

  // the owner key cannot be revoked via the user route
  const defaultRowId = r.data?.default_key?.id
  if (defaultRowId) {
    r = await req('DELETE', `/api/v1/auth/api-keys/${defaultRowId}`, { token })
    ok('owner default key is rotate-only (403)', r.status === 403)
  } else {
    ok('owner default key is rotate-only (403)', false, 'no default key id to test')
  }

  r = await req('POST', '/api/v1/auth/api-keys/default/rotate', { token })
  const newDefault = r.data?.key
  ok('rotate default 200 + new plaintext', r.status === 200 && !!newDefault)
  if (defaultKey1 && newDefault) {
    const oldDead = await pollUntil(() => req('GET', '/api/v1/db/items', { apiKey: defaultKey1 }).then((x) => x.status === 401 ? true : null))
    ok('old default key is dead after rotate', oldDead === true)
    r = await req('GET', '/api/v1/db/items', { apiKey: newDefault })
    ok('new default key works', r.status === 200)
  }

  /* -- 10. app deletion: keys survive un-scoped -- */
  console.log('— app deletion')
  r = await req('DELETE', `/api/v1/apps/${appA.id}`, { token })
  ok('delete app 200', r.status === 200)
  r = await req('GET', `/api/v1/apps/${appA.id}`, { token })
  ok('deleted app 404', r.status === 404)
  r = await req('GET', '/api/v1/db/items', { apiKey: appAKey })
  ok('app key survives deletion (un-scoped)', r.status === 200 && r.data?.app_id === null)

  /* -- 11. SSE quick check (real-time regression) -- */
  console.log('— SSE regression')
  const sse = await fetch(`${BASE}/api/v1/events`, { headers: { Authorization: `Bearer ${token}` } })
  ok('SSE stream opens with Bearer', sse.status === 200 && (sse.headers.get('content-type') || '').includes('text/event-stream'))
  try { await sse.body.cancel() } catch { /* already closed */ }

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