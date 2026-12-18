/* ============================================================
   AI documents — RAG over the caller's own files (v4.9.0)
   ─────────────────────────────────────────────────────────────
   POST /ai/docs            upload raw bytes (any text format / pdf)
                            or paste { title, text }
   GET  /ai/docs            the caller's library
   GET  /ai/docs/:id        one document + its chunks
   DELETE /ai/docs/:id      document + chunks + vectors
   POST /ai/docs/:id/ask    { question, conversation_id? } → a grounded
                            answer that QUOTES the passages it used

   Every tool runs as the caller; documents are never shared between
   accounts. AI_DOCS_ENABLED=false turns uploads and asks off.
   ============================================================ */

import { Hono } from 'hono'
import type { Bindings, Variables } from '../types'
import { authOrApiKey } from '../middleware/auth'
import { parseJson } from '../lib/request'
import { DEFAULT_CHAT_MODEL, extractText, extractUsage, runChat, type ChatMessage } from '../lib/ai'
import { externalEnabled, externalChat, chatWithFallback } from '../lib/ai-external'
import { buildChatContext, buildProfileContext } from '../lib/ai-memory'
import { checkQuota, ensureAiUsageTable, recordUsage } from '../lib/ai-quota'
import { adminLevelOf } from '../lib/ai-tools'
import { getConversationRow, insertMessageRow } from '../lib/db'
import { publishEvent } from '../lib/events'
import {
  EMBED_QUERY_PREFIX,
  MAX_DOC_BYTES,
  chunkText,
  countDocRows,
  deleteDocCascade,
  deleteVectors,
  encodeEmbedding,
  ensureDocTables,
  extractDocText,
  getDocRow,
  insertChunk,
  insertDoc,
  insertVector,
  listDocChunkIds,
  listDocRows,
  markDocFailed,
  markDocReady,
  searchChunks,
  upsertVectors,
  vectorizeMode,
} from '../lib/ai-docs'

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>()
app.use('*', authOrApiKey)

/** Embed a batch of texts with the local embedding model. */
async function embedTexts(c: any, texts: string[]): Promise<number[][]> {
  const model = c.env.DEFAULT_EMBED_MODEL || '@cf/baai/bge-m3'
  const res = await c.env.AI.run(model, { text: texts })
  const data = (res as any)?.data ?? []
  return data.map((d: any) => (Array.isArray(d) ? d : d?.embedding) as number[])
}

const docsOn = (c: any) => c.env.AI_DOCS_ENABLED !== 'false'

/* -- the library ---------------------------------------------------- */
app.get('/', async (c) => {
  const who = caller(c)
  await ensureDocTables(c.env.DB)
  const docs = await listDocRows(c.env.DB, who.userId ?? '')
  return c.json({
    status: 'ok',
    enabled: docsOn(c),
    count: docs.length,
    docs: docs.map((d) => ({
      id: d.id, title: d.title, kind: d.kind, source: d.source, bytes: d.bytes,
      status: d.status, chunk_count: d.chunk_count, error: d.error, created_at: d.created_at,
    })),
  })
})

