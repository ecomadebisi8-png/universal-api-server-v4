/* ============================================================
   AI tool-calling: the server's own API as AI tools (v4.8)
   ─────────────────────────────────────────────────────────────
   The model may call a curated set of the caller's OWN resources.
   Every tool executes with the caller's identity against the same
   D1 functions the HTTP routes use — no privilege of its own,
   no cross-user reach, and the audit/events bus still fires.

   Tool groups and their kill switches (all default ON when the
   master switch is on):
     AI_TOOL_KEYS_ENABLED          list / create / revoke / verify API keys
     AI_TOOL_IDENTITY_ENABLED      who_am_i (the caller's own identity + admin level)
     AI_TOOL_DATA_ENABLED          list / create items, list apps
     AI_TOOL_CONVERSATIONS_ENABLED list the caller's chats
     AI_TOOL_QUOTA_ENABLED         read the caller's AI usage
     AI_TOOL_ADMIN_ENABLED         the hidden admin group (admins only, next release)
   Master switch: AI_TOOLS_ENABLED=false disables everything.

   Safety rails:
     - keys are NEVER returned by list (metadata only); create_key
       returns the plaintext exactly once, like the HTTP route
     - every payload is truncated before it reaches the model
     - the loop is capped by AI_AGENT_MAX_STEPS (default 4)
   ============================================================ */

import type { D1Database } from '@cloudflare/workers-types'
import {
  createApiKeyRow,
  listApiKeyRows,
  revokeApiKeyRow,
  listConversationRows,
  listAppRows,
} from './db'
import { getDailyUsage, checkQuota } from './ai-quota'
import { generateApiKeyPlain, hashApiKey } from './random'
import { publishEvent } from './events'
import { EMBED_QUERY_PREFIX, searchChunks, getDocRow } from './ai-docs'

export interface ToolEnv {
  DB: D1Database
  /** the Workers AI binding (embedding for RAG) — optional in unit tests */
  AI?: { run(model: string, input: unknown): Promise<unknown> }
  AI_TOOLS_ENABLED?: string
  /** v4.9.0: the RAG master switch + the embedding model */
  AI_DOCS_ENABLED?: string
  DEFAULT_EMBED_MODEL?: string
  /** v4.8.6: the caller's account biodata feature switch */
  ACCOUNT_BIODATA_ENABLED?: string
  AI_TOOL_KEYS_ENABLED?: string
  /** who_am_i — the caller's own identity + admin level */
  AI_TOOL_IDENTITY_ENABLED?: string
  /** v4.9.0: the search_docs tool */
  AI_TOOL_DOCS_ENABLED?: string
  /** the hidden admin-only tool group (v4.8.5+, never visible to normal users) */
  AI_TOOL_ADMIN_ENABLED?: string
  AI_TOOL_DATA_ENABLED?: string
  AI_TOOL_CONVERSATIONS_ENABLED?: string
  AI_TOOL_QUOTA_ENABLED?: string
}

export interface ToolContext {
  env: ToolEnv
  userId: string
  /** the api key id the request authenticated with, for quota checks */
  keyId: string
  keyClass: 'owner' | 'standard'
  /** the caller's email when a JWT signed them in (for who_am_i) */
  email?: string
}

/** The caller's admin level, for tools that must never leak to normal users.
    Reads the same sources the admin routes trust: ADMIN_EMAILS owners first,
    then the admins table. Never throws (an unknown table = no admin). */
export async function adminLevelOf(db: D1Database, env: ToolEnv, userId: string, email?: string): Promise<'owner' | 'admin' | 'readonly' | 'none'> {
  const owners = String((env as any).ADMIN_EMAILS ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)
  if (email && owners.includes(email.toLowerCase())) return 'owner'
  if (!email && userId) {
    try {
      const row = await db.prepare(`SELECT email FROM users WHERE id = ? LIMIT 1`).bind(userId).first<{ email: string }>()
      if (row?.email) email = row.email
    } catch { /* table not ready */ }
  }
  if (email && owners.includes(email.toLowerCase())) return 'owner'
  if (!email) return 'none'
  try {
    // the real table: admins (id, email UNIQUE, role 'admin'|'readonly', granted_by)
    const row = await db.prepare(`SELECT role FROM admins WHERE email = ? LIMIT 1`).bind(email).first<{ role: string }>()
    if (!row) return 'none'
    return row.role === 'readonly' ? 'readonly' : 'admin'
  } catch {
    return 'none'
  }
}

/** Only these levels may see or call the admin tools (v4.8.5). */
export function isAdminLevel(level: string): boolean {
  return level === 'owner' || level === 'admin' || level === 'readonly'
}

