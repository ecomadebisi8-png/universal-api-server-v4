/* ============================================================
   Universal API Server v3.6 — live test suite
   "The AI remembers": persistent conversations + user memory
   Run: node tests/test-v3.6.mjs
   Lessons baked in:
   - D1 read-after-write lags ~1s → poll fresh rows before asserting
   - AI calls cost neurons → few, short chat turns in this suite
   ============================================================ */

const BASE = 'https://universal-api-server-v3.ecomadebisi8-94e.workers.dev'
const RUN = 't36' + Date.now().toString(36)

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** D1 read-after-write lag: poll until the row shows up (max ~6s). */
async function pollFor(fn, ms = 6000) {
  const start = Date.now()
  while (Date.now() - start < ms) {
    const v = await fn()
    if (v) return v
    await sleep(500)
  }
  return null
}

async function main() {
  console.log(`\n=== Universal API Server v3.6 — live tests against ${BASE} ===\n`)

  /* -- 1. health + version -- */
  console.log('— health & version')
  let r = await req('GET', '/')
  ok('health 200', r.status === 200)
  ok('version is 3.6.0', r.data?.version === '3.6.0', `got ${r.data?.version}`)

  // NB: no trailing slash — Hono does not normalize "/api/v1/ai/" into the
  // sub-app root, so the trailing-slash variant falls to the events catch-all.
  r = await req('GET', '/api/v1/ai')
  ok('AI module map is v3.6 with memory endpoints (public)', r.status === 200 && r.data?.version === 'v3.6'
    && (r.data?.endpoints ?? []).some((e) => e.includes('/api/v1/ai/conversations')))

  /* -- 2. auth -- */
  console.log('— session')
  const email = `${RUN}@example.com`
  const password = 'TestPass-v36!'
  r = await req('POST', '/api/v1/auth/register', { body: { email, password } })
  ok('register 201', r.status === 201, `got ${r.status}`)
  const token = r.data?.access_token
  const defaultKey = r.data?.default_api_key
  ok('register returns default_api_key', !!defaultKey)

  /* -- 3. memory CRUD (deterministic) -- */
  console.log('— user memory CRUD')
  r = await req('POST', '/api/v1/ai/memory', { token, body: { content: 'Loves Chelsea FC and is building a universal API server' } })
  ok('explicit memory created 201', r.status === 201 && r.data?.memory?.content?.includes('Chelsea'))
  const memId = r.data?.memory?.id

  r = await req('POST', '/api/v1/ai/memory', { token, body: { content: 'Loves Chelsea FC and is building a universal API server' } })
  ok('exact-duplicate memory rejected 400', r.status === 400, `got ${r.status}`)
  r = await req('POST', '/api/v1/ai/memory', { token, body: { content: '' } })
  ok('empty memory rejected 400', r.status === 400)
  r = await req('POST', '/api/v1/ai/memory', { token, body: { content: 'x'.repeat(501) } })
  ok('over-long memory rejected 400', r.status === 400)

  r = await req('GET', '/api/v1/ai/memory', { token })
  ok('memory list contains the fact', (r.data?.memories ?? []).some((m) => m.id === memId))

  r = await req('GET', '/api/v1/ai/memory', { apiKey: defaultKey })
  ok('API key reads the OWNER memory (identity via key)', r.status === 200 && (r.data?.memories ?? []).some((m) => m.id === memId))

  r = await req('GET', '/api/v1/ai/memory')
  ok('memory requires identity → 401', r.status === 401)

  /* -- 4. conversation CRUD -- */
  console.log('— conversation CRUD')
  r = await req('POST', '/api/v1/ai/conversations', { token, body: { title: 'First persistent chat' } })
  ok('create conversation 201', r.status === 201, `got ${r.status}`)
  const convId = r.data?.conversation?.id
  ok('conversation has id + title', !!convId && r.data?.conversation?.title === 'First persistent chat')

  r = await req('POST', '/api/v1/ai/conversations', { token, body: { title: 'ignored', app_id: 'not-mine' } })
  ok('create with foreign app_id → 404', r.status === 404)

  r = await req('GET', '/api/v1/ai/conversations', { token })
  ok('list shows the conversation', (r.data?.conversations ?? []).some((c) => c.id === convId && c.message_count === 0))

  r = await req('PATCH', `/api/v1/ai/conversations/${convId}`, { token, body: { title: 'Renamed chat' } })
  ok('rename conversation 200', r.status === 200 && r.data?.title === 'Renamed chat')

  r = await req('GET', `/api/v1/ai/conversations/not-a-real-id`, { token })
  ok('foreign/unknown conversation → 404', r.status === 404)

  /* -- 5. chat persists into the conversation -- */
  console.log('— chat + persistence')
  r = await req('POST', '/api/v1/ai/chat', { token, body: { messages: [{ role: 'user', content: 'Say hello in five words.' }], max_tokens: 40, conversation_id: convId } })
  ok('chat with conversation 200', r.status === 200, `got ${r.status}`)
  ok('chat echoes conversation_id', r.data?.conversation_id === convId)
  ok('chat returns a reply', typeof r.data?.response === 'string' && r.data.response.length > 0)

  const persisted = await pollFor(async () => {
    const x = await req('GET', `/api/v1/ai/conversations/${convId}/messages`, { token })
    return x.status === 200 && x.data?.count >= 2 ? x : null
  })
  ok('user + assistant messages persisted (after D1 lag)', !!persisted)
  if (persisted) {
    const roles = persisted.data.messages.map((m) => m.role)
    ok('history has user then assistant', roles.includes('user') && roles.includes('assistant'))
    ok('history has no duplicates', new Set(roles).size === roles.length)
  }

  // Second turn: history is replayed server-side, the client sends only the new turn.
  r = await req('POST', '/api/v1/ai/chat', { token, body: { messages: [{ role: 'user', content: 'And in four words now.' }], max_tokens: 30, conversation_id: convId } })
  ok('second turn 200', r.status === 200)
  const grew = await pollFor(async () => {
    const x = await req('GET', `/api/v1/ai/conversations/${convId}/messages`, { token })
    return x.status === 200 && x.data?.count >= 4 ? x : null
  })
  ok('second turn persisted (4 messages)', !!grew)

  // list now reports message_count + last_message
  r = await req('GET', '/api/v1/ai/conversations', { token })
  const listed = (r.data?.conversations ?? []).find((c) => c.id === convId)
  ok('list reports message_count + last_message', listed?.message_count >= 4 && !!listed?.last_message)

  /* -- 6. memory actually reaches the model -- */
  console.log('— memory in context')
  // The user fact is in the system prompt; ask the model to use it. Soft check:
  // model outputs vary — we assert the pipeline (200 + reply) and log behavior.
  r = await req('POST', '/api/v1/ai/chat', { token, body: { messages: [{ role: 'user', content: 'Based on what you know about me, which football club do I support? Answer in three words.' }], max_tokens: 24, conversation_id: convId } })
  const recall = String(r.data?.response ?? '').toLowerCase()
  ok('chat with memory context 200', r.status === 200)
  console.log(`  ℹ️  model recall of stored fact: "${String(r.data?.response ?? '').slice(0, 80)}"`)
  ok('model recall includes the stored fact (soft)', recall.includes('chelsea'), recall.slice(0, 60))

  /* -- 7. auto memory extraction (every 4th user turn) -- */
  console.log('— auto memory extraction')
  const before = await req('GET', '/api/v1/ai/memory', { token })
  const beforeAuto = (before.data?.memories ?? []).filter((m) => m.auto).length
  // 2 more user turns (total 4 user turns in this conversation) → extraction fires
  for (const text of ['My favorite color is deep blue.', 'Remember: I am building SmartClip Vault in Kotlin.']) {
    r = await req('POST', '/api/v1/ai/chat', { token, body: { messages: [{ role: 'user', content: text }], max_tokens: 30, conversation_id: convId } })
    await sleep(400) // D1 lag between turns
  }
  const after = await pollFor(async () => {
    const x = await req('GET', '/api/v1/ai/memory', { token })
    const auto = (x.data?.memories ?? []).filter((m) => m.auto).length
    return auto > beforeAuto ? x : null
  })
  ok('auto-extracted memories appear (after D1 lag)', !!after, `before=${beforeAuto} after=${after ? after.data.memories.filter((m) => m.auto).length : '?'}`)

  /* -- 8. cross-device sync -- */
  console.log('— cross-device sync')
  // A "new device" = a fresh login for the SAME account.
  r = await req('POST', '/api/v1/auth/login', { body: { email, password } })
  const token2 = r.data?.access_token
  ok('second login 200', r.status === 200 && !!token2)
  const t2conv = await pollFor(async () => {
    const x = await req('GET', '/api/v1/ai/conversations', { token: token2 })
    return x.status === 200 && (x.data?.conversations ?? []).some((c) => c.id === convId) ? x : null
  })
  ok('same conversation visible from the second device', !!t2conv)
  const t2msgs = await req('GET', `/api/v1/ai/conversations/${convId}/messages`, { token: token2 })
  ok('same message history from the second device', t2msgs.status === 200 && t2msgs.data?.count >= 6)
  const t2mem = await req('GET', '/api/v1/ai/memory', { token: token2 })
  ok('same memory facts from the second device', t2mem.status === 200 && (t2mem.data?.memories ?? []).some((m) => m.id === memId))

  /* -- 9. isolation: another user cannot touch it -- */
  console.log('— ownership isolation')
  const otherEmail = `${RUN}b@example.com`
  r = await req('POST', '/api/v1/auth/register', { body: { email: otherEmail, password: password } })
  const tokenB = r.data?.access_token
  r = await req('GET', `/api/v1/ai/conversations/${convId}/messages`, { token: tokenB })
  ok('another user cannot read the conversation → 404', r.status === 404)
  r = await req('POST', '/api/v1/ai/chat', { token: tokenB, body: { messages: [{ role: 'user', content: 'hi' }], max_tokens: 16, conversation_id: convId } })
  ok('another user cannot chat in it → 404', r.status === 404)
  r = await req('GET', '/api/v1/ai/memory', { token: tokenB })
  ok('another user sees their own memory only', r.status === 200 && (r.data?.memories ?? []).length === 0)

  /* -- 10. backwards compatibility -- */
  console.log('— stateless compatibility')
  r = await req('POST', '/api/v1/ai/chat', { token: tokenB, body: { messages: [{ role: 'user', content: 'hi in three words' }], max_tokens: 16 } })
  ok('chat without conversation_id still works (stateless)', r.status === 200 && r.data?.conversation_id === null)
  r = await req('POST', '/api/v1/ai/chat', { token: tokenB, body: { messages: [{ role: 'user', content: 'hi' }], conversation_id: 'not-mine' } })
  ok('unknown conversation_id → 404', r.status === 404)
  r = await req('POST', '/api/v1/ai/chat', { apiKey: 'garbage', body: { messages: [{ role: 'user', content: 'hi' }] } })
  ok('garbage key → 401', r.status === 401)

  r = await req('POST', '/v1/chat/completions', { token: tokenB, body: { model: 'uas-default', messages: [{ role: 'user', content: 'hi in two words' }], max_tokens: 16 } })
  ok('OpenAI-compatible endpoint still 200', r.status === 200, `got ${r.status}`)

  r = await req('GET', '/api/v1/ai/quota', { token: tokenB })
  ok('quota endpoint 200', r.status === 200)

  /* -- 11. cleanup: rename/verify/delete conversation + remove memory -- */
  console.log('— delete paths')
  r = await req('DELETE', `/api/v1/ai/memory/${memId}`, { token })
  ok('delete explicit memory 200', r.status === 200)
  r = await req('GET', '/api/v1/ai/memory', { token })
  ok('memory gone from list', !(r.data?.memories ?? []).some((m) => m.id === memId))
  r = await req('DELETE', `/api/v1/ai/memory/${memId}`, { token })
  ok('delete same memory again → 404', r.status === 404)

  r = await req('DELETE', `/api/v1/ai/conversations/${convId}`, { token })
  ok('delete conversation 200', r.status === 200)
  const gone = await pollFor(async () => {
    const x = await req('GET', `/api/v1/ai/conversations/${convId}`, { token })
    return x.status === 404 ? x : null
  })
  ok('conversation 404 after delete (cascade messages)', !!gone)
  const msgsAfter = await req('GET', `/api/v1/ai/conversations/${convId}/messages`, { token })
  ok('messages cascade with the conversation', msgsAfter.status === 404)

  r = await req('DELETE', `/api/v1/ai/conversations/${convId}`, { token })
  ok('delete unknown conversation → 404', r.status === 404)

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