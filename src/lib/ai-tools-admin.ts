/* ============================================================
   Admin-only AI tools (v4.8.7)
   ─────────────────────────────────────────────────────────────
   These exist ONLY for admins. The catalog the caller receives is
   built per-caller (enabledTools filters group 'admin'), so a normal
   user asking for the tool list never learns they exist, and calling
   one anyway is refused twice: unknown to their catalog, and
   re-checked here by level.

   Every tool executes through the SAME service functions the admin
   routes use — one rulebook. Owner-only actions (minting/revoking
   admins, banning, deleting) stay owner-only, exactly like the HTTP
   routes. Every action is announced in the agent log and audited.
   ============================================================ */

import type { D1Database } from '@cloudflare/workers-types'
import { publishEvent } from './events'
import { bumpTokenVersion } from './db'

/** The admin tools, in OpenAI function format, for THIS caller's level. */
export function adminToolDefs(level: string): Array<{ type: 'function'; function: { name: string; description: string; parameters: unknown } }> {
  const owner = level === 'owner'
  const write = owner || level === 'admin'
  const tools: Array<{ name: string; description: string; parameters: unknown }> = [
    { name: 'admin_stats', description: "Server statistics: total users, keys, admins, requests today, AI usage today. Read-only, safe to call anytime.", parameters: { type: 'object', properties: {}, required: [] } },
    { name: 'admin_list_users', description: "List users (newest first) with their status and role. Optional page param, 25 per page.", parameters: { type: 'object', properties: { page: { type: 'number', description: '1-based page number, default 1' } }, required: [] } },
    { name: 'admin_find_user', description: "Find a user by their EXACT email or id. Use admin_list_users when the email is unknown.", parameters: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] } },
    { name: 'admin_user_detail', description: "Everything about one user: status, role, admin level, key count, last seen, created date. Read-only.", parameters: { type: 'object', properties: { user_id: { type: 'string', description: 'the id from admin_list_users or admin_find_user' } }, required: ['user_id'] } },
    { name: 'admin_audit_tail', description: "The last N admin actions on this server (who did what, and when).", parameters: { type: 'object', properties: { limit: { type: 'number', description: 'default 10, max 25' } }, required: [] } },
  ]
  if (owner) tools.push({
    name: 'admin_ban_user',
    description: "Ban a user by id: they can no longer log in or use their keys (owners cannot be banned). Destructive.",
    parameters: { type: 'object', properties: { user_id: { type: 'string' }, reason: { type: 'string' } }, required: ['user_id'] },
  }, {
    name: 'admin_unban_user',
    description: "Lift a ban so the user can sign in again.",
    parameters: { type: 'object', properties: { user_id: { type: 'string' } }, required: ['user_id'] },
  }, {
    name: 'admin_grant_admin',
    description: "Grant admin to a user by email (owner-only: only you can mint admins). Optional level 'admin' or 'readonly' (default 'admin').",
    parameters: { type: 'object', properties: { email: { type: 'string' }, level: { type: 'string', description: "admin | readonly (default admin)" } }, required: ['email'] },
  }, {
    name: 'admin_revoke_admin',
    description: "Revoke a user's admin grant (owner-only). Takes effect immediately.",
    parameters: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] },
  }, {
    name: 'admin_set_maintenance',
    description: "Turn maintenance mode on/off server-wide (owner-only).",
    parameters: { type: 'object', properties: { on: { type: 'boolean' }, message: { type: 'string' } }, required: ['on'] },
  }, {
    name: 'admin_delete_user',
    description: "Permanently delete a user and everything they own (owner-only, IRREVERSIBLE, owners refused).",
    parameters: { type: 'object', properties: { user_id: { type: 'string' } }, required: ['user_id'] },
  })
  if (write && !owner) tools.push({
    name: 'admin_suspend_user',
    description: "Temporarily suspend a user (their tokens stop working until reactivated).",
    parameters: { type: 'object', properties: { user_id: { type: 'string' }, reason: { type: 'string' } }, required: ['user_id'] },
  }, {
    name: 'admin_reactivate_user',
    description: "Reactivate a suspended user.",
    parameters: { type: 'object', properties: { user_id: { type: 'string' } }, required: ['user_id'] },
  }, {
    name: 'admin_force_logout',
    description: "Sign out every device of a user at once (their access tokens die immediately).",
    parameters: { type: 'object', properties: { user_id: { type: 'string' } }, required: ['user_id'] },
  }, {
    name: 'admin_revoke_key',
    description: "Revoke a specific API key anywhere on the server by its id (full admins only).",
    parameters: { type: 'object', properties: { key_id: { type: 'string' } }, required: ['key_id'] },
  })
  return tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.parameters } }))
}

