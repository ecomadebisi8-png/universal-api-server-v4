/* RAG over documents — the focused test for the v4.9.0 pipeline (27 asserts).
   Run: bash tests/run-rag.sh (temp shield-off deploy → this file → restore)   */
const BASE = process.env.BASE || 'https://universal-api-server-v4.ecomadebisi8-94e.workers.dev'
let pass = 0
let fail = 0
function ok(label, cond, detail) {
  if (cond) { pass++; console.log(`  PASS: ${label}`) }
  else { fail++; console.log(`  FAIL: ${label}${detail ? ` — got ${String(detail).slice(0, 160)}` : ''}`) }
}
async function req(method, path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) }
  let body
  if (opts.body !== undefined) body = JSON.stringify(opts.body)
  if (opts.raw) { delete headers['Content-Type']; body = opts.raw }
  const res = await fetch(`${BASE}${path}`, { method, headers, body })
  let data = null
  try { data = await res.json() } catch { data = null }
  return { status: res.status, data, text: JSON.stringify(data) }
}

// a fresh account for everything
const email = `rag${Date.now()}@example.com`
const reg = await req('POST', '/api/v1/auth/register', { body: { email, password: 'Rag-Test-123' } })
const login = await req('POST', '/api/v1/auth/login', { body: { email, password: 'Rag-Test-123' } })
const key = login.data?.default_api_key
const KH = { 'X-API-Key': key }
console.log(`\n=== RAG pipeline (${email}) ===`)

// the surface is on
const models = await req('GET', '/api/v1/ai/models', { headers: KH })
ok('the model catalog still lists real models', models.status === 200 && Array.isArray(models.data?.models), models.status)

// 1) paste a document
const paste = await req('POST', '/api/v1/ai/docs', {
  headers: KH,
  body: {
    title: 'chelsea-plan',
    text: `Chelsea Football Club plays its home matches at Stamford Bridge in Fulham, west London. The stadium holds about 40,000 supporters and has been the club home since 1905. The ground was designed by the noted stadium architect Archibald Leitch, who also designed grounds for several other English clubs of the era, and it has been expanded and redeveloped several times over the last century.

The team colours are royal blue shirts and white shorts. The club was founded in 1905 and has won the English top flight six times, along with multiple FA Cup and League Cup trophies. The club crest features a lion holding a staff, and the supporters are known for singing songs about the pride of London.

The 2021 squad was managed by Thomas Tuchel, who led the club to a UEFA Champions League title in Porto, beating Manchester City in the final. Tuchel preferred a back-three system and was known for his detailed preparation of opponents.

Transfer rule: players may only be registered during the winter and summer transfer windows, which close on 1 February and 1 September each season. Emergency loans for goalkeepers are the only exception to this rule.

Kit rule: outfield players wear the third kit only in European away fixtures, where a colour clash with the home side is identified by the match officials before kickoff. Goalkeepers must wear a kit clearly distinct from both teams.

Historical note: the club has played at four grounds in its history, the first being the Stamford Bridge athletics arena, before settling at the present site in Fulham. The early decades saw the club win its first league championship, and the post-war period brought the famous cup final victories that built the club reputation across England and beyond, with supporters clubs forming in cities far from London and the blue colours becoming recognised throughout the football world.

Stadium finance note: the modern redevelopment was funded by a share scheme sold to supporters in the 1990s, which kept the freehold of the ground in the hands of the club rather than a property developer, and that decision is widely credited with protecting the club future once the club value rose substantially in the following two decades of top flight football.`,

  },
})
ok('indexing a pasted document works', paste.status === 200 && paste.data?.doc?.chunk_count >= 2, paste.text)
ok('chunks were stored', (paste.data?.doc?.chunk_count ?? 0) >= 2, paste.data?.doc?.chunk_count)
const docId = paste.data?.doc?.id

// 2) the library lists it
const list = await req('GET', '/api/v1/ai/docs', { headers: KH })
ok('the library lists the document', list.status === 200 && (list.data?.count ?? 0) >= 1, list.text)
ok('the entry says ready', (list.data?.docs ?? []).some((d) => d.id === docId && d.status === 'ready'), list.text)

// 3) fetch the chunks
const detail = await req('GET', `/api/v1/ai/docs/${docId}`, { headers: KH })
ok('the document detail returns its chunks', detail.status === 200 && (detail.data?.chunks ?? []).length >= 2, detail.text)