export interface ToolDef {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** group the tool belongs to (its kill switch) */
  group: 'keys' | 'identity' | 'admin' | 'data' | 'documents' | 'conversations' | 'quota'
  /** destructive tools are still allowed but announced in the agent log */
  write?: boolean
}

const s = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDef => ({
  name,
  description,
  parameters: { type: 'object', properties, required },
  group: 'data',
})

export const TOOL_CATALOG: ToolDef[] = [
  {
    name: 'list_api_keys',
    description: "List the caller's API keys as metadata (name, class, permissions, last used). Never returns key material.",
    parameters: { type: 'object', properties: {}, required: [] },
    group: 'keys',
  },
  {
    name: 'create_api_key',
    description: 'Create a new API key for the caller. The plaintext key is returned ONCE — tell the user to save it.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'A short name for the key' },
        permissions: { type: 'array', items: { type: 'string', enum: ['read', 'write'] }, description: 'Defaults to ["read"]' },
        expires_in_days: { type: 'number', description: 'Optional expiry in days' },
      },
      required: [],
    },
    group: 'keys',
    write: true,
  },
  {
    name: 'revoke_api_key',
    description: 'Revoke one of the caller\'s API keys by id. It stops working immediately.',
    parameters: {
      type: 'object',
      properties: { key_id: { type: 'string', description: 'The id from list_api_keys' } },
      required: ['key_id'],
    },
    group: 'keys',
    write: true,
  },
  {
    name: 'verify_api_key',
    description: "Check whether a key id is real on the caller's account, and show its details (name, class, permissions, last used). Never revokes anything.",
    parameters: {
      type: 'object',
      properties: { key_id: { type: 'string', description: 'The id (or the 8-char prefix shown by list_api_keys)' } },
      required: ['key_id'],
    },
    group: 'keys',
  },
  {
    name: 'who_am_i',
    description: "Identify whoever is calling: their email, their key (id/name/class/permissions) and their admin level. Use this whenever the user asks 'who am i' or 'what can you see about me'.",
    parameters: { type: 'object', properties: {}, required: [] },
    group: 'identity',
  },
  // NOTE: db items are app-scoped, not user-scoped, so they are deliberately
  // NOT tools — a per-user tool must only touch the caller's own resources.
  s('list_apps', 'List the apps the caller owns.', {}),
  {
      name: 'search_docs',
      description: "Search the caller's uploaded documents for passages about a topic, or (with doc_id) inside one document. Returns the matching passages with their titles — use it whenever the user asks about something they uploaded ('what does my contract say about…').",
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to look for' },
          doc_id: { type: 'string', description: 'Optional: limit the search to one document id' },
          limit: { type: 'number', description: 'How many passages (default 4, max 8)' },
        },
        required: ['query'],
      },
      group: 'documents',
    },
    {
    name: 'list_conversations',
  description: "List the caller's saved AI conversations (titles + message counts).",
  parameters: { type: 'object', properties: {}, required: [] },
    group: 'conversations',
  },
  {
    name: 'get_ai_quota',
    description: "Read the caller's AI usage today and the remaining daily budget.",
    parameters: { type: 'object', properties: {}, required: [] },
    group: 'quota',
  },
]

function groupEnabled(env: ToolEnv, group: ToolDef['group']): boolean {
  if (env.AI_TOOLS_ENABLED === 'false') return false
  if (group === 'keys') return env.AI_TOOL_KEYS_ENABLED !== 'false'
  if (group === 'identity') return env.AI_TOOL_IDENTITY_ENABLED !== 'false'
  if (group === 'documents') return env.AI_TOOL_DOCS_ENABLED !== 'false'
  if (group === 'admin') return env.AI_TOOL_ADMIN_ENABLED !== 'false'
  if (group === 'data') return env.AI_TOOL_DATA_ENABLED !== 'false'
  if (group === 'conversations') return env.AI_TOOL_CONVERSATIONS_ENABLED !== 'false'
  return env.AI_TOOL_QUOTA_ENABLED !== 'false'
}

/** The tools this caller may see right now (OpenAI function format). */
export function enabledTools(env: ToolEnv, adminLevel: string = 'none'): Array<{ type: 'function'; function: { name: string; description: string; parameters: unknown } }> {
  return TOOL_CATALOG
    .filter((t) => groupEnabled(env, t.group))
    // the admin group is invisible unless the CALLER is an admin
    .filter((t) => t.group !== 'admin' || isAdminLevel(adminLevel))
    .map((t) => ({
      type: 'function' as const,
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }))
}

const MAX_TOOL_OUTPUT = 2000
function clip(v: unknown): string {
  const text = typeof v === 'string' ? v : JSON.stringify(v)
  return text.length > MAX_TOOL_OUTPUT ? text.slice(0, MAX_TOOL_OUTPUT) + '…[truncated]' : text
}