app.get('/:id', async (c) => {
  const who = caller(c)
  const doc = await getDocRow(c.env.DB, who.userId ?? '', c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found (must be one you own)' }, 404)
  const { results } = await c.env.DB.prepare(
    `SELECT position, text FROM ai_doc_chunks WHERE doc_id = ? AND user_id = ? ORDER BY position LIMIT 60`
  ).bind(doc.id, who.userId).all<{ position: number; text: string }>()
  return c.json({
    status: 'ok',
    doc: { id: doc.id, title: doc.title, kind: doc.kind, status: doc.status, chunk_count: doc.chunk_count, created_at: doc.created_at },
    chunks: results ?? [],
  })
})

app.delete('/:id', async (c) => {
  const who = caller(c)
  const doc = await getDocRow(c.env.DB, who.userId ?? '', c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found (must be one you own)' }, 404)
  // v4.9.2: read the chunk ids BEFORE the cascade (the index rows go too)
  const chunkIds = await listDocChunkIds(c.env.DB, who.userId ?? '', doc.id)
  await deleteDocCascade(c.env.DB, who.userId ?? '', doc.id)
  await deleteVectors(c.env, chunkIds)
  await publishEvent(c.env.DB, who.userId ?? '', 'ai.doc_deleted', { doc_id: doc.id })
  return c.json({ status: 'ok', deleted: doc.id })
})

/* -- upload (raw bytes or pasted text) ------------------------------- */
app.post('/', async (c) => {
  const who = caller(c)
  if (!who.userId) return c.json({ error: 'Sign in or use an account-scoped API key' }, 401)
  if (!docsOn(c)) return c.json({ error: 'AI documents are disabled on this server', enabled: false }, 503)
  if (!c.env.AI) return c.json({ error: 'Workers AI binding missing on this worker' }, 503)
  await ensureDocTables(c.env.DB)

  const contentType = c.req.header('Content-Type') ?? ''
  let title = ''
  let text = ''
  let kind = 'text'
  let bytes = 0

  if (contentType.includes('application/json')) {
    // pasted text: { title, text }
    const body = await parseJson<{ title?: string; text?: string }>(c)
    title = String(body?.title ?? '').slice(0, 120)
    text = String(body?.text ?? '')
    if (!text.trim()) return c.json({ error: 'Paste some text first' }, 400)
  } else {
    // raw upload: the bytes ARE the body, the filename rides in a header
    const buf = await c.req.arrayBuffer()
    bytes = buf.byteLength
    if (bytes === 0) return c.json({ error: 'The upload was empty' }, 400)
    if (bytes > MAX_DOC_BYTES) return c.json({ error: `Too large — the limit is ${Math.floor(MAX_DOC_BYTES / 1024 / 1024)}MB` }, 413)
    title = String(c.req.header('X-Doc-Title') ?? 'untitled').slice(0, 120)
    const extracted = await extractDocText(buf, c.req.header('X-Doc-Name') ?? '', contentType)
    text = extracted.text
    kind = extracted.kind
    if (!text.trim()) return c.json({ error: 'No text could be extracted from that file' }, 400)
  }

  const docId = await insertDoc(c.env.DB, who.userId, { title: title || 'untitled', kind, source: contentType.includes('json') ? 'paste' : 'upload', bytes })
  try {
    const chunks = chunkText(text)
    if (chunks.length === 0) {
      // no usable text → remove the row entirely, so the library never
      // keeps an empty 'failed' stub (it was failing the library count)
      await deleteDocCascade(c.env.DB, who.userId, docId)
      return c.json({ error: 'That document had no usable text (too short after chunking)' }, 400)
    }
    // embed every chunk (batched, in the order they were chunked)
      const vecs: number[][] = []
        for (let i = 0; i < chunks.length; i += 16) {
        vecs.push(...await embedTexts(c, chunks.slice(i, i + 16).map((x) => x.text)))
        }
      const indexEntries: { chunkId: string; userId: string; docId: string; position: number; values: number[] }[] = []
        for (let i = 0; i < chunks.length; i++) {
        const chunkId = await insertChunk(c.env.DB, who.userId, docId, chunks[i])
        const vec = vecs[i]
          if (Array.isArray(vec) && vec.length > 0) {
          await insertVector(c.env.DB, who.userId, docId, chunkId, encodeEmbedding(vec))
          // v4.9.2: the index rides along — same vectors, same 1024-dim space.
          // Best-effort: if Vectorize is down the D1 rows are still the truth.
          indexEntries.push({ chunkId, userId: who.userId, docId, position: chunks[i].position, values: vec })
          }
        }
      await upsertVectors(c.env, indexEntries)
    await markDocReady(c.env.DB, docId, chunks.length)
    await publishEvent(c.env.DB, who.userId, 'ai.doc_indexed', { doc_id: docId, chunks: chunks.length, kind })
    return c.json({
      status: 'ok',
      doc: { id: docId, title: title || 'untitled', kind, chunk_count: chunks.length, status: 'ready' },
    })
  } catch (e) {
    await markDocFailed(c.env.DB, docId, e instanceof Error ? e.message : String(e))
    return c.json({ error: 'Indexing failed', message: e instanceof Error ? e.message : String(e) }, 500)
  }
})

/* -- ask (grounded, with the passages quoted) ------------------------ */
app.post('/:id/ask', async (c) => {
  const who = caller(c)
  if (!who.userId) return c.json({ error: 'Sign in or use an account-scoped API key' }, 401)
  if (!docsOn(c)) return c.json({ error: 'AI documents are disabled on this server', enabled: false }, 503)
  const body = await parseJson<{ question?: string; conversation_id?: string }>(c)
  const question = String(body?.question ?? '').trim()
  if (!question) return c.json({ error: 'Ask a question' }, 400)
  const doc = await getDocRow(c.env.DB, who.userId, c.req.param('id'))
  if (!doc) return c.json({ error: 'Document not found (must be one you own)' }, 404)

  // the quota is the same one chat uses, so one budget covers everything
  const keyId = c.get('apiKey')?.id ?? `jwt:${who.userId}`
  const keyClass = c.get('apiKey')?.key_class === 'owner' ? 'owner' : 'standard'
  const level = await adminLevelOf(c.env.DB, c.env as any, who.userId, (c.get('user') as any)?.email)
  const exempt = c.env.AI_QUOTA_ADMIN_UNLIMITED !== 'false' && (level === 'owner' || level === 'admin')
  if (!exempt) {
    const verdict = await checkQuota(c.env.DB, keyId, keyClass)
    if (!verdict.ok) {
      c.header('Retry-After', String(verdict.retry_after_seconds))
      return c.json({ error: 'Daily AI quota exceeded', remaining_tokens: verdict.remaining }, 429)
    }
  }

  // 1) embed the question with the query instruction (bge does better with it)
  const qvec = (await embedTexts(c, [EMBED_QUERY_PREFIX + question]))[0]
  if (!qvec?.length) return c.json({ error: 'The embedding model is unavailable right now' }, 502)
  // 2) the nearest passages (v4.9.2: the engine is chosen per request by
    //    RAG_VECTORIZE — 'shadow' runs D1 + Vectorize and reports the comparison)
  const hits = await searchChunks(c.env.DB, who.userId, qvec, { docId: doc.id, limit: 5, query: question, env: c.env })
  const best = hits[0]?.score ?? 0
  if (hits.length === 0 || best < 0.25) {
    // honesty first: no relevant passage, no invented answer
    return c.json({
      status: 'ok',
      answer: `I could not find anything about that in "${doc.title}" (the closest passage scored ${best.toFixed(2)}). Try asking about a topic the document actually covers.`,
      sources: [],
      grounded: false,
    })
  }

  // 3) answer ONLY from those passages, quoting them
  const passages = hits.map((h, i) => `[${i + 1}] (from "${h.title}", chunk ${h.position})\n${h.text}`).join('\n\n---\n\n')
  const wire: ChatMessage[] = [
    { role: 'system', content: 'You answer questions using ONLY the passages below. Quote or paraphrase them, cite them as [1], [2]… If the passages do not contain the answer, say so plainly — never fill gaps with outside knowledge.' },
    { role: 'user', content: `The document is "${doc.title}".\n\nPassages:\n${passages}\n\nQuestion: ${question}` },
  ]
  let result: unknown
  let usedModel = DEFAULT_CHAT_MODEL
  if (externalEnabled(c.env)) {
    const out = await chatWithFallback(c.env, wire, { max_tokens: 1024, temperature: 0.2 },
      (msgs, o) => runChat(c.env.AI!, { messages: msgs, model: DEFAULT_CHAT_MODEL, max_tokens: o.max_tokens ?? 1024, temperature: 0.2 }))
    result = out.result
    usedModel = out.fallback ? DEFAULT_CHAT_MODEL : String(c.env.EXTERNAL_AI_MODEL)
  } else {
    result = await runChat(c.env.AI!, { messages: wire, model: DEFAULT_CHAT_MODEL, max_tokens: 1024, temperature: 0.2 })
  }
  const usage = extractUsage(result)
  await recordUsage(c.env.DB, keyId, who.userId, usage)
  const answer = (extractText(result) ?? '').trim()

  // 4) persist both turns when a chat was chosen (same rule as /ai/chat)
  const conversationId = body?.conversation_id ?? null
  if (conversationId) {
    const conv = await getConversationRow(c.env.DB, conversationId, who.userId)
    if (conv) {
      await insertMessageRow(c.env.DB, conversationId, who.userId, 'user', question)
      await insertMessageRow(c.env.DB, conversationId, who.userId, 'assistant', answer, usedModel, usage as never)
    }
  }
  await publishEvent(c.env.DB, who.userId, 'ai.doc_asked', { doc_id: doc.id, hits: hits.length, best_score: Number(best.toFixed(3)) })

  return c.json({
    status: 'ok',
    answer: answer || '(the model gave no answer — try rephrasing)',
    model: usedModel,
    grounded: true,
    sources: hits.map((h) => ({
      chunk_id: h.chunk_id, title: h.title, position: h.position, score: Number(h.score.toFixed(3)),
      snippet: h.text.slice(0, 240),
    })),
    // v4.9.2: which engine answered, and (in shadow mode) the proof both
    // engines agreed — the suite asserts on this before the 'on' cut-over
    search: {
      mode: vectorizeMode(c.env),
      ...(hits[0]?.shadow ? { shadow: hits[0].shadow } : {}),
    },
    usage,
    conversation_id: conversationId,
  })
})

/** The identity, from either credential. */
function caller(c: any): { userId: string | null } {
  const user = c.get('user')
  const key = c.get('apiKey')
  return { userId: user?.sub ?? key?.user_id ?? null }
}

export default app
export { ensureDocTables, countDocRows }