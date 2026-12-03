/* ============================================================
   v3.3 live test suite — run against the deployed worker
   ------------------------------------------------------------
   Usage: node tests/test-v3.3.mjs [BASE_URL]
   Covers (per HANDOFF-v3.3.md section 3):
     - regression: health/register/login/me/change-password/keys/items/profile
     - events: history since=0 has api_key.created + item.created, cursor
       advances, since=cursor returns []
     - SSE: Bearer stream receives item.created within 4s of creating it;
       same via API key; no auth -> 401
     - kill switch: documented (needs redeploy with REALTIME_ENABLED=false)
   Exit code 1 if anything fails.
   ============================================================ */

const BASE = process.argv[2] || 'https://universal-api-server-v3.ecomadebisi8-94e.workers.dev'
const email = `v33test_${Date.now()}@example.com`
const password = 'TestPass123!'
const newPassword = 'BrandNewPass1!'

let pass = 0, fail = 0
const results = []

function log(name, ok, detail) {
  results.push({ name, ok, detail })
  if (ok) pass++; else fail++
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`)
}

async function req(method, path, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  })
  let json = null
  try { json = await res.json() } catch { /* non-json */ }
  return { status: res.status, json, headers: res.headers }
}

/* Parse SSE frames out of a stream until a predicate matches or we time out.
   Returns { matched, frames, ms }. Caller aborts the controller. */
async function readSSEUntil(res, predicate, timeoutMs) {
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const started = Date.now()
  let buf = ''
  const frames = []
  const deadline = started + timeoutMs
  try {
    while (Date.now() < deadline) {
      const timer = new Promise((r) => setTimeout(() => r('timeout'), Math.max(1, deadline - Date.now())))
      const chunk = await Promise.race([reader.read(), timer])
      if (chunk === 'timeout') break
      if (chunk.done) break
      buf += decoder.decode(chunk.value, { stream: true })
      let idx
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const raw = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        if (!raw.trim() || raw.startsWith(':')) continue // comment/heartbeat
        const frame = { id: null, event: null, data: '' }
        for (const line of raw.split('\n')) {
          if (line.startsWith('id:')) frame.id = line.slice(3).trim()
          else if (line.startsWith('event:')) frame.event = line.slice(6).trim()
          else if (line.startsWith('data:')) frame.data += line.slice(5).trim()
        }
        frames.push(frame)
        if (predicate(frame)) return { matched: true, frames, ms: Date.now() - started }
      }
    }
  } finally {
    try { reader.cancel() } catch { /* already closed */ }
  }
  return { matched: false, frames, ms: Date.now() - started }
}

/* __MAIN__ */

async function main() {
  console.log(`Testing v3.3 at ${BASE}\n`)

  /* -- 1. Regression: health -- */
  const health = await req('GET', '/')
  log('GET / health', health.status === 200 && health.json?.version === '3.3.0', `v${health.json?.version} env=${health.json?.environment}`)
  log('health db ping', health.json?.db === 'connected', `db=${health.json?.db}`)
  log('security headers present', health.headers?.get('x-content-type-options') === 'nosniff' && health.headers?.get('x-frame-options') === 'DENY')
  log('no-store on API responses', health.headers?.get('cache-control') === 'no-store')

  /* -- 2. Regression: auth -- */
  const weak = await req('POST', '/api/v1/auth/register', { email, password: 'short' })
  log('register weak password -> 400', weak.status === 400, `status=${weak.status}`)
  const badEmail = await req('POST', '/api/v1/auth/register', { email: 'not-an-email', password })
  log('register bad email -> 400', badEmail.status === 400, `status=${badEmail.status}`)

  const reg = await req('POST', '/api/v1/auth/register', { email, password })
  log('register', reg.status === 201 && !!reg.json?.access_token, reg.json?.user?.email ?? reg.json?.error)
  const accessToken = reg.json?.access_token
  const AUTH = { Authorization: `Bearer ${accessToken}` }

  const dup = await req('POST', '/api/v1/auth/register', { email, password })
  log('register duplicate -> 409', dup.status === 409, `status=${dup.status}`)

  const login = await req('POST', '/api/v1/auth/login', { email, password })
  log('login', login.status === 200 && !!login.json?.access_token, login.json?.user?.email ?? login.json?.error)

  const badLogin = await req('POST', '/api/v1/auth/login', { email, password: 'wrong' })
  log('login bad password -> 401', badLogin.status === 401, `status=${badLogin.status}`)

  const me = await req('GET', '/api/v1/auth/me', null, AUTH)
  log('GET /me with JWT', me.status === 200 && me.json?.user?.email === email, me.json?.user?.email ?? me.json?.error)

  const meNo = await req('GET', '/api/v1/auth/me')
  log('GET /me no token -> 401', meNo.status === 401, `status=${meNo.status}`)

  const meNo2 = await req('GET', '/api/v1/auth/me')
  log('GET /me no token -> 401 (repeat)', meNo2.status === 401, `status=${meNo2.status}`)

  const profileMe = await req('GET', '/api/v1/profile/me', null, AUTH)
  log('GET /profile/me with JWT', profileMe.status === 200 && profileMe.json?.user?.email === email, `avatar=${profileMe.json?.avatar_url ? 'set' : 'none'}`)

  const profileNo = await req('GET', '/api/v1/profile/me')
  log('GET /profile/me no token -> 401', profileNo.status === 401, `status=${profileNo.status}`)

  const badJson = await fetch(BASE + '/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: 'this-is-not-json{',
  })
  log('malformed JSON -> 400', badJson.status === 400, `status=${badJson.status}`)

  const nf = await req('GET', '/nope')
  log('unknown path -> 404', nf.status === 404, nf.json?.path)

  /* -- 3. Regression: API keys -- */
  const badPerms = await req('POST', '/api/v1/auth/api-keys', { name: 'bad', permissions: ['superuser'] }, AUTH)
  log('api-keys bad permissions -> 400', badPerms.status === 400, `status=${badPerms.status}`)

  const created = await req('POST', '/api/v1/auth/api-keys', { name: `v33-key-${Date.now()}`, permissions: ['read', 'write'] }, AUTH)
  const plainKey = created.json?.key
  const keyId = created.json?.id ?? created.json?.key_id
  log('api-keys create', created.status === 201 && !!plainKey, plainKey ? `${plainKey.slice(0, 14)}...` : created.json?.error)
  const KEY = { 'X-API-Key': plainKey }

  const list = await req('GET', '/api/v1/auth/api-keys', null, AUTH)
  const listed = list.json?.keys ?? []
  log('api-keys list real', list.status === 200 && Array.isArray(listed) && !JSON.stringify(listed).includes(plainKey ?? 'zzz'), `${listed.length} key(s), hash not leaked`)

  /* -- 4. Regression: items -- */
  const item = await req('POST', '/api/v1/db/items', { name: `v33-item-${Date.now()}` }, AUTH)
  log('db/items create', item.status === 201 && item.json?.created === true, `id=${item.json?.id}`)
  const itemId = item.json?.id

  const badName = await req('POST', '/api/v1/db/items', { name: '' }, AUTH)
  log('db/items empty name -> 400', badName.status === 400, `status=${badName.status}`)

  const items = await req('GET', '/api/v1/db/items', null, AUTH)
  log('db/items list', items.status === 200 && items.json?.count > 0, `count=${items.json?.count}`)

  const oneItem = await req('GET', `/api/v1/db/items/${itemId}`, null, AUTH)
  log('db/items get by id', oneItem.status === 200 && oneItem.json?.item?.id == itemId, `id=${itemId}`)

  const del = await req('DELETE', `/api/v1/db/items/${itemId}`, null, AUTH)
  log('db/items delete', del.status === 200 && del.json?.deleted === true, `id=${itemId}`)

  const delAgain = await req('DELETE', `/api/v1/db/items/${itemId}`, null, AUTH)
  log('db/items delete again -> 404', delAgain.status === 404, `status=${delAgain.status}`)

  const itemsNoAuth = await req('GET', '/api/v1/db/items')
  log('db/items no auth -> 401', itemsNoAuth.status === 401, `status=${itemsNoAuth.status}`)

  /* -- 5. Admin gating -- */
  const adminNo = await req('GET', '/api/v1/admin/stats')
  log('admin/stats no token -> 401', adminNo.status === 401, `status=${adminNo.status}`)
  const adminNonOwner = await req('GET', '/api/v1/admin/stats', null, AUTH)
  log('admin/stats non-owner -> 403', adminNonOwner.status === 403, `status=${adminNonOwner.status}`)

  /* -- 6. Sandbox gating -- */
  const alphaNo = await req('GET', '/api/v1/project-alpha')
  log('project-alpha no auth -> 401', alphaNo.status === 401, `status=${alphaNo.status}`)
  const alphaYes = await req('GET', '/api/v1/project-alpha', null, AUTH)
  log('project-alpha with JWT', alphaYes.status === 200 && alphaYes.json?.project === 'alpha', alphaYes.json?.error ?? 'ok')

  /* -- 7. Real-time: module info + JSON history -- */
  const mod = await req('GET', '/api/v1', null, AUTH)
  log('events module info', mod.status === 200 && mod.json?.module === 'events' && mod.json?.enabled === true, mod.json?.version ?? mod.json?.error)
  log('events disabled kill-switch is OFF (enabled=true)', mod.json?.enabled !== false, `enabled=${mod.json?.enabled}`)

  const hist = await req('GET', '/api/v1/events/history?since=0&limit=500', null, AUTH)
  const histEvents = hist.json?.events ?? []
  const histTypes = new Set(histEvents.map((e) => e.type))
  log('events history since=0', hist.status === 200 && histEvents.length > 0, `count=${histEvents.length}`)
  log('history contains api_key.created', histTypes.has('api_key.created'), `types=[${[...histTypes].join(',')}]`)
  log('history contains item.created', histTypes.has('item.created'), `global events present`)
  log('history contains user.login', histTypes.has('user.login'), 'own user events present')

  const cursor = hist.json?.cursor ?? 0
  log('history cursor advances', typeof cursor === 'number' && cursor > 0, `cursor=${cursor}`)

  const hist2 = await req('GET', `/api/v1/events/history?since=${cursor}&limit=500`, null, AUTH)
  log('history since=cursor returns []', hist2.status === 200 && hist2.json?.count === 0, `count=${hist2.json?.count}`)

  const histNoAuth = await req('GET', '/api/v1/events/history?since=0')
  log('events history no auth -> 401', histNoAuth.status === 401, `status=${histNoAuth.status}`)

  const sync = await req('GET', '/api/v1/sync/changes?since=0', null, AUTH)
  log('sync/changes since=0', sync.status === 200 && Array.isArray(sync.json?.changes) && sync.json?.changes.length > 0, `count=${sync.json?.count} server_time=${sync.json?.server_time}`)
  const syncCursor = sync.json?.cursor ?? 0
  const sync2 = await req('GET', `/api/v1/sync/changes?since=${syncCursor}`, null, AUTH)
  log('sync/changes since=cursor returns []', sync2.status === 200 && sync2.json?.count === 0, `count=${sync2.json?.count}`)
  const syncNoAuth = await req('GET', '/api/v1/sync/changes?since=0')
  log('sync/changes no auth -> 401', syncNoAuth.status === 401, `status=${syncNoAuth.status}`)

  /* -- 8. SSE: no auth -> 401 -- */
  const sseNoAuth = await fetch(BASE + '/api/v1/events')
  const sseNoAuthBody = await sseNoAuth.text()
  log('SSE no auth -> 401', sseNoAuth.status === 401, `status=${sseNoAuth.status} body=${sseNoAuthBody.slice(0, 60)}`)

  /* -- 9. SSE with Bearer: create item, expect item.created within 4s -- */
  const sseRes = await fetch(BASE + '/api/v1/events', { headers: AUTH })
  const sseOk = sseRes.status === 200 && (sseRes.headers.get('content-type') ?? '').includes('text/event-stream')
  log('SSE connect with Bearer', sseOk, `status=${sseRes.status} ct=${sseRes.headers.get('content-type')}`)
  if (sseOk) {
    const wanted = `sse-item-${Date.now()}`
    const created = await req('POST', '/api/v1/db/items', { name: wanted }, AUTH)
    const made = created.status === 201 ? created.json?.id : null
    log('SSE: item created (JWT)', made !== null, `id=${made}`)
    const r = await readSSEUntil(sseRes, (f) => f.event === 'item.created' && (f.data ?? '').includes(wanted), 4000)
    log('SSE receives item.created within 4s', r.matched, r.matched ? `in ${r.ms}ms (${r.frames.length} frames)` : `TIMEOUT after ${r.ms}ms, saw ${r.frames.length} frames: [${r.frames.map(f => f.event).join(',')}]`)
    if (made) await req('DELETE', `/api/v1/db/items/${made}`, null, AUTH)
  }

  /* -- 10. SSE with API key: same, via X-API-Key -- */
  if (plainKey) {
    const sseKey = await fetch(BASE + '/api/v1/events', { headers: KEY })
    const keyOk = sseKey.status === 200 && (sseKey.headers.get('content-type') ?? '').includes('text/event-stream')
    log('SSE connect with API key', keyOk, `status=${sseKey.status}`)
    if (keyOk) {
      const wanted = `sse-key-item-${Date.now()}`
      const created = await req('POST', '/api/v1/db/items', { name: wanted }, KEY)
      const made = created.status === 201 ? created.json?.id : null
      log('SSE: item created (API key)', made !== null, `id=${made}`)
      const r = await readSSEUntil(sseKey, (f) => f.event === 'item.created' && (f.data ?? '').includes(wanted), 4000)
      log('SSE (API key) receives item.created within 4s', r.matched, r.matched ? `in ${r.ms}ms (${r.frames.length} frames)` : `TIMEOUT after ${r.ms}ms, saw ${r.frames.length} frames: [${r.frames.map(f => f.event).join(',')}]`)
      if (made) await req('DELETE', `/api/v1/db/items/${made}`, null, KEY)
    }
    const badKey = await fetch(BASE + '/api/v1/events', { headers: { 'X-API-Key': 'uak_invalid_key_value' } })
    log('SSE invalid API key -> 401', badKey.status === 401, `status=${badKey.status}`)
  }

  /* -- 11. change-password + logout-all -- */
  const wrongPw = await req('POST', '/api/v1/auth/change-password', { current_password: 'nope', new_password: newPassword }, AUTH)
  log('change-password wrong current -> 401', wrongPw.status === 401, `status=${wrongPw.status}`)

  const samePw = await req('POST', '/api/v1/auth/change-password', { current_password: password, new_password: password }, AUTH)
  log('change-password same password -> 400', samePw.status === 400, `status=${samePw.status}`)

  const shortPw = await req('POST', '/api/v1/auth/change-password', { current_password: password, new_password: '123' }, AUTH)
  log('change-password too short -> 400', shortPw.status === 400, `status=${shortPw.status}`)

  const changed = await req('POST', '/api/v1/auth/change-password', { current_password: password, new_password: newPassword }, AUTH)
  const changedOk = changed.status === 200 && changed.json?.status === 'password_changed'
  log('change-password', changedOk, changed.json?.note ?? changed.json?.error)
  if (changedOk) {
    const oldLogin = await req('POST', '/api/v1/auth/login', { email, password })
    log('login old password -> 401', oldLogin.status === 401, `status=${oldLogin.status}`)
  }

  const logoutAll = await req('POST', '/api/v1/auth/logout-all', null, AUTH)
  log('logout-all', logoutAll.status === 200 && logoutAll.json?.status === 'logged_out_everywhere', logoutAll.json?.status)

  /* -- 12. Readonly key: GET ok, POST forbidden -- */
  if (accessToken) {
    const reLogin = await req('POST', '/api/v1/auth/login', { email, password: newPassword })
    if (reLogin.status === 200) {
      const AUTH2 = { Authorization: `Bearer ${reLogin.json.access_token}` }
      const roCreated = await req('POST', '/api/v1/auth/api-keys', { name: `v33-readonly-${Date.now()}`, permissions: ['read'] }, AUTH2)
      const roKey = roCreated.json?.key
      log('api-keys create readonly', roCreated.status === 201 && !!roKey, roKey ? `${roKey.slice(0, 14)}...` : roCreated.json?.error)
      if (roKey) {
        const roGet = await req('GET', '/api/v1/db/items', null, { 'X-API-Key': roKey })
        log('readonly key GET items -> 200', roGet.status === 200, `status=${roGet.status}`)
        const roPost = await req('POST', '/api/v1/db/items', { name: 'should-fail' }, { 'X-API-Key': roKey })
        log('readonly key POST items -> 403', roPost.status === 403, `status=${roPost.status}`)
        const listAfter = await req('GET', '/api/v1/auth/api-keys', null, AUTH2)
        const roRow = (listAfter.json?.keys ?? []).find((k) => k.name.startsWith('v33-readonly-'))
        if (roRow?.id) await req('DELETE', `/api/v1/auth/api-keys/${roRow.id}`, null, AUTH2)
      }
      // clean up the rw test key too
      const listFinal = await req('GET', '/api/v1/auth/api-keys', null, AUTH2)
      const rwRow = (listFinal.json?.keys ?? []).find((k) => k.name.startsWith('v33-key-'))
      if (rwRow?.id) await req('DELETE', `/api/v1/auth/api-keys/${rwRow.id}`, null, AUTH2)
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) {
    const failed = results.filter((r) => !r.ok).map((r) => ` - ${r.name}: ${r.detail ?? ''}`)
    console.log('FAILED CHECKS:\n' + failed.join('\n'))
    process.exit(1)
  }
}

main().catch((e) => { console.error('SUITE ERROR', e); process.exit(1) })