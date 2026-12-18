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
  ok('who_am_i: identity + biodata in one answer', /New Tester/.test(String(r.data?.reply ?? '')) && /20/.test(String(r.data?.reply ?? '')) && /Abuja/.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 120))

  r = await req('POST', '/api/v1/ai/agent', { apiKey: key, body: { content: 'list my api keys and tell me my ai quota' } })
  const names = (r.data?.tool_steps ?? []).map((s) => s.tool)
  ok('multi-intent: two tools in one message', names.includes('list_api_keys') && names.includes('get_ai_quota'), names.join(', '))
  ok('multi-intent: both real values present', /key/i.test(String(r.data?.reply ?? '')) && /(quota|token|usage|budget)/i.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 120))

  r = await req('POST', '/api/v1/ai/agent', { apiKey: key, body: { content: 'revoke the key with id deadbeef99' } })
  const chain = (r.data?.tool_steps ?? []).map((s) => `${s.tool}:${s.ok ? 'ok' : 'fail'}`)
  ok('self-heal: a wrong id lists the real keys', chain[0] === 'revoke_api_key:fail' && chain.includes('list_api_keys:ok'), chain.join(' → '))
  ok('the failure is reported, not swallowed', /⚠/.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 120))

  r = await req('POST', '/api/v1/ai/agent', { apiKey: key, body: { content: 'create an api key named new-feature-key' } })
  // the key itself is ALWAYS appended (shown once, never hidden by a paraphrase)
  const fullReply = String(r.data?.reply ?? '')
  const stepsDump = JSON.stringify((r.data?.tool_steps ?? []).map((s) => `${s.tool}:${s.ok}:${s.summary}:content=${String(s.content ?? '').slice(0, 160)}`))
  ok('create a named key: the key itself is shown once', fullReply.includes('sk_') && /new-feature-key/.test(fullReply) && /Save it now/.test(fullReply), `steps=${stepsDump} reply=${fullReply.slice(0, 300)}`)

  /* -- the smart model (v4.8.3–4.8.4: catalog, fallback, honest reporting) -- */
  console.log('— the smart model: catalog, answer, fallback')
  const models = await req('GET', '/api/v1/ai/models', {})
  ok('the catalog lists the real Groq models', (models.data?.models ?? []).some((m) => m.id === 'openai/gpt-oss-120b' && m.provider === 'external'), `models ${(models.data?.models ?? []).length}`)
  ok('the catalog reports the live default model', models.data?.default_chat_model === 'openai/gpt-oss-120b', String(models.data?.default_chat_model))

  r = await req('POST', '/api/v1/ai/chat', { apiKey: key, body: { messages: [{ role: 'user', content: 'in one short sentence, what is RAG?' }] } })
  // the smart model, OR the designed fallback when the provider is exhausted
  ok('a plain chat answers (smart model, or the local fallback)', r.status === 200 && (String(r.data?.model ?? '').includes('gpt-oss') || r.data?.fallback === 'local'), `model ${r.data?.model} fallback=${r.data?.fallback}`)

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

  /* -- the hidden admin group (v4.8.7) -- */
  console.log('— the admin group: invisible to normal users, real for admins')
  const tools = await req('GET', '/api/v1/ai/tools', { apiKey: key })
  const toolNames = (tools.data?.tools ?? []).map((t) => t.name)
  ok("a normal user's catalog has NO admin tools", toolNames.length > 0 && !toolNames.some((n) => n.startsWith('admin_')), toolNames.join(', '))
  r = await req('POST', '/api/v1/ai/agent', { apiKey: key, body: { content: 'server stats' } })
  ok('a normal user cannot reach admin actions', (r.data?.tool_steps ?? []).every((s) => !String(s.tool).startsWith('admin_')), JSON.stringify(r.data?.tool_steps))

  /* -- the conversational tail (v4.8.7): it TALKS, not dumps -- */
  console.log('— the agent answers in words')
  r = await req('POST', '/api/v1/ai/agent', { apiKey: key, body: { content: 'what is my ai quota today' } })
  const quotaReply = String(r.data?.reply ?? '')
  ok('the quota answer talks in words with real numbers', /(quota|budget|token|usage)/i.test(quotaReply) && /\d{3,}/.test(quotaReply) && !/^Done:/.test(quotaReply), quotaReply.slice(0, 140))

  /* -- v4.8.7 owner-side: the hidden admin group, really executed -- */
  console.log('— owner-side admin flow (grant → visible → refused)')
  const ownerEmail = 'ecomadebisi8@gmail.com'
  const ownerPassword = process.env.UAS_OWNER_PASSWORD || '@Temiloluwa1'
  const ownerLogin = await req('POST', '/api/v1/auth/login', { body: { email: ownerEmail, password: ownerPassword } })
  const ownerKey = ownerLogin.data?.default_api_key
  ok('the owner can sign in', ownerLogin.status === 200 && !!ownerKey, `status ${ownerLogin.status}`)
  if (ownerKey) {
    const tools = await req('GET', '/api/v1/ai/tools', { apiKey: ownerKey })
    ok("the owner's catalog carries the admin group", (tools.data?.tools ?? []).some((tt) => String(tt.name).startsWith('admin_')), `admin=${tools.data?.admin}`)

    r = await req('POST', '/api/v1/ai/agent', { apiKey: ownerKey, body: { content: 'server stats' } })
    ok('admin stats run through the router', (r.data?.tool_steps ?? []).some((s) => s.tool === 'admin_stats' && s.ok), JSON.stringify(r.data?.tool_steps))
    ok('the stats answer talks with real numbers', /users/.test(String(r.data?.reply ?? '')) && /\d/.test(String(r.data?.reply ?? '')) && !/^Done:/.test(String(r.data?.reply ?? '')), String(r.data?.reply ?? '').slice(0, 100))

    // v4.9.1: the owner must ALWAYS be in the admin user list, even a 1-row
    // window (the newest-500 window used to hide both owners behind ~700 junk
    // rows, which also 404'd the owner-delete guard on an undefined id)
    r = await req('GET', '/api/v1/admin/users?limit=1', { token: ownerLogin.data?.access_token })
    const tinyList = r.data?.users ?? []
    ok('the owner is in the user list even at limit=1', tinyList.some((u) => u.email === ownerEmail), `rows ${tinyList.length}`)
    const ownerUserIdFromList = tinyList.find((u) => u.email === ownerEmail)?.id
    ok('the merged row carries admin_level owner', tinyList.some((u) => u.email === ownerEmail && u.admin_level === 'owner'), JSON.stringify(tinyList.find((u) => u.email === ownerEmail)))

    // grant admin to a fresh user, then confirm the catalog grew, then revoke
    const targetEmail = `grant${Date.now()}@example.com`
    await req('POST', '/api/v1/auth/register', { body: { email: targetEmail, password: 'V487-Test-123' } })
    r = await req('POST', '/api/v1/ai/agent', { apiKey: ownerKey, body: { content: `grant admin to ${targetEmail}` } })
    ok('the owner grants admin in one ask', (r.data?.tool_steps ?? []).some((s) => s.tool === 'admin_grant_admin' && s.ok), JSON.stringify(r.data?.tool_steps))
    const targetLogin = await req('POST', '/api/v1/auth/login', { body: { email: targetEmail, password: 'V487-Test-123' } })
    const targetTools = await req('GET', '/api/v1/ai/tools', { apiKey: targetLogin.data?.default_api_key })
    ok('the granted admin now sees admin tools', (targetTools.data?.tools ?? []).some((tt) => String(tt.name).startsWith('admin_')), `admin=${targetTools.data?.admin}`)
    // v4.9.1: the guard is reachable again — the owner id comes from the
    // merged list, and deleting an owner still answers 409, never 404
    r = await req('DELETE', `/api/v1/admin/users/${ownerUserIdFromList}`, { token: targetLogin.data?.access_token, body: {} })
    ok('a full admin cannot delete an owner -> 409 target_is_owner', r.status === 409 && r.data?.code === 'target_is_owner', `got ${r.status}`)
    r = await req('POST', '/api/v1/ai/agent', { apiKey: targetLogin.data?.default_api_key, body: { content: 'grant admin to victim@example.com' } })
    ok('but a full admin CANNOT mint admins (owner-only)', (r.data?.tool_steps ?? []).some((s) => s.tool === 'admin_grant_admin' && !s.ok), JSON.stringify(r.data?.tool_steps))
    r = await req('POST', '/api/v1/ai/agent', { apiKey: ownerKey, body: { content: `revoke admin from ${targetEmail}` } })
    ok('the owner revokes the grant again', (r.data?.tool_steps ?? []).some((s) => s.tool === 'admin_revoke_admin' && s.ok), JSON.stringify(r.data?.tool_steps))
  }

  console.log(`\n=== RESULTS: ${passed} passed, ${failed} failed ===`)
  if (failures.length) { console.log('Failed tests:'); failures.forEach((f) => console.log('  ' + f)) }
  process.exit(failed ? 1 : 0)
}
main().catch((e) => { console.error('SUITE CRASHED:', e); process.exit(1) })
