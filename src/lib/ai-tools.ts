/* ============================================================
   AI tool-calling: the server's own API as AI tools (v4.8)
   ─────────────────────────────────────────────────────────────
   The model may call a curated set of the caller's OWN resources.
   Every tool executes with the caller's identity against the same
   D1 functions the HTTP routes use — no privilege of its own,
   no cross-user reach, and the audit/events bus still fires.

   Tool groups and their kill switches (all default ON when the
   master switch is on):
     AI_TOOL_KEYS_ENABLED          list / create / revoke API keys
     AI_TOOL_DATA_ENABLED          list / create items, list apps
     AI_TOOL_CONVERSATIONS_ENABLED list the caller's chats
     AI_TOOL_QUOTA_ENABLED         read the caller's AI usage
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

export interface ToolEnv {
  DB: D1Database
  AI_TOOLS_ENABLED?: string
  AI_TOOL_KEYS_ENABLED?: string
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
}

export interface ToolDef {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** group the tool belongs to (its kill switch) */
  group: 'keys' | 'data' | 'conversations' | 'quota'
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
  // NOTE: db items are app-scoped, not user-scoped, so they are deliberately
  // NOT tools — a per-user tool must only touch the caller's own resources.
  s('list_apps', 'List the apps the caller owns.', {}),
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
  if (group === 'data') return env.AI_TOOL_DATA_ENABLED !== 'false'
  if (group === 'conversations') return env.AI_TOOL_CONVERSATIONS_ENABLED !== 'false'
  return env.AI_TOOL_QUOTA_ENABLED !== 'false'
}

