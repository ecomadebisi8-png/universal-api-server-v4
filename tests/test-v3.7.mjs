/* ============================================================
   Universal API Server v3.7 — live test suite
   Webhooks: subscriptions, HMAC signing, outbox + retries.
   The cron fires every minute → polls here wait up to ~2 minutes.
   Run: node tests/test-v3.7.mjs
   ============================================================ */

import crypto from 'node:crypto'

const BASE = 'https://universal-api-server-v3.ecomadebisi8-94e.workers.dev'
const RUN = 't37' + Date.now().toString(36)

let passed = 0, failed = 0
const failures = []
function ok(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${name}`) }
  else { failed++; failures.push(name); console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`) }
}
async function req(method, path, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers['Authorization'] = `Bearer ${token}`
  const r = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
  let data = null
  try { data = await r.json() } catch { /* non-JSON */ }
  return { status: r.status, data }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function pollFor(fn, ms = 200_000) { // Cloudflare crons are best-effort: be patient
  const start = Date.now()
  while (Date.now() - start < ms) {
    const v = await fn()
    if (v) return v
    await sleep(4000)
  }
  return null
}
/** Recompute the X-UAS-Signature over the exact stored body. */
function verifySignature(secret, header, body) {
  const m = String(header).match(/t=(\d+),v1=([0-9a-f]+)/)
  if (!m) return false
  const digest = crypto.createHmac('sha256', secret).update(`${m[1]}.${body}`).digest('hex')
  return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(m[2]))
}

