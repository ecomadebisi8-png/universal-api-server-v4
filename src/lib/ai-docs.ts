/* ============================================================
   AI documents — RAG over the caller's own files (v4.9.0)
   ─────────────────────────────────────────────────────────────
   Flow (bytes never touch the AI, only the extracted text does):
     1. upload (raw bytes, or pasted text)        POST /ai/docs
     2. text is extracted (pdf/txt/md/csv/code)
     3. the text is chunked (~1500 chars, 200 overlap, paragraph-aware)
     4. every chunk is embedded (bge-m3, 1024 dims) and stored
     5. ask → the question is embedded, the nearest chunks are found by
        cosine, and the model answers ONLY from those passages, quoting them

   Storage:
     ai_docs         one row per document (title, source, size, status)
     ai_doc_chunks   one row per chunk (position + text, always kept so
                     answers can quote the exact passage)
     ai_doc_vectors  chunk_id → the embedding, base64 Float32 (5.5KB a chunk)
   Vectors live in D1 as base64 Float32 and the cosine runs in the Worker —
   honest for a personal library (hundreds of chunks). To grow past that,
   swap the search function for a Vectorize binding; nothing else changes.

   Kill switch: AI_DOCS_ENABLED=false disables uploads AND asks.
   ============================================================ */

import type { D1Database } from '@cloudflare/workers-types'

export const CHUNK_CHARS = 1500
export const CHUNK_OVERLAP = 200
export const MAX_DOC_BYTES = 8 * 1024 * 1024 // 8MB, matches Cloudflare's request body room
export const EMBED_DIMS = 1024

/* -- text extraction ------------------------------------------------ */

/** Extract plain text from an uploaded file. Returns the text and a hint. */
export async function extractDocText(
  bytes: ArrayBuffer,
  filename: string,
  contentType: string
): Promise<{ text: string; kind: string }> {
  const name = (filename || '').toLowerCase()
  const looksPdf = contentType.includes('pdf') || name.endsWith('.pdf')
  if (looksPdf) {
    const { extractText, getDocumentProxy } = await import('unpdf')
    const pdf = await getDocumentProxy(new Uint8Array(bytes))
    const { text } = await extractText(pdf, { mergePages: true })
    return { text, kind: 'pdf' }
  }
  // everything else is treated as text (md/txt/csv/json/code/html)
  const text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(bytes)
  const kind = name.endsWith('.md') ? 'markdown'
    : name.endsWith('.csv') ? 'csv'
    : name.endsWith('.json') ? 'json'
    : name.endsWith('.html') || name.endsWith('.htm') ? 'html'
    : 'text'
  return { text, kind }
}

/** Tidy raw text before chunking: normalise whitespace, drop empty runs. */
export function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\t\f\v]+/g, ' ')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .trim()
}

/* -- chunking ------------------------------------------------------- */

export interface DocChunk {
  position: number
  text: string
}

/** Paragraph-aware chunking with overlap, so a question whose answer spans
    a boundary still finds it. */
export function chunkText(text: string, size = CHUNK_CHARS, overlap = CHUNK_OVERLAP): DocChunk[] {
  const src = normalizeText(text)
  if (!src) return []
  const paras = src.split('\n\n').filter((p) => p.trim().length > 0)
  const chunks: DocChunk[] = []
  let current = ''
  for (const para of paras) {
    if (current && current.length + para.length + 2 > size) {
      chunks.push({ position: chunks.length, text: current.trim() })
      // carry the tail of the previous chunk forward as overlap
      current = current.slice(Math.max(0, current.length - overlap))
      if (current && !current.endsWith('\n\n')) current += '\n\n'
    }
    current += (current ? '\n\n' : '') + para
    // a single paragraph longer than the window is hard-split
    while (current.length > size * 1.5) {
      chunks.push({ position: chunks.length, text: current.slice(0, size).trim() })
      current = current.slice(size - overlap)
    }
  }
  if (current.trim()) chunks.push({ position: chunks.length, text: current.trim() })
  return chunks.filter((c) => c.text.length > 40)
}

