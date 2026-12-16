/* ============================================================
   FOCUSED test file (v4.8.6+) — what CHANGED, not everything.
   Run: bash tests/run-new.sh   (self-contained: temp build with the
   Turnstile shield off → these tests → production restored)
   Use this after a feature release. test-v4.mjs stays the full
   regression, for milestone days only.
   ============================================================ */
const BASE = process.env.UAS_BASE || 'https://universal-api-server-v4.ecomadebisi8-94e.workers.dev'
const RUN = Date.now().toString(36)
let passed = 0, failed = 0
const failures = []
function ok(name, good, detail = '') {
  if (good) { passed++; console.log(`✅ ${name}`) }
  else { failed++; failures.push(`- ${name} ${detail}`); console.log(`❌ ${name} — ${detail}`) }
}
async function req(method, path, { token, apiKey, body } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers['Authorization'] = `Bearer ${token}`
  if (apiKey) headers['X-API-Key'] = apiKey
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  let data = null
  try { data = await res.json() } catch { /* stream or empty */ }
  return { status: res.status, data }
}

async function main() {
  /* -- the AI agent (v4.8.5: multi-tool, self-heal, identity, verify) -- */
  console.log('— the agent: multi-tool, self-heal, identity, verification')
  const reg = await req('POST', '/api/v1/auth/register', {
    body: { email: `new${RUN}@example.com`, password: 'New-Test-123', name: 'New Tester', display_name: 'New Tester', age: 20, bio: 'biodata test', location: 'Abuja', occupation: 'builder', pronouns: 'they/them', birthday: '2006-01-01', website: 'https://example.com' },
  })
  ok('signup + default key', reg.status === 201 && !!reg.data?.default_api_key, `status ${reg.status}`)
  const key = reg.data?.default_api_key
  const token = reg.data?.access_token

  let r = await req('POST', '/api/v1/ai/agent', { apiKey: key, body: { content: 'who am i' } })
  ok('who_am_i: identity + biodata in one answer', /New Tester/.test(String(r.data?.reply ?? '')) && /age 20/.test(String(r.data?.reply ?? '')) && /Abuja/.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 120))

  r = await req('POST', '/api/v1/ai/agent', { apiKey: key, body: { content: 'list my api keys and tell me my ai quota' } })
  const names = (r.data?.tool_steps ?? []).map((s) => s.tool)
  ok('multi-intent: two tools in one message', names.includes('list_api_keys') && names.includes('get_ai_quota'), names.join(', '))
  ok('multi-intent: both real values present', /API key/.test(String(r.data?.reply ?? '')) && /quota today/.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 90))

  r = await req('POST', '/api/v1/ai/agent', { apiKey: key, body: { content: 'revoke the key with id deadbeef99' } })
  const chain = (r.data?.tool_steps ?? []).map((s) => `${s.tool}:${s.ok ? 'ok' : 'fail'}`)
  ok('self-heal: a wrong id lists the real keys', chain[0] === 'revoke_api_key:fail' && chain.includes('list_api_keys:ok'), chain.join(' → '))
  ok('the failure is reported, not swallowed', /⚠/.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 80))

  r = await req('POST', '/api/v1/ai/agent', { apiKey: key, body: { content: 'create an api key named new-feature-key' } })
  ok('create a named key: the key itself is shown once', String(r.data?.reply ?? '').includes('sk_') && /new-feature-key/.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 80))

  /* -- the smart model (v4.8.3–4.8.4: catalog, fallback, honest reporting) -- */
  console.log('— the smart model: catalog, answer, fallback')
  const models = await req('GET', '/api/v1/ai/models', {})
  ok('the catalog lists the real Groq models', (models.data?.models ?? []).some((m) => m.id === 'openai/gpt-oss-120b' && m.provider === 'external'), `models ${(models.data?.models ?? []).length}`)
  ok('the catalog reports the live default model', models.data?.default_chat_model === 'openai/gpt-oss-120b', String(models.data?.default_chat_model))

  r = await req('POST', '/api/v1/ai/chat', { apiKey: key, body: { messages: [{ role: 'user', content: 'in one short sentence, what is RAG?' }] } })
  ok('a plain chat answers on the smart model', r.status === 200 && String(r.data?.model ?? '').includes('gpt-oss'), `model ${r.data?.model}`)

  r = await req('POST', '/api/v1/ai/chat', { apiKey: key, body: { messages: [{ role: 'user', content: 'what is my occupation?' }] } })
  ok('a plain chat reads the saved biodata', /builder/i.test(String(r.data?.response ?? '')), String(r.data?.response ?? '').slice(0, 90))

  r = await req('POST', '/api/v1/ai/agent', { apiKey: key, body: { agent: true, content: 'what is my ai quota' } })
  ok('agent mode via /chat {agent:true}', (r.data?.tool_steps ?? []).some((s) => s.tool === 'get_ai_quota'), JSON.stringify(r.data?.tool_steps))

  /* -- profile settings (v4.8.6: read + merge) -- */
  console.log('— account settings: biodata read + merge')
  r = await req('GET', '/api/v1/profile/me', { token })
  ok('profile/me returns the signup biodata', (r.data?.biodata ?? {}).display_name === 'New Tester', JSON.stringify(r.data?.biodata))
  r = await req('PATCH', '/api/v1/profile/me', { token, body: { occupation: 'architect', age: 21 } })
  ok('PATCH merges only the sent fields', (r.data?.biodata ?? {}).occupation === 'architect' && (r.data?.biodata ?? {}).location === 'Abuja' && (r.data?.biodata ?? {}).age === 21, JSON.stringify(r.data?.biodata))
  r = await req('PATCH', '/api/v1/profile/me', { token, body: {} })
  ok('an empty PATCH is refused', r.status === 400, `status ${r.status}`)
  r = await req('GET', '/api/v1/profile/me', { token: null })
  ok('profile/me needs a session', r.status === 401, `status ${r.status}`)

  console.log(`\n=== RESULTS: ${passed} passed, ${failed} failed ===`)
  if (failures.length) { console.log('Failed tests:'); failures.forEach((f) => console.log('  ' + f)) }
  process.exit(failed ? 1 : 0)
}
main().catch((e) => { console.error('SUITE CRASHED:', e); process.exit(1) })