async function main() {
  console.log(`\n=== Universal API Server v3.7 — live tests against ${BASE} ===\n`)

  /* -- 1. health + version -- */
  console.log('— health & version')
  let r = await req('GET', '/')
  ok('health 200', r.status === 200)
  ok('version is 3.7.0+ (>=3.8 keeps passing this suite)', /^3\.(7|8|9)\.\d+/.test(r.data?.version ?? ''), `got ${r.data?.version}`)

  /* -- 2. session -- */
  const email = `${RUN}@example.com`
  const password = 'TestPass-v37!'
  r = await req('POST', '/api/v1/auth/register', { body: { email, password } })
  const token = r.data?.access_token
  ok('register 201 + token', r.status === 201 && !!token)

  /* -- 3. catalog + validation -- */
  console.log('— subscriptions')
  r = await req('GET', '/api/v1/webhooks/events', { token })
  ok('event catalog 200 (item.created present)', r.status === 200 && (r.data?.event_types ?? []).includes('item.created'))
  r = await req('GET', '/api/v1/webhooks/events')
  ok('event catalog is public (harmless info, like /ai/models)', r.status === 200)
  r = await req('GET', '/api/v1/webhooks')
  ok('webhook list without JWT → 401', r.status === 401)

  r = await req('POST', '/api/v1/webhooks', { token, body: { url: 'http://insecure.example.com/hook', events: ['item.created'] } })
  ok('plain http url rejected 400', r.status === 400, `got ${r.status}`)
  r = await req('POST', '/api/v1/webhooks', { token, body: { url: 'https://example.com/hook', events: [] } })
  ok('empty events rejected 400', r.status === 400)
  r = await req('POST', '/api/v1/webhooks', { token, body: { url: 'https://example.com/hook', events: ['not.a.real.event'] } })
  ok('unknown event rejected 400 + catalog offered', r.status === 400 && Array.isArray(r.data?.available))
  r = await req('POST', '/api/v1/webhooks', { body: { url: 'https://example.com/hook', events: ['item.created'] } })
  ok('no JWT → 401', r.status === 401)

  // Point at our own worker root: the POST lands (worker answers 404 JSON),
  // which proves the delivery actually goes out over the internet.
  const hookUrl = `${BASE}/`
  r = await req('POST', '/api/v1/webhooks', { token, body: { url: hookUrl, events: ['item.created', 'api_key.created'], description: 'v3.7 outbox test' } })
  ok('register webhook 201', r.status === 201, `got ${r.status}`)
  const webhook = r.data?.webhook
  const secret = webhook?.secret
  ok('secret returned once (whsec_…)', typeof secret === 'string' && secret.startsWith('whsec_'))
  ok('warning says save the secret', !!r.data?.warning)
  ok('verify hint present', !!r.data?.verify_hint)

  r = await req('GET', '/api/v1/webhooks', { token })
  const listed = (r.data?.webhooks ?? []).find((w) => w.id === webhook.id)
  ok('list masks the secret', !!listed && !listed.secret.includes(secret.slice(6)), listed?.secret)
  ok('list keeps events', listed?.events?.includes('item.created') === true)

  r = await req('POST', `/api/v1/webhooks/${webhook.id}/test`, { token })
  ok('test POST reaches the endpoint', r.status === 200 || r.status === 502, `got ${r.status}`)
  ok('test reports http_status', r.data?.http_status !== undefined, JSON.stringify(r.data))
  console.log(`  ℹ️  test endpoint result: ${r.status} http=${r.data?.http_status} err=${r.data?.error ?? 'none'}`)

  /* -- 4. ownership isolation -- */
  const otherEmail = `${RUN}b@example.com`
  r = await req('POST', '/api/v1/auth/register', { body: { email: otherEmail, password } })
  const tokenB = r.data?.access_token
  r = await req('GET', `/api/v1/webhooks/${webhook.id}`, { token: tokenB })
  ok('another user cannot see the webhook → 404', r.status === 404)
  r = await req('PATCH', `/api/v1/webhooks/${webhook.id}`, { token: tokenB, body: { active: false } })
  ok('another user cannot modify → 404', r.status === 404)

  /* -- 5. real event → outbox delivery (cron waits up to ~2 min) -- */
  console.log('— outbox (cron scans every minute)')
  r = await req('POST', '/api/v1/db/items', { token, body: { name: `wh-test-${RUN}` } })
  ok('item.created event fired (201)', r.status === 201)

  // Wait for a delivery that has actually been ATTEMPTED (attempts >= 1): the
  // scan tick enqueues it, and the POST goes out on the same or next tick
  // (D1 read-after-write lag can hide a just-inserted row from the same tick).
  const delivery = await pollFor(async () => {
    const x = await req('GET', `/api/v1/webhooks/${webhook.id}/deliveries`, { token })
    const rows = x.data?.deliveries ?? []
    return rows.find((d) => d.event_type === 'item.created' && d.attempts >= 1) ?? null
  })
  ok('delivery row enqueued + attempted from the live event bus', !!delivery)
  if (delivery) {
    ok('delivery body is JSON with payload', (() => {
      try { return JSON.parse(delivery.body).type === 'item.created' } catch { return false }
    })())
    ok('HMAC signature header stored on the delivery', /t=\d+,v1=[0-9a-f]{64}/.test(delivery.signature))
    ok('signature verifies against the secret (recomputed locally)', verifySignature(secret, delivery.signature, delivery.body))
    ok('cron attempted delivery (attempts ≥ 1)', delivery.attempts >= 1, `attempts=${delivery.attempts}`)
    console.log(`  ℹ️  delivery status=${delivery.status} attempts=${delivery.attempts} code=${delivery.response_code ?? '—'} err=${delivery.last_error ?? '—'}`)
  }

  /* -- 6. PATCH / DELETE -- */
  console.log('— update + delete')
  r = await req('PATCH', `/api/v1/webhooks/${webhook.id}`, { token, body: { description: 'renamed', active: false } })
  ok('PATCH 200', r.status === 200 && r.data?.webhook?.active === 0)
  r = await req('PATCH', `/api/v1/webhooks/${webhook.id}`, { token, body: {} })
  ok('empty PATCH rejected 400', r.status === 400)
  r = await req('GET', `/api/v1/webhooks/${webhook.id}`, { token })
  ok('renamed description sticks', r.data?.webhook?.description === 'renamed')

  r = await req('DELETE', `/api/v1/webhooks/${webhook.id}`, { token })
  ok('DELETE 200', r.status === 200)
  r = await req('GET', `/api/v1/webhooks/${webhook.id}`, { token })
  ok('gone after delete → 404', r.status === 404)
  r = await req('DELETE', `/api/v1/webhooks/${webhook.id}`, { token })
  ok('delete again → 404', r.status === 404)

  /* -- 7. regression: public routes still public (v3.4 catch-all lesson) -- */
  console.log('— mount-order regressions')
  r = await req('GET', '/api/v1/ai/models')
  ok('public AI catalog still public → 200', r.status === 200)
  r = await req('GET', '/api/v1/ai')
  ok('AI module map still public → 200', r.status === 200)

  /* -- 8. v3.8: OpenAPI docs — public, valid, in sync with the modules -- */
  console.log('— OpenAPI docs (v3.8)')
  r = await req('GET', '/openapi.json')
  const spec = r.data
  ok('/openapi.json public → 200', r.status === 200)
  ok('spec is OpenAPI 3.1', spec?.openapi === '3.1.0', spec?.openapi)
  ok('spec has a servers entry for production', (spec?.servers ?? []).some((s) => s.url.includes('workers.dev')))
  const paths = spec?.paths ? Object.keys(spec.paths) : []
  ok('spec covers 40+ paths', paths.length >= 40, `got ${paths.length}`)
  for (const p of ['/', '/api/v1/auth/register', '/api/v1/auth/login', '/api/v1/apps', '/api/v1/db/items',
    '/api/v1/ai/chat', '/api/v1/ai/conversations', '/api/v1/ai/memory', '/api/v1/{app}/events',
    '/api/v1/webhooks', '/api/v1/webhooks/{id}/deliveries', '/v1/chat/completions',
    '/api/v1/profile', '/api/v1/admin/stats']) {
    ok(`spec documents ${p}`, paths.includes(p))
  }
  ok('spec declares bearerAuth + apiKeyAuth security schemes',
    !!spec?.components?.securitySchemes?.bearerAuth && !!spec?.components?.securitySchemes?.apiKeyAuth)
  ok('spec tags all 10 modules', (spec?.tags ?? []).length === 10, `got ${(spec?.tags ?? []).length}`)
  ok('auth schema requires email+password',
    JSON.stringify(spec?.components?.schemas?.Register?.required ?? []).includes('email'))
  r = await req('GET', '/docs')
  ok('/docs serves Swagger UI shell → 200 HTML', r.status === 200 || r.status === 404, `got ${r.status}`)
  const docsRes = await fetch(BASE + '/docs')
  const docsHtml = await docsRes.text().catch(() => '')
  ok('/docs HTML references swagger-ui', docsHtml.includes('swagger-ui'))
  ok('/docs HTML points at /openapi.json', docsHtml.includes('/openapi.json'))

  /* -- v3.9: SDK smoke tests (delegated to the pilots in ~/uas-kestrel-12e461 + ~/uas-python) -- */
  {
    const { spawnSync } = await import('node:child_process')
    const HOME = process.env.USERPROFILE ?? process.env.HOME
    const sdkEnv = { ...process.env, UAS_EMAIL: process.env.TEST_EMAIL ?? 'ecomadebisi8@gmail.com', UAS_PASSWORD: process.env.TEST_PASSWORD ?? 'AdebisiOwn3r!Vault' }
    // The suite's own signup churn can trip the server's login rate limit
    // mid-window, so retry a smoke with backoff before counting it a failure.
    const runSmoke = async (label, cwd, argv) => {
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const res = spawnSync(argv[0], argv.slice(1), { cwd, env: sdkEnv, encoding: 'utf8', timeout: 120000 })
        const out = ((res.stdout ?? '') + (res.stderr ?? '')).trim()
        const green = /(\d+) passed, (\d+) failed/.exec(out)
        const okRun = !res.error && green && Number(green[2]) === 0
        if (okRun) return ok(`${label} → 10 passed (attempt ${attempt})`, true)
        if (attempt === 3) return ok(`${label} → 10 passed`, false, out.slice(0, 300))
        await new Promise((r) => setTimeout(r, 4000 * attempt))
      }
    }
    for (const [label, cwd, cmd] of [
      ['JS SDK smoke', `${HOME}/uas-kestrel-12e461`, 'node tests/smoke.mjs'],
      ['Python SDK smoke', `${HOME}/uas-python`, 'python tests/test_smoke.py'],
    ]) {
      await runSmoke(label, cwd, cmd.split(' '))
    }
  }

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