/* -- vectors -------------------------------------------------------- */

/** base64 of the Float32 bytes — 4096 bytes → ~5.5KB of base64 a chunk. */
export function encodeEmbedding(vec: number[]): string {
  const buf = new Float32Array(vec.length)
  for (let i = 0; i < vec.length; i++) buf[i] = vec[i]
  let bin = ''
  const bytes = new Uint8Array(buf.buffer)
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

export function decodeEmbedding(b64: string): Float32Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Float32Array(bytes.buffer)
}

export function cosine(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length)
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (na === 0 || nb === 0) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

/** The bge-family instruction that makes queries match passages. */
export const EMBED_QUERY_PREFIX = 'Represent this sentence for searching relevant passages: '

/* -- storage -------------------------------------------------------- */

export interface DocRow {
  id: string
  user_id: string
  title: string
  kind: string
  source: string
  bytes: number
  status: string
  chunk_count: number
  error: string | null
  created_at: string
}

export async function ensureDocTables(db: D1Database): Promise<void> {
  await db.prepare(`CREATE TABLE IF NOT EXISTS ai_docs (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'text',
    source TEXT NOT NULL DEFAULT 'upload',
    bytes INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'processing',
    chunk_count INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_ai_docs_user ON ai_docs(user_id, created_at DESC)`).run()
  await db.prepare(`CREATE TABLE IF NOT EXISTS ai_doc_chunks (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    doc_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    text TEXT NOT NULL,
    tokens INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_ai_chunks_doc ON ai_doc_chunks(doc_id, position)`).run()
  await db.prepare(`CREATE TABLE IF NOT EXISTS ai_doc_vectors (
    chunk_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    doc_id TEXT NOT NULL,
    embedding TEXT NOT NULL
  )`).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_ai_vectors_user ON ai_doc_vectors(user_id, doc_id)`).run()
}

export async function insertDoc(db: D1Database, userId: string, doc: {
  title: string; kind: string; source: string; bytes: number
}): Promise<string> {
  const row = await db.prepare(
    `INSERT INTO ai_docs (user_id, title, kind, source, bytes) VALUES (?, ?, ?, ?, ?) RETURNING id`
  ).bind(userId, doc.title, doc.kind, doc.source, doc.bytes).first<{ id: string }>()
  return String((row as { id: string }).id)
}

export async function markDocReady(db: D1Database, docId: string, chunkCount: number) {
  await db.prepare(`UPDATE ai_docs SET status = 'ready', chunk_count = ? WHERE id = ?`).bind(chunkCount, docId).run()
}

export async function markDocFailed(db: D1Database, docId: string, error: string) {
  await db.prepare(`UPDATE ai_docs SET status = 'failed', error = ? WHERE id = ?`).bind(error.slice(0, 300), docId).run()
}

export async function listDocRows(db: D1Database, userId: string, limit = 50): Promise<DocRow[]> {
  const { results } = await db.prepare(
    `SELECT id, user_id, title, kind, source, bytes, status, chunk_count, error, created_at
     FROM ai_docs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`
  ).bind(userId, limit).all<DocRow>()
  return results ?? []
}

export async function getDocRow(db: D1Database, userId: string, docId: string): Promise<DocRow | null> {
  return await db.prepare(
    `SELECT id, user_id, title, kind, source, bytes, status, chunk_count, error, created_at
     FROM ai_docs WHERE id = ? AND user_id = ? LIMIT 1`
  ).bind(docId, userId).first<DocRow>() ?? null
}

export async function insertChunk(db: D1Database, userId: string, docId: string, c: DocChunk): Promise<string> {
  const row = await db.prepare(
    `INSERT INTO ai_doc_chunks (doc_id, user_id, position, text, tokens) VALUES (?, ?, ?, ?, ?) RETURNING id`
  ).bind(docId, userId, c.position, c.text, Math.ceil(c.text.length / 4)).first<{ id: string }>()
  return String((row as { id: string }).id)
}

export async function insertVector(db: D1Database, userId: string, docId: string, chunkId: string, embedding: string) {
  await db.prepare(`INSERT INTO ai_doc_vectors (chunk_id, user_id, doc_id, embedding) VALUES (?, ?, ?, ?)`)
    .bind(chunkId, userId, docId, embedding).run()
}

export interface HitRow {
  chunk_id: string
  doc_id: string
  title: string
  position: number
  text: string
  score: number
  /** v4.9.2 shadow mode: the Vectorize-vs-D1 comparison, carried on the top
      hit so the suite can prove the two engines agree before the cut-over */
  shadow?: { vectorize_ids: string[]; d1_ids: string[]; overlap: number }
}


/* Hybrid ranking (v4.9.0) -------------------------------------------------
   Cosine alone answered "where does the club PLAY its HOME matches?" with
   the KIT-RULE passage, because bge-m3 associates home↔away strongly — the
   passage that literally says "plays its home matches at Stamford Bridge"
   lost. The fix is the standard one used by every production RAG system:
   keep the dense vector score and ADD a small lexical (keyword) bonus, so a
   chunk that also contains the query's own words wins ties and near-ties. */
const STOPWORDS = new Set(['the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'of', 'for', 'and', 'or', 'to', 'in', 'on', 'at', 'it', 'its', 'my', 'your', 'me', 'i', 'do', 'does', 'did', 'what', 'where', 'who', 'whom', 'which', 'that', 'this', 'these', 'those', 'with', 'about', 'from', 'by', 'as', 'so', 'if', 'then', 'than', 'can', 'could', 'would', 'should', 'shall', 'will', 'may', 'might', 'must', 'not', 'no', 'yes', 'how', 'why', 'when', 'there', 'their', 'them', 'they', 'he', 'she', 'his', 'her', 'we', 'us', 'our', 'you', 'any', 'all', 'some', 'such', 'into', 'out', 'up', 'down', 'over', 'under', 'again', 'very', 'just', 'also', 'per', 'via', 'vs'])

export function keywordsOf(text: string): string[] {
  return [...new Set(
    text.toLowerCase()
      .replace(/[^a-z0-9\s-]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOPWORDS.has(w))
  )]
}

/** 0 when the chunk shares none of the query's words, 1 when it has them all. */
export function keywordBonus(query: string, chunk: string): number {
  const words = keywordsOf(query)
  if (words.length === 0) return 0
  const hay = chunk.toLowerCase()
  const hits = words.filter((w) => hay.includes(w)).length
  return hits / words.length
}

/** v4.9.2: which retrieval engine answers. Read per request (a kill switch,
    not a boot constant): 'off' = the D1 cosine scan (the v4.9.0 behaviour,
    also the default when the var is unset), 'shadow' = run BOTH, answer from
    D1 and report the comparison, 'on' = Vectorize only. */
export function vectorizeMode(env: any): 'off' | 'shadow' | 'on' {
  const v = String(env?.RAG_VECTORIZE ?? '').toLowerCase()
  if (v === 'on' || v === 'vectorize') return 'on'
  if (v === 'shadow') return 'shadow'
  return 'off'
}

/** Batch-upsert chunk embeddings into the Vectorize index. The metadata
    carries ownership + document scope so the query filter enforces what the
    SQL used to. Best-effort: a Vectorize blip never fails an upload — the
    D1 rows stay the source of truth and the D1 engine still answers. */
export async function upsertVectors(
  env: any,
  entries: { chunkId: string; userId: string; docId: string; position: number; values: number[] }[]
): Promise<void> {
  if (!env?.VECTORIZE || entries.length === 0) return
  try {
    for (let i = 0; i < entries.length; i += 100) {
      const batch = entries.slice(i, i + 100).map((e) => ({
        id: e.chunkId,
        values: e.values,
        metadata: { user_id: e.userId, doc_id: e.docId, position: e.position },
      }))
      await env.VECTORIZE.insert(batch)
    }
  } catch (e) {
    // a Vectorize blip never fails an upload — the D1 rows are the source of
    // truth and the D1 engine still answers
    console.warn('[DOCS] vectorize upsert failed:', e instanceof Error ? e.message : String(e))
  }
}

/** Drop a document's vectors from the index (the D1 rows are already gone). */
export async function deleteVectors(env: any, ids: string[]): Promise<void> {
  if (!env?.VECTORIZE || ids.length === 0) return
  try {
    await env.VECTORIZE.deleteByIds(ids)
  } catch {
    // the D1 rows are already deleted; a leftover index row only matters when
    // the same chunk id is re-inserted (upsert overwrites), so stay quiet
  }
}

/** The chunk ids a document owns (for the Vectorize delete). */
export async function listDocChunkIds(db: D1Database, userId: string, docId: string): Promise<string[]> {
  const { results } = await db.prepare(
    `SELECT id FROM ai_doc_chunks WHERE user_id = ? AND doc_id = ?`
  ).bind(userId, docId).all<{ id: string }>()
  return (results ?? []).map((r) => r.id)
}

/** Fetch chunk rows by id, ownership enforced in SQL — the index's metadata
    is untrusted, the WHERE is the guard. */
async function fetchChunkRows(db: D1Database, userId: string, ids: string[]): Promise<HitRow[]> {
  const rows: HitRow[] = []
  for (let i = 0; i < ids.length; i += 40) {
    const batch = ids.slice(i, i + 40)
    const placeholders = batch.map(() => '?').join(',')
    const { results } = await db.prepare(
      `SELECT v.chunk_id, v.doc_id, d.title, c.position, c.text
       FROM ai_doc_vectors v JOIN ai_doc_chunks c ON c.id = v.chunk_id JOIN ai_docs d ON d.id = v.doc_id
       WHERE v.user_id = ? AND v.chunk_id IN (${placeholders})`
    ).bind(userId, ...batch).all<{ chunk_id: string; doc_id: string; title: string; position: number; text: string }>()
    for (const r of results ?? []) {
      rows.push({ chunk_id: r.chunk_id, doc_id: r.doc_id, title: r.title, position: r.position, text: r.text, score: 0 })
    }
  }
  return rows
}

/** Nearest chunks by cosine, across the caller's whole library or one doc.
    Loading the user's vectors and scoring in the Worker is honest at this
    size; the Vectorize index is the same 1024-dim space, so only this
    function changes when RAG_VECTORIZE moves off 'off'. */
export async function searchChunks(
  db: D1Database,
  userId: string,
  queryVec: number[],
  opts: { docId?: string; limit?: number; query?: string; env?: any } = {}
): Promise<HitRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? 5, 1), 12)
  const denseSearch = async (): Promise<HitRow[]> => {
    const sql = opts.docId
      ? `SELECT v.chunk_id, v.doc_id, v.embedding, d.title, c.position, c.text
         FROM ai_doc_vectors v JOIN ai_doc_chunks c ON c.id = v.chunk_id JOIN ai_docs d ON d.id = v.doc_id
         WHERE v.user_id = ? AND v.doc_id = ?`
      : `SELECT v.chunk_id, v.doc_id, v.embedding, d.title, c.position, c.text
         FROM ai_doc_vectors v JOIN ai_doc_chunks c ON c.id = v.chunk_id JOIN ai_docs d ON d.id = v.doc_id
         WHERE v.user_id = ?`
    const binds = opts.docId ? [userId, opts.docId] : [userId]
    const { results } = await db.prepare(sql).bind(...binds).all<{ chunk_id: string; doc_id: string; embedding: string; title: string; position: number; text: string }>()
    const q = decodeEmbedding(encodeEmbedding(queryVec))
    const scored = (results ?? []).map((r) => {
      const dense = cosine(q, decodeEmbedding(r.embedding))
      // hybrid: dense semantics + a lexical nudge (weight 0.18 — enough to win
      // near-ties, never enough to outrank a genuinely better vector match)
      const lex = opts.query ? keywordBonus(opts.query, r.text) : 0
      return {
        chunk_id: r.chunk_id,
        doc_id: r.doc_id,
        title: r.title,
        position: r.position,
        text: r.text,
        score: dense + 0.18 * lex,
      }
    })
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, limit)
  }

  const mode = vectorizeMode(opts.env)
  if (mode === 'off' || !opts.env?.VECTORIZE) return denseSearch()

  // the index query: the same filter semantics as the SQL, scored by the index
  const vectorizeSearch = async (): Promise<{ hits: HitRow[]; error: string | null }> => {
    try {
      const filter: Record<string, string> = { user_id: userId }
      if (opts.docId) filter.doc_id = opts.docId
      const res = await opts.env.VECTORIZE.query(queryVec, {
        topK: limit,
        filter,
        returnMetadata: true,
      })
      const matches = res?.matches ?? []
      const rows = matches.length ? await fetchChunkRows(db, userId, matches.map((m: { id: string }) => m.id)) : []
      const byId = new Map<string, number>(matches.map((m: { id: string; score: number }) => [m.id, m.score]))
      const hits = rows.map((r) => ({
        ...r,
        score: (byId.get(r.chunk_id) ?? 0) + 0.18 * (opts.query ? keywordBonus(opts.query, r.text) : 0),
      }))
      hits.sort((a, b) => b.score - a.score)
      return { hits: hits.slice(0, limit), error: null }
    } catch (e) {
      return { hits: [], error: e instanceof Error ? e.message : String(e) }
    }
  }

  if (mode === 'on') {
    const { hits, error } = await vectorizeSearch()
    if (error) {
      // the index blipped: the D1 scan is the source of truth, fall back loudly
      console.warn('[DOCS] vectorize query failed, D1 fallback:', error)
      return denseSearch()
    }
    return hits
  }

  // shadow: D1 keeps answering (the proven path) and the comparison rides
  // along on the top hit, so the suite can prove the engines agree first
  const d1 = await denseSearch()
  const { hits: vz, error: vzError } = await vectorizeSearch()
  const vzIds = vz.map((h) => h.chunk_id)
  const d1Ids = d1.map((h) => h.chunk_id)
  const shared = vzIds.filter((id) => d1Ids.includes(id)).length
  const overlap = shared / Math.max(1, Math.min(vzIds.length, d1Ids.length))
  // NOTE (v4.9.2 bring-up): the index is EVENTUALLY consistent — a freshly
  // indexed document's vectors can take a minute to answer a query. That is
  // why shadow mode answers from D1 and only reports the comparison.
  if (d1[0]) {
    d1[0] = {
      ...d1[0],
      shadow: {
        vectorize_ids: vzIds,
        d1_ids: d1Ids,
        overlap: Number(overlap.toFixed(2)),
        ...(vzError ? { error: vzError } : {}),
      },
    }
  }
  return d1
}

export async function deleteDocCascade(db: D1Database, userId: string, docId: string) {
  await db.prepare(`DELETE FROM ai_doc_vectors WHERE user_id = ? AND doc_id = ?`).bind(userId, docId).run()
  await db.prepare(`DELETE FROM ai_doc_chunks WHERE user_id = ? AND doc_id = ?`).bind(userId, docId).run()
  await db.prepare(`DELETE FROM ai_docs WHERE user_id = ? AND id = ?`).bind(userId, docId).run()
}

export async function countDocRows(db: D1Database, userId: string) {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM ai_docs WHERE user_id = ?`).bind(userId).first<{ n: number }>()
  return row?.n ?? 0
}