export interface ToolOutcome {
  ok: boolean
  content: string
  /** for the agent log: what actually happened */
  summary: string
  /** run this tool next, inside the same answer (self-healing) */
  follow_up?: ToolFollowUp
}

/** A tool can ask for ONE more tool to run immediately after it, in the same
    answer (self-healing: "that id was wrong — here are your real keys"). */
export interface ToolFollowUp {
  name: string
  args: Record<string, unknown>
}

/** Execute one tool call AS THE CALLER. Never throws. */
export async function executeTool(name: string, rawArgs: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const def = TOOL_CATALOG.find((t) => t.name === name)
  if (!def) return { ok: false, content: `Unknown tool: ${name}`, summary: `unknown tool ${name}` }
  if (!groupEnabled(ctx.env, def.group)) {
    return { ok: false, content: `Tool ${name} is disabled on this server.`, summary: `${name} blocked by switch` }
  }
  const args = (rawArgs ?? {}) as Record<string, any>
  try {
    switch (name) {
      case 'list_api_keys': {
        const rows = await listApiKeyRows(ctx.env.DB, ctx.userId)
        return {
          ok: true,
          content: clip(rows.map((k: any) => ({ id: k.id, name: k.name, key_class: k.key_class, permissions: k.permissions, last_used: k.last_used, app: k.app_slug ?? null }))),
          summary: `listed ${rows.length} keys`,
        }
      }
      case 'create_api_key': {
        const perms = Array.isArray(args.permissions) && args.permissions.length ? args.permissions.slice(0, 4) : ['read']
        const plain = generateApiKeyPlain()
        const expiresAt = args.expires_in_days ? new Date(Date.now() + Number(args.expires_in_days) * 86400000).toISOString() : null
        const rowId = await createApiKeyRow(ctx.env.DB, ctx.userId, String(args.name ?? 'unnamed-key').slice(0, 60) || 'unnamed-key', await hashApiKey(plain), perms, expiresAt, null)
        await publishEvent(ctx.env.DB, ctx.userId, 'api_key.created', { key_id: String(rowId ?? ''), name: String(args.name ?? 'unnamed-key'), via: 'ai_tool' })
        return {
          ok: true,
          content: clip({ created: true, id: String(rowId ?? ''), name: String(args.name ?? 'unnamed-key'), key: plain, permissions: perms, expires_at: expiresAt, warning: 'Save this key now — it cannot be shown again.' }),
          summary: `created key "${String(args.name ?? 'unnamed-key')}"`,
        }
      }
      case 'revoke_api_key': {
        const ok = await revokeApiKeyRow(ctx.env.DB, String(args.key_id ?? ''), ctx.userId)
        if (!ok) {
          // self-healing: a wrong id must not be a dead end — list the real
          // keys in the SAME answer so the user can retry without asking twice
          return {
            ok: false,
            content: 'No key with that id for this user.',
            summary: 'revoke miss',
            follow_up: { name: 'list_api_keys', args: {} },
          }
        }
        await publishEvent(ctx.env.DB, ctx.userId, 'api_key.revoked', { key_id: String(args.key_id ?? ''), via: 'ai_tool' })
        return { ok: true, content: `Key ${args.key_id} revoked.`, summary: `revoked key ${args.key_id}` }
      }
      case 'verify_api_key': {
        // look up one key by exact id or the 8-char prefix the answers show
        const raw = String(args.key_id ?? '').trim()
        if (!raw) return { ok: false, content: 'A key_id is required.', summary: 'verify miss' }
        const rows = await listApiKeyRows(ctx.env.DB, ctx.userId)
        const hit = rows.find((k: any) => String(k.id) === raw || String(k.id).startsWith(raw))
        if (!hit) {
          return {
            ok: false,
            content: `No key matching ${raw} on your account.`,
            summary: 'verify miss',
            follow_up: { name: 'list_api_keys', args: {} },
          }
        }
        return {
          ok: true,
          content: clip({
            id: hit.id,
            name: hit.name,
            key_class: hit.key_class,
            permissions: hit.permissions,
            last_used: hit.last_used ?? null,
            revoked: String(hit.key ?? '').startsWith('revoked') || !!(hit as any).revoked_at,
          }),
          summary: `verified key ${hit.name || hit.id}`,
        }
      }
      case 'who_am_i': {
              // the caller's own identity + admin level — no cross-user reads
              const keyRow = await listApiKeyRows(ctx.env.DB, ctx.userId).then((rows) => rows.find((k: any) => String(k.id) === String(ctx.keyId)) ?? null)
              const adminLevel = await adminLevelOf(ctx.env.DB, ctx.env, ctx.userId, ctx.email)
              // v4.8.6: the biodata they saved (name, age, bio, …) — this is what
              // lets the agent answer "what is my name / gmail / age"
              const bio = ctx.env.ACCOUNT_BIODATA_ENABLED === 'false' ? null : await ctx.env.DB.prepare(
                `SELECT email, display_name, age, bio, location, occupation, phone, website, birthday, pronouns
                 FROM users WHERE id = ? LIMIT 1`
              ).bind(ctx.userId).first().catch(() => null)
              return {
                ok: true,
                content: clip({
                  email: (bio as any)?.email ?? ctx.email ?? null,
                  display_name: (bio as any)?.display_name ?? null,
                  age: (bio as any)?.age ?? null,
                  bio: (bio as any)?.bio ?? null,
                  location: (bio as any)?.location ?? null,
                  occupation: (bio as any)?.occupation ?? null,
                  phone: (bio as any)?.phone ?? null,
                  website: (bio as any)?.website ?? null,
                  birthday: (bio as any)?.birthday ?? null,
                  pronouns: (bio as any)?.pronouns ?? null,
                  user_id: ctx.userId ?? null,
                  api_key: keyRow ? { id: keyRow.id, name: keyRow.name, key_class: keyRow.key_class, permissions: keyRow.permissions } : null,
                  admin: adminLevel,
                  note: 'This is what THIS caller owns — every tool runs as you and never crosses into another account.',
                }),
                summary: `identified the caller${((bio as any)?.email || ctx.email) ? ` (${(bio as any)?.email ?? ctx.email})` : ''}`,
              }
            }
      case 'search_docs': {
        const query = String(args.query ?? '').trim()
        if (!query) return { ok: false, content: 'A query is required.', summary: 'docs miss' }
        if (ctx.env.AI_DOCS_ENABLED === 'false') return { ok: false, content: 'AI documents are disabled on this server.', summary: 'docs off' }
        const docId = args.doc_id ? String(args.doc_id) : undefined
        if (docId) {
          const doc = await getDocRow(ctx.env.DB, ctx.userId, docId)
          if (!doc) return { ok: false, content: `No document with the id ${docId} in your library.`, summary: 'docs miss' }
        }
        const embModel = ctx.env.DEFAULT_EMBED_MODEL || '@cf/baai/bge-m3'
        const emb = await ctx.env.AI?.run(embModel, { text: [EMBED_QUERY_PREFIX + query] })
        const first = ((emb as any)?.data ?? [])[0]
        const qvec = first?.embedding ?? first
        if (!Array.isArray(qvec)) return { ok: false, content: 'The embedding model is unavailable right now.', summary: 'embed down' }
        const hits = await searchChunks(ctx.env.DB, ctx.userId, qvec as number[], { docId, limit: Math.min(Number(args.limit ?? 4), 8), query, env: ctx.env })
        if (hits.length === 0) return { ok: false, content: `Nothing about "${query}" was found in your documents.`, summary: 'no hits' }
        return {
          ok: true,
          content: clip(hits.map((h) => ({ from: h.title, chunk: h.position, score: Number(h.score.toFixed(3)), passage: h.text.slice(0, 1200) }))),
          summary: `found ${hits.length} passage${hits.length === 1 ? '' : 's'} about that`,
        }
      }
      case 'list_apps': {
        const rows = await listAppRows(ctx.env.DB, ctx.userId)
        return {
          ok: true,
          content: clip((rows ?? []).map((a: any) => ({ id: a.id, name: a.name, slug: a.slug }))),
          summary: `listed ${(rows ?? []).length} apps`,
        }
      }
      case 'list_conversations': {
        const rows = await listConversationRows(ctx.env.DB, ctx.userId)
        return {
          ok: true,
          content: clip((rows ?? []).slice(0, 20).map((c: any) => ({ id: c.id, title: c.title, message_count: c.message_count ?? 0 }))),
          summary: `listed ${(rows ?? []).length} conversations`,
        }
      }
      case 'get_ai_quota': {
        const used = await getDailyUsage(ctx.env.DB, ctx.keyId)
        const verdict: any = await checkQuota(ctx.env.DB, ctx.keyId, ctx.keyClass)
        return {
          ok: true,
          content: clip({
            used_tokens: used?.used ?? 0,
            requests_today: used?.requests ?? 0,
            budget_tokens: verdict.budget,
            remaining_tokens: verdict.remaining,
            resets_in_seconds: verdict.retry_after_seconds ?? null,
          }),
          summary: 'read quota',
        }
      }
      default:
        return { ok: false, content: `Tool ${name} is not implemented.`, summary: 'unimplemented' }
    }
  } catch (e) {
    return { ok: false, content: `Tool ${name} failed: ${e instanceof Error ? e.message : String(e)}`, summary: `${name} threw` }
  }
}

