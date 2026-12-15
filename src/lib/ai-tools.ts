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
          content: clip({ created: true, name: String(args.name ?? 'unnamed-key'), key: plain, permissions: perms, expires_at: expiresAt, warning: 'Save this key now — it cannot be shown again.' }),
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
            used_tokens: used,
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