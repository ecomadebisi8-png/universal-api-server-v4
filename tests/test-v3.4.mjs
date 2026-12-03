/* ============================================================
   v3.4 live test suite — run against the deployed worker
   ------------------------------------------------------------
   Usage: node tests/test-v3.4.mjs [BASE_URL]
   Covers:
     - health reports 3.4.0
     - regression: register/login/profile/keys/items/admin
     - default key: present at register + login, survives re-login,
       plaintext actually authenticates (X-API-Key), owner class
     - AI: models catalog, quota shape, chat (JWT + API key),
       no-auth -> 401, bad messages -> 400, embed shape
     - OpenAI-compat: POST /v1/chat/completions returns choices[0]
   Exit code 1 if anything fails.
   ============================================================ */

const BASE = process.argv[2] || 'https://universal-api-server-v3.ecomadebisi8-94e.workers.dev'
const email = `v34test_${Date.now()}@example.com`
const password = 'TestPass123!'

let pass = 0, fail = 0
const results = []

function log(name, ok, detail) {
  results.push({ name, ok, detail })
  if (ok) pass++; else fail++
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`)
}

/* Cloudflare's edge occasionally drops connections from this network —
   retry transient fetch failures so a flaky link doesn't fail the suite. */
async function req(method, path, body, headers = {}, attempts = 4) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(BASE + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body ? JSON.stringify(body) : undefined,
      })
      let json = null
      try { json = await res.json() } catch { /* non-json */ }
      return { status: res.status, json, headers: res.headers }
    } catch (e) {
      if (i === attempts - 1) throw e
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)))
    }
  }
}

async function main() {
  /* -- health -- */
  const health = await req('GET', '/')
  log('health version 3.4.0', health.status === 200 && health.json?.version === '3.4.0', health.json?.version)

  /* -- register: default key is minted -- */
  const reg = await req('POST', '/api/v1/auth/register', { email, password })
  const regKey = reg.json?.default_api_key
  log('register returns default key', reg.status === 201 && typeof regKey === 'string' && regKey.length > 20, regKey?.slice(0, 12) + '…')
  const access = reg.json?.access_token
  const AUTH = { Authorization: `Bearer ${access}` }

  /* -- login: same plaintext comes back -- */
  const login = await req('POST', '/api/v1/auth/login', { email, password })
  log('login returns the same default key', login.status === 200 && login.json?.default_api_key === regKey,
    login.json?.default_api_key ? 'matches register' : `status ${login.status}`)

  /* -- the plaintext actually authenticates (profile is JWT-only, so we proof
        the key against an authOrApiKey route: /api/v1/ai/quota) -- */
  const whoByKey = await req('GET', '/api/v1/ai/quota', null, { 'X-API-Key': regKey })
  log('default key authenticates (X-API-Key)', whoByKey.status === 200, `status ${whoByKey.status}`)

  const meByJwt = await req('GET', '/api/v1/profile/me', null, AUTH)
  log('jwt still works', meByJwt.status === 200, `status ${meByJwt.status}`)

  /* -- key is owner class (visible via quota + api-keys list) -- */
  const keyList = await req('GET', '/api/v1/auth/api-keys', null, AUTH)
  const isOwner = Array.isArray(keyList.json?.keys) && keyList.json.keys.some((k) => k.key_class === 'owner')
  log('key list marks the owner-class key', isOwner, keyList.json?.keys?.map((k) => k.key_class).join(',') || 'none')

  /* -- revoke guard: owner class cannot be deleted -- */
  const ownerRow = keyList.json?.keys?.find((k) => k.key_class === 'owner')
  if (ownerRow) {
    const del = await req('DELETE', `/api/v1/auth/api-keys/${ownerRow.id}`, null, AUTH)
    log('owner-class key refuses DELETE (403)', del.status === 403, `status ${del.status}`)
  } else {
    log('owner-class key refuses DELETE (403)', false, 'no owner key in list')
  }

  const defaultInfo = await req('GET', '/api/v1/auth/api-keys/default', null, AUTH)
  log('default key info route', defaultInfo.status === 200 && defaultInfo.json?.default_key?.key_class === 'owner', `status ${defaultInfo.status}`)

  /* -- rotate: old plaintext dies, new one lives -- */
  const rot = await req('POST', '/api/v1/auth/api-keys/default/rotate', null, AUTH)
  const newKey = rot.json?.key
  log('rotate issues a new key', rot.status === 200 && typeof newKey === 'string' && newKey !== regKey, newKey?.slice(0, 12) + '…')
  if (newKey) {
    const oldDead = await req('GET', '/api/v1/ai/quota', null, { 'X-API-Key': regKey })
    // D1 read-after-write can lag ~1s: poll the new key a few times
    let newAlive = { status: 0 }
    for (let i = 0; i < 5 && newAlive.status !== 200; i++) {
      newAlive = await req('GET', '/api/v1/ai/quota', null, { 'X-API-Key': newKey })
      if (newAlive.status !== 200) await new Promise((r) => setTimeout(r, 1000))
    }
    log('rotated key works, old key 401s', oldDead.status === 401 && newAlive.status === 200, `old=${oldDead.status} new=${newAlive.status}`)
  }

  /* -- AI module -- */
  const models = await req('GET', '/api/v1/ai/models')
  log('AI models catalog reachable', models.status === 200 && Array.isArray(models.json?.models) && models.json.models.length > 0, `${models.json?.models?.length ?? 0} models + finetune ${models.json?.finetune?.name}`)

  const q1 = await req('GET', '/api/v1/ai/quota', null, { 'X-API-Key': newKey || regKey })
  log('quota shows owner budget for the default key', q1.status === 200 && q1.json?.key_class === 'owner', `used ${q1.json?.today?.used_tokens ?? '?'} tok`)

  const chat = await req('POST', '/api/v1/ai/chat', { messages: [{ role: 'user', content: 'say hi in 3 words' }], max_tokens: 64 }, { 'X-API-Key': newKey || regKey })
  log('AI chat answers via default key', chat.status === 200 && typeof chat.json?.response === 'string' && chat.json.response.length > 0, (chat.json?.response || '').slice(0, 60))

  const chatJwt = await req('POST', '/api/v1/ai/chat', { messages: [{ role: 'user', content: 'hi' }], max_tokens: 32 }, AUTH)
  log('AI chat works with JWT only', chatJwt.status === 200, `status ${chatJwt.status}`)

  const noAuth = await req('POST', '/api/v1/ai/chat', { messages: [{ role: 'user', content: 'hi' }] })
  log('AI chat without auth -> 401', noAuth.status === 401, `status ${noAuth.status}`)

  const bad = await req('POST', '/api/v1/ai/chat', { messages: 'nope' }, AUTH)
  log('AI chat with bad body -> 400', bad.status === 400, `status ${bad.status}`)

  const q2 = await req('GET', '/api/v1/ai/quota', null, { 'X-API-Key': newKey || regKey })
  log('quota increases after chat', q2.status === 200 && q2.json?.today?.used_tokens > (q1.json?.today?.used_tokens ?? 0), `${q1.json?.today?.used_tokens} -> ${q2.json?.today?.used_tokens}`)

  const emb = await req('POST', '/api/v1/ai/embed', { texts: ['hello world', 'universal api'] }, { 'X-API-Key': newKey || regKey })
  log('AI embed returns vectors', emb.status === 200 && emb.json?.count === 2, `status ${emb.status}, count ${emb.json?.count}`)

  /* -- OpenAI compatibility -- */
  const compat = await req('POST', '/v1/chat/completions', {
    model: 'gpt-4o-mini', // unknown on purpose: should map to our default
    messages: [{ role: 'user', content: 'reply with: OK' }],
    max_tokens: 32,
  }, { 'X-API-Key': newKey || regKey })
  log('OpenAI-compat returns choices[0].message', compat.status === 200 && compat.json?.choices?.[0]?.message?.content !== undefined,
    compat.json?.choices?.[0]?.message?.content?.slice(0, 40) || `status ${compat.status}`)
  log('OpenAI-compat reports usage', typeof compat.json?.usage?.total_tokens === 'number', `${compat.json?.usage?.total_tokens} tokens`)

  /* -- regression: db items + events still fine -- */
  const item = await req('POST', '/api/v1/db/items', { title: 'v34 check', body: 'regression' }, AUTH)
  log('db item create still works', item.status === 200 || item.status === 201, `status ${item.status}`)

  /* -- summary -- */
  console.log(`\n${pass}/${pass + fail} passed, ${fail} failed`)
  console.log(JSON.stringify({ suite: 'v3.4', base: BASE, pass, fail, results }, null, 2))
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => { console.error('SUITE ERROR', e); process.exit(1) })