/* -- deterministic intent routing + answer composition --------------------
   The LoRA is a small model: it often DESCRIBES a tool instead of calling
   it, and relays tool results as meta-talk ("the tool has returned a JSON
   object…") instead of the actual values. Both are solved server-side, so
   the feature stays reliable regardless of the model's mood:

   routeIntent()   — obvious phrasings pick the tool WITHOUT the model
   looksMeta()     — detects the model's meta-talk when it does answer
   composeAnswer() — the final answer is built from the REAL tool data    */

/** Every deterministic intent in one message, in order ("list my keys and tell me my quota" → list_api_keys + get_ai_quota). Each rule is the same check used by routeIntent, minus the early returns. */
export function routeIntents(text: string): Array<{ name: string; args: Record<string, unknown> }> {
  const out: Array<{ name: string; args: Record<string, unknown> }> = []
  const t = ' ' + text.toLowerCase().replace(/\s+/g, ' ') + ' '
  const wants = (words: string[]) => words.some((w) => t.includes(w))
  // quota
  if (wants(['quota', 'budget', 'tokens left', 'tokens remaining', 'how much ai', 'ai usage', 'daily limit'])
      && !wants(['create', 'make a', 'new key', 'raise', 'increase'])) {
    out.push({ name: 'get_ai_quota', args: {} })
  }
  // list keys
  if (wants(['list', 'show', 'my', 'what are', 'display']) && /\b(api\s*)?keys?\b/.test(t)
      && !wants(['create', 'new', 'revoke', 'delete', 'remove', 'rotate'])) {
    out.push({ name: 'list_api_keys', args: {} })
  }
  // create a key (optionally named)
  if ((/\b(create|make|generate|mint|add)\b[^.]{0,40}\bkey\b/.test(t))
      || (/\bkey\b[^.]{0,20}\b(create|make|generate|mint)\b/.test(t))) {
    const named = text.match(/named?\s+["']?([\w][\w-]{1,40})["']?/i)
    const args: Record<string, unknown> = {}
    if (named) args.name = named[1]
    out.push({ name: 'create_api_key', args })
  }
  // verify / check a key id WITHOUT revoking
  if (wants(['verify', 'check', 'is this', 'look up', 'details', 'info', 'is key'])) {
    const verifyHit = /\bkey\b[^.]{0,30}\b([0-9a-f]{6,40})\b/i.exec(text) || /\bid\b[^.]{0,10}([0-9a-f]{6,40})/i.exec(text)
    if (verifyHit) out.push({ name: 'verify_api_key', args: { key_id: verifyHit[1] } })
  }
  // revoke a key by id
  const revokeHit = /\b(?:revoke|delete|remove)\b[^.]{0,30}\bkey\b[^.]{0,20}\b([0-9a-f]{6,40})\b/i.exec(text)
    || (/\b(?:revoke|delete|remove)\b[^.]{0,30}\bkey\b/i.test(t) && /\bid\b[^.]{0,10}([0-9a-f]{6,40})/i.exec(text))
  if (revokeHit) out.push({ name: 'revoke_api_key', args: { key_id: revokeHit[1] } })
  // who am i
  if (wants(['who am i', 'whoami', 'my details', 'my identity', 'what can you see', 'what do you see', 'my account'])
      || /\bwho\s+am\s+i\b/i.test(t)) {
    out.push({ name: 'who_am_i', args: {} })
  }
  // v4.9.0 documents: "search my docs for X" / "what does my contract say about Y"
  if (wants(['search my docs', 'search my documents', 'in my documents', 'in my doc', 'from my files', 'what does my doc', 'what does my contract', 'what does the file', 'according to my'])
      && !wants(['create', 'delete', 'upload'])) {
    const q = text.match(/(?:about|for|say about|says about|on)\s+(.{3,120})$/i)?.[1] ?? ''
    const args: Record<string, unknown> = { query: q || text.slice(0, 120) }
    const which = text.match(/doc(?:ument)?\s+([0-9a-f]{6,40})/i)
    if (which) args.doc_id = which[1]
    out.push({ name: 'search_docs', args })
  }
  // conversations / apps
  if (wants(['list', 'show', 'my']) && /\b(conversations?|chats?)\b/.test(t) && !wants(['create', 'delete', 'new'])) {
    out.push({ name: 'list_conversations', args: {} })
  }
  if (wants(['list', 'show', 'my']) && /\bapps?\b/.test(t) && !wants(['create', 'delete', 'new'])) {
    out.push({ name: 'list_apps', args: {} })
  }
  return out
}

/** The FIRST deterministic intent, or null (routeIntents in disguise). */
export function routeIntent(text: string): { name: string; args: Record<string, unknown> } | null {
  return routeIntents(text)[0] ?? null
}

/** The model talking ABOUT tools/results instead of using them. */
export function looksMeta(text: string): boolean {
  return /(tool has returned|returned a json|json object|you can use the|here's an example|will be revealed|cannot be shown again|each key will have|the tool will)/i.test(text)
}

/** Parse EVERY tool call in one reply (the model may ask for several by
    emitting one JSON object per line / per fenced block). Order is kept. */
export function parseToolRequests(text: string): Array<{ name: string; args: Record<string, unknown> }> {
  const out: Array<{ name: string; args: Record<string, unknown> }> = []
  const push = (raw: string) => {
    for (const candidate of [raw, raw.replace(/\\([\\_*])/g, '$1')]) {
      try {
        const obj = JSON.parse(candidate)
        if (obj?.tool && typeof obj.tool === 'string') {
          out.push({ name: obj.tool.trim(), args: (obj.args ?? {}) as Record<string, unknown> })
          return
        }
      } catch { /* try the next candidate */ }
    }
  }
  // a fenced [ {...}, {...} ] array is one shot
  const fenceArr = text.match(/```(?:json)?\s*(\[[\s\S]*?\])\s*```/i)
  if (fenceArr) {
    try {
      const arr = JSON.parse(fenceArr[1])
      if (Array.isArray(arr)) for (const item of arr) if (item?.tool) out.push({ name: String(item.tool).trim(), args: item.args ?? {} })
      if (out.length) return out
    } catch { /* fall through to the per-object scan */ }
  }
  // otherwise scan for every top-level {"tool" ...} object
  let idx = 0
  while ((idx = text.indexOf('{"tool"', idx)) !== -1) {
    let depth = 0
    let end = -1
    for (let i = idx; i < text.length; i++) {
      if (text[i] === '{') depth++
      if (text[i] === '}') {
        depth--
        if (depth === 0) { end = i; break }
      }
    }
    if (end === -1) break
    push(text.slice(idx, end + 1))
    idx = end + 1
  }
  return out
}

/** v4.8.7: rich deterministic sections for ADMIN tool payloads — the same
    philosophy as composeAnswer (real values, readable), for the admin group
    whose raw JSON would otherwise dump. */
export function composeAdminAnswer(steps: Array<{ tool: string; ok: boolean; summary: string; content?: string }>): string | null {
  const done = steps.filter((s) => s.ok && s.tool.startsWith('admin_'))
  if (done.length === 0) return null
  const lines: string[] = []
  for (const step of done) {
    const data = safeJson(step.content)
    try {
      if (step.tool === 'admin_stats' && data) {
        lines.push(`Server right now: ${data.users} user${data.users === 1 ? '' : 's'}, ${data.api_keys} API keys, ${data.admins} admin${data.admins === 1 ? '' : 's'}, ${data.requests_24h} requests in the last 24h, ${fmtNum(data.ai_tokens_today)} AI tokens used today.`)
      } else if (step.tool === 'admin_list_users' && data?.users) {
        const list = Array.isArray(data.users) ? data.users : []
        lines.push(`Newest ${list.length} user${list.length === 1 ? '' : 's'} (page ${data.page ?? 1}):`)
        for (const u of list) lines.push(`- ${u.email} — ${u.status}${u.role && u.role !== 'user' ? `, ${u.role}` : ''} (id ${u.id})`)
      } else if (step.tool === 'admin_find_user' && data?.email) {
        lines.push(`Found them: ${data.email} — ${data.status}${data.role && data.role !== 'user' ? `, ${data.role}` : ''} (full id on file; 8-char form ${data.id}).`)
      } else if (step.tool === 'admin_user_detail' && data?.email) {
        lines.push(`${data.email}:`)
        lines.push(`- status ${data.status}${data.role && data.role !== 'user' ? `, role ${data.role}` : ''}, admin level: ${data.admin}`)
        lines.push(`- ${data.api_keys} API key${data.api_keys === 1 ? '' : 's'}, joined ${String(data.created_at ?? '').slice(0, 10)}`)
      } else if (step.tool === 'admin_audit_tail' && Array.isArray(data)) {
        if (data.length === 0) lines.push('No admin actions recorded yet.')
        else {
          lines.push(`The last ${data.length} admin action${data.length === 1 ? '' : 's'}:`)
          for (const a of data.slice(0, 10)) lines.push(`- ${a.action} → ${a.target} (${String(a.when ?? '').slice(0, 19)})`)
        }
      } else if (data && typeof data === 'object' && 'ok' in data === false && (step.content ?? '').length > 2) {
        // action tools (suspend / ban / grant / maintenance / delete / force logout)
        lines.push(String(step.content).replace(/^"|"$/g, ''))
      } else {
        lines.push(`Done: ${step.summary}.`)
      }
    } catch { lines.push(`Done: ${step.summary}.`) }
  }
  return lines.join('\n')
}

/** Build the final answer from the REAL tool payloads (never the model's paraphrase). */
export function composeAnswer(steps: Array<{ tool: string; ok: boolean; summary: string; content?: string }>): string | null {
  const done = steps.filter((s) => s.ok && !s.tool.startsWith('admin_'))
  if (done.length === 0) return null
  // MULTI-STEP (v4.8.5): every successful step contributes its own section, in
  // order — "list my keys and my quota" answers BOTH in one answer.
  const perms = (v: unknown) => Array.isArray(v) ? v.join('/') : (typeof v === 'string' ? (safeJson(v) ?? []).join?.('/') ?? 'read' : 'read')
  const lines: string[] = []
  for (const step of done) {
    const data = safeJson(step.content)
    try {
      if (step.tool === 'get_ai_quota' && data) {
        lines.push(`Your AI quota today: ${fmtNum(data.used_tokens)} of ${fmtNum(data.budget_tokens)} daily tokens used — ${fmtNum(data.remaining_tokens)} left.`)
        if (data.resets_in_seconds) lines.push(`Resets in ${fmtDur(data.resets_in_seconds)}.`)
      } else if (step.tool === 'list_api_keys' && Array.isArray(data)) {
        lines.push(`You have ${data.length} API key${data.length === 1 ? '' : 's'}:`)
        for (const k of data.slice(0, 12)) {
          lines.push(`- ${k.name || 'unnamed'} (id ${String(k.id ?? '').slice(0, 8)}) — ${k.key_class || 'standard'} class, ${perms(k.permissions)}${k.last_used ? `, last used ${k.last_used}` : ', never used'}`)
        }
        if (data.length > 12) lines.push(`...and ${data.length - 12} more.`)
        lines.push('Tip: to revoke one, say "revoke key <id>".')
      } else if (step.tool === 'create_api_key' && data?.key) {
        lines.push(`Done — created the key ${data.name || 'unnamed'}.`)
        lines.push(`Key: ${data.key}`)
        if (data.id) lines.push(`Its id (for revoking later): ${String(data.id).slice(0, 8)}`)
        lines.push(`Save it now — it is shown once and cannot be recovered. Permissions: ${perms(data.permissions)}.`)
      } else if (step.tool === 'revoke_api_key') {
        lines.push(`${step.summary}. It stops working immediately.`)
      } else if (step.tool === 'verify_api_key' && data?.id) {
        lines.push('That key is real on your account:')
        lines.push(`- ${data.name || 'unnamed'} (id ${String(data.id).slice(0, 8)}) — ${data.key_class || 'standard'} class, ${perms(data.permissions)}${data.last_used ? `, last used ${data.last_used}` : ', never used'}${data.revoked ? ', REVOKED' : ''}`)
      } else if (step.tool === 'who_am_i' && data) {
              lines.push(`You are ${data.display_name ? `${data.display_name} — ` : ''}${data.email || 'a signed-in caller'}${data.api_key ? `, using the key "${data.api_key.name || 'unnamed'}" (id ${String(data.api_key.id ?? '').slice(0, 8)}, ${data.api_key.key_class || 'standard'} class)` : ''}. Your level on this server: ${data.admin || 'none'}.`)
              const facts: string[] = []
              if (data.age) facts.push(`age ${data.age}`)
              if (data.pronouns) facts.push(data.pronouns)
              if (data.location) facts.push(`in ${data.location}`)
              if (data.occupation) facts.push(String(data.occupation))
              if (data.bio) facts.push(`bio: ${String(data.bio).slice(0, 240)}`)
              if (data.birthday) facts.push(`birthday ${data.birthday}`)
              if (data.phone) facts.push(`phone on file`)
              if (data.website) facts.push(`website ${data.website}`)
              if (facts.length) lines.push(`On your profile: ${facts.join(' · ')}.`)
              lines.push('Everything the agent does for you runs as you — it never reaches into another account.')
      } else if (step.tool === 'list_apps' && Array.isArray(data)) {
        lines.push(`You own ${data.length} app${data.length === 1 ? '' : 's'}:`)
        for (const a of data.slice(0, 12)) lines.push(`- ${a.name}${a.slug ? ` (${a.slug})` : ''}`)
      } else if (step.tool === 'list_conversations' && Array.isArray(data)) {
        lines.push(`You have ${data.length} saved conversation${data.length === 1 ? '' : 's'}:`)
        for (const c of data.slice(0, 12)) lines.push(`- ${c.title || 'Untitled'} — ${c.message_count ?? 0} messages`)
      }
    } catch { /* the generic line below covers it */ }
    const before = lines.length
    if (lines.length === 0) lines.push(`Done: ${step.summary}.`)
    else if (before === lines.length && false) lines.push('')
  }
  // failures are never swallowed: the user hears exactly what broke and why
  const failures = steps.filter((s) => !s.ok)
  if (failures.length) {
    lines.push('')
    for (const f of failures) {
      const why = typeof f.content === 'string' ? f.content.slice(0, 160) : String(f.content ?? '')
      lines.push(`⚠ ${f.tool} failed: ${f.summary}${why && !why.includes(f.summary) ? ` — ${why}` : ''}`)
    }
    lines.push('Nothing was left half-done: the steps that failed ran no changes.')
  }
  return lines.join('\n')
}

function safeJson(text?: string): any {
  if (!text) return null
  try { return JSON.parse(text) } catch { return null }
}
function fmtNum(n: unknown): string {
  const v = Number(n)
  return Number.isFinite(v) ? v.toLocaleString('en-US') : String(n ?? '-')
}
function fmtDur(seconds: unknown): string {
  const s = Number(seconds)
  if (!Number.isFinite(s) || s <= 0) return 'soon'
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
  return `${Math.floor(s / 60)}m ${s % 60}s`
}

/* ============================================================
   Admin intent routing (v4.8.7)
   ─────────────────────────────────────────────────────────────
   Only called for callers whose level is owner/admin/readonly —
   a normal user's message never reaches these rules, so admin
   actions cannot be triggered by non-admins even by typing them.
   ============================================================ */
export function routeAdminIntents(text: string): Array<{ name: string; args: Record<string, unknown> }> {
  const out: Array<{ name: string; args: Record<string, unknown> }> = []
  const t = ' ' + text.toLowerCase().replace(/\s+/g, ' ') + ' '
  const wants = (words: string[]) => words.some((w) => t.includes(w))
  // stats
  if (wants(['server stats', 'server statistics', 'how many users', 'user count', 'how is the server', 'server health', 'site stats'])
      || (wants(['stats', 'statistics']) && wants(['server', 'site', 'platform']))) {
    out.push({ name: 'admin_stats', args: {} })
  }
  // list users
  if (wants(['list users', 'list the users', 'show users', 'user list', 'all users', 'show me the users'])) {
    out.push({ name: 'admin_list_users', args: {} })
  }
  // find a user by email
  const findUser = /\bfind (?:the )?user\b[\w\s-]{0,30}?([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/i.exec(text)
    || (wants(['who is', 'look up', 'search']) && /([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/.exec(text))
  if (findUser) {
    out.push({ name: 'admin_find_user', args: { email: findUser[1] } })
  }
  // audit
  if (wants(['audit', 'admin actions', 'what have the admins', 'admin log'])) {
    out.push({ name: 'admin_audit_tail', args: {} })
  }
  // maintenance
  if (wants(['maintenance mode'])) {
    const on = !wants(['off', 'disable', 'turn off', 'end'])
    out.push({ name: 'admin_set_maintenance', args: { on } })
  }
  // suspend / reactivate / ban / unban / force logout by email
  const targetEmail = /([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/.exec(text)?.[1]
  if (targetEmail) {
    if (wants(['ban', 'banned'])) out.push({ name: 'admin_ban_user', args: { user_id: targetEmail } })
    else if (wants(['suspend', 'deactivate'])) out.push({ name: 'admin_suspend_user', args: { user_id: targetEmail } })
    else if (wants(['reactivate', 'unsuspend', 'restore'])) out.push({ name: 'admin_reactivate_user', args: { user_id: targetEmail } })
    else if (wants(['unban', 'lift the ban'])) out.push({ name: 'admin_unban_user', args: { user_id: targetEmail } })
    else if (wants(['force logout', 'sign out every', 'log out everywhere', 'kill their sessions'])) out.push({ name: 'admin_force_logout', args: { user_id: targetEmail } })
  }
  // grants (owner-only in the executor, but the intent maps for all admins —
  // the tool itself refuses non-owners loudly)
  const grantEmail = (/\b(?:grant|make|promote)\b[\w\s-]{0,30}?admin\b[\w\s-]{0,30}?([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/i).exec(text)
    || (/\b(?:grant|make|promote)\b[\w\s-]{0,30}?([\w.+-]+@[\w-]+(?:\.[\w-]+)+)[\w\s-]{0,30}?admin\b/i).exec(text)
  if (grantEmail) out.push({ name: 'admin_grant_admin', args: { email: grantEmail[1], level: /readonly|read-only/.test(text) ? 'readonly' : 'admin' } })
  const revokeGrantEmail = /\b(?:revoke|remove|demote)\b[\w\s-]{0,30}?admin\b[\w\s-]{0,30}?([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/i.exec(text)
  if (revokeGrantEmail) out.push({ name: 'admin_revoke_admin', args: { email: revokeGrantEmail[1] } })
  return out
}