/** One admin tool call, executed as the ADMIN caller. Returns the JSON-string
    result plus a human summary for the log. Never throws. */
const OWNER_ONLY = new Set(['admin_ban_user', 'admin_unban_user', 'admin_grant_admin', 'admin_revoke_admin', 'admin_set_maintenance', 'admin_delete_user'])
const WRITE_TOOLS = new Set(['admin_suspend_user', 'admin_reactivate_user', 'admin_force_logout', 'admin_revoke_key'])

export async function executeAdminTool(
  name: string,
  args: Record<string, unknown>,
  ctx: { env: any; adminUserId: string; level: 'owner' | 'admin' | 'readonly' | 'none' }
): Promise<{ ok: boolean; content: string; summary: string }> {
  // defence in depth: the caller's catalog never lists these for non-admins,
  // and here the level is checked again before anything runs — the same
  // owner-only rule the HTTP admin routes enforce.
  if (OWNER_ONLY.has(name) && ctx.level !== 'owner') {
    return { ok: false, content: 'That action is reserved for the server owner.', summary: 'owner only' }
  }
  if (WRITE_TOOLS.has(name) && ctx.level === 'readonly') {
    return { ok: false, content: 'Readonly admins can look but not change.', summary: 'readonly' }
  }
  if (ctx.level === 'none') {
    return { ok: false, content: 'Admin tools are not available on your account.', summary: 'not an admin' }
  }
  const db = ctx.env.DB as D1Database
  const clip = (v: unknown) => JSON.stringify(v).slice(0, 2000)
  try {
    switch (name) {
      case 'admin_stats': {
        const [users, keys, admins, logs, ai] = await Promise.all([
          db.prepare(`SELECT COUNT(*) n FROM users`).first<{ n: number }>(),
          db.prepare(`SELECT COUNT(*) n FROM api_keys`).first<{ n: number }>(),
          db.prepare(`SELECT COUNT(*) n FROM admins`).first<{ n: number }>().catch(() => ({ n: 0 })),
          db.prepare(`SELECT COUNT(*) n FROM api_logs WHERE created_at > datetime('now', '-1 day')`).first<{ n: number }>().catch(() => ({ n: 0 })),
          db.prepare(`SELECT COALESCE(SUM(total_tokens), 0) n FROM ai_usage WHERE day = date('now')`).first<{ n: number }>().catch(() => ({ n: 0 })),
        ])
        return { ok: true, content: clip({ users: users?.n ?? 0, api_keys: keys?.n ?? 0, admins: admins?.n ?? 0, requests_24h: logs?.n ?? 0, ai_tokens_today: ai?.n ?? 0 }), summary: `read server stats` }
      }
      case 'admin_list_users': {
        const page = Math.max(1, Number(args.page ?? 1))
        const rows = await db.prepare(
          `SELECT id, email, role, status, created_at FROM users ORDER BY created_at DESC LIMIT 25 OFFSET ?`
        ).bind((page - 1) * 25).all()
        const list = (rows.results ?? []).map((u: any) => ({ id: String(u.id).slice(0, 8), email: u.email, status: u.status, role: u.role }))
        return { ok: true, content: clip({ page, users: list }), summary: `listed ${list.length} users (page ${page})` }
      }
      case 'admin_find_user': {
        const email = String(args.email ?? '').trim()
        if (!email) return { ok: false, content: 'An email is required.', summary: 'find miss' }
        const u = await db.prepare(`SELECT id, email, role, status, created_at FROM users WHERE email = ? LIMIT 1`).bind(email).first<any>()
        if (!u) return { ok: false, content: `No user with the email ${email}.`, summary: 'find miss' }
        return { ok: true, content: clip({ id: String(u.id).slice(0, 8), full_id: u.id, email: u.email, status: u.status, role: u.role }), summary: `found ${u.email}` }
      }
      case 'admin_user_detail': {
        const id = String(args.user_id ?? '').trim()
        if (!id) return { ok: false, content: 'A user_id is required.', summary: 'detail miss' }
        // prefix resolution like the API-key revoke: admins see the 8-char form
        const hit = await db.prepare(`SELECT id FROM users WHERE id = ? OR id LIKE ? LIMIT 2`).bind(id, `${id}%`).all()
        const ids = (hit.results ?? []).map((r: any) => String(r.id))
        if (ids.length === 0) return { ok: false, content: `No user with the id ${id}.`, summary: 'detail miss' }
        if (ids.length > 1) return { ok: false, content: `The id ${id} matches more than one user — be more specific.`, summary: 'detail ambiguous' }
        const uid = ids[0]
        const u = await db.prepare(`SELECT id, email, role, status, created_at, updated_at FROM users WHERE id = ?`).bind(uid).first<any>()
        const keys = await db.prepare(`SELECT COUNT(*) n FROM api_keys WHERE user_id = ?`).bind(uid).first<{ n: number }>()
        const adminRow = await db.prepare(`SELECT role FROM admins WHERE email = ? LIMIT 1`).bind(u?.email).first<any>().catch(() => null)
        return { ok: true, content: clip({ id: String(uid).slice(0, 8), email: u?.email, status: u?.status, role: u?.role, api_keys: keys?.n ?? 0, admin: adminRow ? adminRow.role : 'none', created_at: u?.created_at }), summary: `read ${u?.email}'s record` }
      }
      case 'admin_audit_tail': {
        const limit = Math.min(Math.max(Number(args.limit ?? 10), 1), 25)
        const rows = await db.prepare(`SELECT action, target, actor_user_id, created_at FROM admin_audit ORDER BY id DESC LIMIT ?`).bind(limit).all().catch(() => ({ results: [] }))
        const list = (rows.results ?? []).map((a: any) => ({ action: a.action, target: a.target, when: a.created_at }))
        return { ok: true, content: clip(list), summary: `read the last ${list.length} admin actions` }
      }
      case 'admin_suspend_user':
      case 'admin_reactivate_user': {
        const target = await resolveUser(db, args.user_id)
        if ('error' in target) return { ok: false, content: target.error, summary: `${name} miss` }
        if (target.email && await isOwnerEmail(db, ctx.env, target.email)) return { ok: false, content: 'That account is an owner — owners cannot be suspended.', summary: 'owner protected' }
        const status = name === 'admin_suspend_user' ? 'suspended' : 'active'
        await db.prepare(`UPDATE users SET status = ?, updated_at = datetime('now') WHERE id = ?`).bind(status, target.id).run()
        if (name === 'admin_suspend_user') await bumpTokenVersion(db, target.id)
        await publishEvent(db, ctx.adminUserId, name, { target: target.email, reason: args.reason })
        await audit(db, ctx.adminUserId, name, target.email)
        return { ok: true, content: `User ${target.email} is now ${status}.`, summary: `${status} ${target.email}` }
      }
      case 'admin_ban_user':
      case 'admin_unban_user': {
        const target = await resolveUser(db, args.user_id)
        if ('error' in target) return { ok: false, content: target.error, summary: `${name} miss` }
        if (target.email && await isOwnerEmail(db, ctx.env, target.email)) return { ok: false, content: 'That account is an owner — owners cannot be banned.', summary: 'owner protected' }
        const status = name === 'admin_ban_user' ? 'banned' : 'active'
        await db.prepare(`UPDATE users SET status = ?, updated_at = datetime('now') WHERE id = ?`).bind(status, target.id).run()
        await bumpTokenVersion(db, target.id)
        await publishEvent(db, ctx.adminUserId, name, { target: target.email, reason: args.reason })
        await audit(db, ctx.adminUserId, name, target.email)
        return { ok: true, content: `User ${target.email} is now ${status}.`, summary: `${status} ${target.email}` }
      }
      case 'admin_force_logout': {
        const target = await resolveUser(db, args.user_id)
        if ('error' in target) return { ok: false, content: target.error, summary: 'force-logout miss' }
        await bumpTokenVersion(db, target.id)
        await publishEvent(db, ctx.adminUserId, 'admin.force_logout', { target: target.email })
        await audit(db, ctx.adminUserId, 'admin_force_logout', target.email)
        return { ok: true, content: `${target.email} has been signed out of every device.`, summary: `force-logged-out ${target.email}` }
      }
      case 'admin_revoke_key': {
        const keyId = String(args.key_id ?? '').trim()
        if (!keyId) return { ok: false, content: 'A key_id is required.', summary: 'key-revoke miss' }
        const row = await db.prepare(`SELECT id FROM api_keys WHERE id = ? OR id LIKE ? LIMIT 2`).bind(keyId, `${keyId}%`).all()
        const ids = (row.results ?? []).map((r: any) => String(r.id))
        if (ids.length === 0) return { ok: false, content: `No key with the id ${keyId} on this server.`, summary: 'key-revoke miss' }
        if (ids.length > 1) return { ok: false, content: `The id ${keyId} matches more than one key — be more specific.`, summary: 'key-revoke ambiguous' }
        await db.prepare(`DELETE FROM api_keys WHERE id = ?`).bind(ids[0]).run()
        await publishEvent(db, ctx.adminUserId, 'api_key.revoked', { key_id: ids[0] })
        await audit(db, ctx.adminUserId, 'admin_revoke_key', ids[0])
        return { ok: true, content: `Key ${ids[0].slice(0, 8)} has been revoked.`, summary: `revoked key ${ids[0].slice(0, 8)}` }
      }
      case 'admin_grant_admin': {
        const email = String(args.email ?? '').trim().toLowerCase()
        if (!email) return { ok: false, content: 'An email is required.', summary: 'grant miss' }
        const u = await db.prepare(`SELECT id FROM users WHERE email = ?`).bind(email).first<{ id: string }>()
        if (!u) return { ok: false, content: `No user with the email ${email} — they must sign up first.`, summary: 'grant miss' }
        if (await isOwnerEmail(db, ctx.env, email)) return { ok: false, content: 'That account is already an owner.', summary: 'grant refused' }
        const role = args.level === 'readonly' ? 'readonly' : 'admin'
        // the real table: admins (id, email UNIQUE, role, granted_by, created_at);
        // re-granting updates the role instead of failing on the unique email
        const existing = await db.prepare(`SELECT id FROM admins WHERE email = ?`).bind(email).first<{ id: string }>()
        if (existing) {
          await db.prepare(`UPDATE admins SET role = ?, granted_by = ? WHERE id = ?`).bind(role, ctx.adminUserId, existing.id).run()
        } else {
          await db.prepare(`INSERT INTO admins (email, role, granted_by) VALUES (?, ?, ?)`).bind(email, role, ctx.adminUserId).run()
        }
        await publishEvent(db, ctx.adminUserId, 'admin.granted', { target: email, role })
        await audit(db, ctx.adminUserId, 'admin_grant_admin', email)
        return { ok: true, content: `${email} is now ${role === 'readonly' ? 'a readonly admin' : 'a full admin'}.`, summary: `granted ${role} to ${email}` }
      }
      case 'admin_revoke_admin': {
        const email = String(args.email ?? '').trim().toLowerCase()
        if (!email) return { ok: false, content: 'An email is required.', summary: 'revoke-grant miss' }
        const changed = await db.prepare(`DELETE FROM admins WHERE email = ?`).bind(email).run()
        if (!changed.meta?.changes) return { ok: false, content: `${email} has no admin grant.`, summary: 'revoke-grant miss' }
        await publishEvent(db, ctx.adminUserId, 'admin.revoked', { target: email })
        await audit(db, ctx.adminUserId, 'admin_revoke_admin', email)
        return { ok: true, content: `${email} is no longer an admin.`, summary: `revoked ${email}'s admin` }
      }
      case 'admin_set_maintenance': {
        const on = args.on === true
        const message = String(args.message ?? 'We are doing scheduled maintenance — back shortly.').slice(0, 200)
        await db.prepare(`CREATE TABLE IF NOT EXISTS server_flags (key TEXT PRIMARY KEY, value TEXT)`).run()
        await db.prepare(`INSERT INTO server_flags (key, value) VALUES ('maintenance', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(on ? `on|${message}` : 'off').run()
        await publishEvent(db, ctx.adminUserId, 'admin.maintenance', { on, message })
        await audit(db, ctx.adminUserId, 'admin_set_maintenance', on ? 'on' : 'off')
        return { ok: true, content: on ? `Maintenance mode is ON: "${message}"` : 'Maintenance mode is OFF.', summary: `maintenance ${on ? 'on' : 'off'}` }
      }
      case 'admin_delete_user': {
        const target = await resolveUser(db, args.user_id)
        if ('error' in target) return { ok: false, content: target.error, summary: 'delete miss' }
        if (target.email && await isOwnerEmail(db, ctx.env, target.email)) return { ok: false, content: 'That account is an owner — the server cannot delete itself out of its own admin list.', summary: 'owner protected' }
        await db.prepare(`DELETE FROM users WHERE id = ?`).bind(target.id).run()
        await publishEvent(db, ctx.adminUserId, 'admin.user_deleted', { target: target.email })
        await audit(db, ctx.adminUserId, 'admin_delete_user', target.email)
        return { ok: true, content: `User ${target.email} has been permanently deleted with everything they owned.`, summary: `deleted ${target.email}` }
      }
      default:
        return { ok: false, content: `Admin tool ${name} is not implemented.`, summary: 'unimplemented' }
    }
  } catch (e) {
    return { ok: false, content: `Admin tool ${name} failed: ${e instanceof Error ? e.message : String(e)}`, summary: `${name} threw` }
  }
}

async function resolveUser(db: D1Database, raw: unknown): Promise<{ id: string; email: string } | { error: string }> {
  const id = String(raw ?? '').trim()
  if (!id) return { error: 'A user_id is required (admin_list_users or admin_find_user shows the ids).' }
  const hit = await db.prepare(`SELECT id, email FROM users WHERE id = ? OR id LIKE ? LIMIT 2`).bind(id, `${id}%`).all()
  const rows = hit.results ?? []
  if (rows.length === 0) return { error: `No user with the id ${id}.` }
  if (rows.length > 1) return { error: `The id ${id} matches more than one user — be more specific.` }
  return { id: String(rows[0].id), email: String(rows[0].email) }
}

async function isOwnerEmail(db: D1Database, env: any, email: string): Promise<boolean> {
  const owners = String(env.ADMIN_EMAILS ?? '').split(',').map((e: string) => e.trim().toLowerCase()).filter(Boolean)
  return owners.includes(String(email).toLowerCase())
}

async function audit(db: D1Database, actorUserId: string, action: string, target: string) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS admin_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, target TEXT, actor_user_id TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`).run().catch(() => {})
  await db.prepare(`INSERT INTO admin_audit (action, target, actor_user_id) VALUES (?, ?, ?)`).bind(action, target, actorUserId).run().catch(() => {})
}