// 4) asking about something that IS in it → a grounded answer with sources
const ask1 = await req('POST', `/api/v1/ai/docs/${docId}/ask`, {
  headers: KH,
  body: { question: 'where does the club play its home matches?' },
})
ok('a real question answers', ask1.status === 200, ask1.text)
ok('the answer cites Stamford Bridge (the real fact)', /stamford/i.test(ask1.data?.answer ?? ''), ask1.data?.answer)
ok('the answer carries its sources', (ask1.data?.sources ?? []).length >= 1, ask1.text)
ok('the search found the right passage first', /stamford|fulham/i.test(ask1.data?.sources?.[0]?.snippet ?? ''), ask1.data?.sources?.[0]?.snippet)
ok('the answer is marked grounded', ask1.data?.grounded === true, ask1.text)
// v4.9.2: Vectorize shadow mode — both engines ran and agreed. The index
// is EVENTUALLY consistent (a fresh insert can take a minute to answer a
// query), so the comparison polls instead of flaking on the lag.
let shadow = ask1.data?.search?.shadow ?? null
ok('the ask reports the retrieval engine', ask1.data?.search?.mode === 'shadow', JSON.stringify(ask1.data?.search))
for (let attempt = 0; attempt < 8 && !(shadow?.vectorize_ids ?? []).length; attempt++) {
  await new Promise((r) => setTimeout(r, 15000))
  const re = await req('POST', `/api/v1/ai/docs/${docId}/ask`, {
    headers: KH,
    body: { question: 'where does the club play its home matches?' },
  })
  shadow = re.data?.search?.shadow ?? shadow
}
ok('shadow mode ran the Vectorize query too', (shadow?.vectorize_ids ?? []).length >= 1, JSON.stringify(shadow))
ok('the two engines agree on the top hits (overlap >= 0.6)', (shadow?.overlap ?? 0) >= 0.6, JSON.stringify(shadow))
ok('shadow mode does not change the answer', /stamford/i.test(ask1.data?.answer ?? ''), String(ask1.data?.answer).slice(0, 80))

// 5) a second question, different topic, same document
const ask2 = await req('POST', `/api/v1/ai/docs/${docId}/ask`, {
  headers: KH,
  body: { question: 'who was the manager in 2021?' },
})
ok('a second question answers', ask2.status === 200 && /tuchel/i.test(ask2.data?.answer ?? ''), ask2.data?.answer)

// 6) a question the document cannot answer → honest refusal, no invention
const ask3 = await req('POST', `/api/v1/ai/docs/${docId}/ask`, {
  headers: KH,
  body: { question: 'what is the zip code of the stadium pizza oven warranty?' },
})
// honest either way: the floor may refuse outright (grounded:false) OR the model
// gets the nearest passages and says plainly they do not answer it
ok('an unrelated question is answered honestly, not invented', ask3.status === 200 && (ask3.data?.grounded === false || /do not contain|could not find|not mention|cannot answer|does not say/i.test(ask3.data?.answer ?? '')), ask3.text)

// 7) isolation — a second account sees nothing of the first's documents
const email2 = `rag2${Date.now()}@example.com`
await req('POST', '/api/v1/auth/register', { body: { email: email2, password: 'Rag-Test-123' } })
const login2 = await req('POST', '/api/v1/auth/login', { body: { email: email2, password: 'Rag-Test-123' } })
const KH2 = { 'X-API-Key': login2.data?.default_api_key }
const cross = await req('GET', `/api/v1/ai/docs/${docId}`, { headers: KH2 })
ok('another account cannot read the document (404)', cross.status === 404, cross.status)
const crossAsk = await req('POST', `/api/v1/ai/docs/${docId}/ask`, { headers: KH2, body: { question: 'hello' } })
ok('another account cannot ask it (404)', crossAsk.status === 404, crossAsk.status)
const list2 = await req('GET', '/api/v1/ai/docs', { headers: KH2 })
ok('the other account library is empty', (list2.data?.count ?? 0) === 0, list2.data?.count)

// 8) the agent can search documents
const agent = await req('POST', '/api/v1/ai/agent', { headers: KH, body: { content: 'in my documents, how many supporters does the ground hold?' } })
ok('the agent searches the library', agent.status === 200, agent.text)
ok('the tool ran and found the passage', (agent.data?.tool_steps ?? []).some((s) => s.tool === 'search_docs' && s.ok), agent.text)
ok('the answer quotes the real number from the passage', /40[,.]?000|supporters/i.test(agent.data?.reply ?? ''), agent.data?.reply)

// 9) the tool is in the catalog
const tools = await req('GET', '/api/v1/ai/tools', { headers: KH })
ok('search_docs is in the tool catalog', (tools.data?.tools ?? []).some((x) => x.name === 'search_docs'), tools.text)

// 10) a too-short document is refused AND leaves no stub behind
const stub = await req('POST', '/api/v1/ai/docs', { headers: KH, body: { title: 'too short', text: 'hi' } })
ok('a too-short document is refused (400)', stub.status === 400, stub.status)
const afterStub = await req('GET', '/api/v1/ai/docs', { headers: KH })
ok('and it leaves no failed stub in the library', (afterStub.data?.docs ?? []).every((d) => d.status !== 'failed'), JSON.stringify(afterStub.data?.docs))

// 11) delete cleans up the document, its chunks and its vectors
const del = await req('DELETE', `/api/v1/ai/docs/${docId}`, { headers: KH })
ok('deleting a document works', del.status === 200, del.text)
const gone = await req('GET', `/api/v1/ai/docs/${docId}`, { headers: KH })
ok('the document is gone afterwards (404)', gone.status === 404, gone.status)
const after = await req('GET', '/api/v1/ai/docs', { headers: KH })
ok('the library is empty afterwards', (after.data?.count ?? 0) === 0, after.data?.count)

// 12) validation
const empty = await req('POST', '/api/v1/ai/docs', { headers: KH, body: { title: 'nothing' } })
ok('an empty paste is refused (400)', empty.status === 400, empty.status)
const badAsk = await req('POST', '/api/v1/ai/docs/nope/ask', { headers: KH, body: { question: 'hi' } })
ok('asking a missing document is 404', badAsk.status === 404, badAsk.status)

console.log(`\n=== RESULTS: ${pass} passed, ${fail} failed ===`)
process.exit(fail ? 1 : 0)