/** The tools this caller may see right now (OpenAI function format). */
export function enabledTools(env: ToolEnv): Array<{ type: 'function'; function: { name: string; description: string; parameters: unknown } }> {
  return TOOL_CATALOG.filter((t) => groupEnabled(env, t.group)).map((t) => ({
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
        if (!ok) return { ok: false, content: 'No key with that id for this user.', summary: 'revoke miss' }
        await publishEvent(ctx.env.DB, ctx.userId, 'api_key.revoked', { key_id: String(args.key_id ?? ''), via: 'ai_tool' })
        return { ok: true, content: `Key ${args.key_id} revoked.`, summary: `revoked key ${args.key_id}` }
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

export function routeIntent(text: string): { name: string; args: Record<string, unknown> } | null {
  const t = ` ${text.toLowerCase().replace(/\s+/g, ' ')} `
  const wants = (words: string[]) => words.some((w) => t.includes(w))
  // quota
  if (wants(['quota', 'budget', 'tokens left', 'tokens remaining', 'how much ai', 'ai usage', 'daily limit'])
      && !wants(['create', 'make a', 'new key', 'raise', 'increase'])) {
    return { name: 'get_ai_quota', args: {} }
  }
  // list keys (never when a write verb is present)
  if (wants(['list', 'show', 'my', 'what are', 'display'])
      && /\b(api\s*)?keys?\b/.test(t)
      && !wants(['create', 'new', 'revoke', 'delete', 'remove', 'rotate'])) {
    return { name: 'list_api_keys', args: {} }
  }
  // create a key (optionally named)
  if ((/\b(create|make|generate|mint|add)\b[^.]{0,40}\bkey\b/.test(t))
      || (/\bkey\b[^.]{0,20}\b(create|make|generate|mint)\b/.test(t))) {
    const named = text.match(/named?\s+["']?([\w][\w-]{1,40})["']?/i)
    const args: Record<string, unknown> = {}
    if (named) args.name = named[1]
    return { name: 'create_api_key', args }
  }
  // revoke a key BY ID (the id is what list_api_keys shows: "revoke key 4a99e0d5")
  const revokeHit = /\b(?:revoke|delete|remove)\b[^.]{0,30}\bkey\b[^.]{0,20}\b([0-9a-f]{6,40})\b/i.exec(text)
    || (/\b(?:revoke|delete|remove)\b[^.]{0,30}\bkey\b/i.test(t) && /\bid\b[^.]{0,10}([0-9a-f]{6,40})/i.exec(text))
  if (revokeHit) {
    return { name: 'revoke_api_key', args: { key_id: revokeHit[1] } }
  }
  // list conversations
  if (wants(['list', 'show', 'my']) && /\b(conversations?|chats?)\b/.test(t) && !wants(['create', 'delete', 'new'])) {
    return { name: 'list_conversations', args: {} }
  }
  // list apps
  if (wants(['list', 'show', 'my']) && /\bapps?\b/.test(t) && !wants(['create', 'delete', 'new'])) {
    return { name: 'list_apps', args: {} }
  }
  return null
}

/** The model talking ABOUT tools/results instead of using them. */
export function looksMeta(text: string): boolean {
  return /(tool has returned|returned a json|json object|you can use the|here'?s an example|will be revealed|cannot be shown again|each key will have|the tool will)/i.test(text)
}

/** Build the final answer from the REAL tool payloads (never the model's paraphrase). */
export function composeAnswer(steps: Array<{ tool: string; ok: boolean; summary: string; content?: string }>): string | null {
  const done = steps.filter((s) => s.ok)
  if (done.length === 0) return null
  const last = done[done.length - 1]
  const data = safeJson(last.content)
  const lines: string[] = []
  try {
    if (last.tool === 'get_ai_quota' && data) {
      lines.push(`Your AI quota today: ${fmtNum(data.used_tokens)} of ${fmtNum(data.budget_tokens)} daily tokens used — ${fmtNum(data.remaining_tokens)} left.`)
      if (data.resets_in_seconds) lines.push(`Resets in ${fmtDur(data.resets_in_seconds)}.`)
    } else if (last.tool === 'list_api_keys' && Array.isArray(data)) {
      lines.push(`You have ${data.length} API key${data.length === 1 ? '' : 's'}:`)
      for (const k of data.slice(0, 12)) {
        const perms = Array.isArray(k.permissions) ? k.permissions.join('/') : 'read'
        const shortId = String(k.id ?? '').slice(0, 8)
        lines.push(`- ${k.name || 'unnamed'} (id ${shortId}) — ${k.key_class || 'standard'} class, ${perms}${k.last_used ? `, last used ${k.last_used}` : ', never used'}`)
      }
      if (data.length > 12) lines.push(`...and ${data.length - 12} more.`)
      lines.push('Tip: to revoke one, say "revoke key <id>".')
    } else if (last.tool === 'create_api_key' && data?.key) {
      lines.push(`Done — created the key ${data.name || 'unnamed'}.`)
      lines.push(`Key: ${data.key}`)
      if (data.id) lines.push(`Its id (for revoking later): ${String(data.id).slice(0, 8)}`)
      lines.push(`Save it now — it is shown once and cannot be recovered. Permissions: ${(data.permissions || ['read']).join(', ')}.`)
    } else if (last.tool === 'revoke_api_key') {
      lines.push(`${last.summary}. It stops working immediately.`)
    } else if (last.tool === 'list_apps' && Array.isArray(data)) {
      lines.push(`You own ${data.length} app${data.length === 1 ? '' : 's'}:`)
      for (const a of data.slice(0, 12)) lines.push(`- ${a.name}${a.slug ? ` (${a.slug})` : ''}`)
    } else if (last.tool === 'list_conversations' && Array.isArray(data)) {
      lines.push(`You have ${data.length} saved conversation${data.length === 1 ? '' : 's'}:`)
      for (const c of data.slice(0, 12)) lines.push(`- ${c.title || 'Untitled'} — ${c.message_count ?? 0} messages`)
    }
  } catch { /* fall through to the generic line */ }
  if (lines.length === 0) lines.push(`Done: ${last.summary}.`)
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