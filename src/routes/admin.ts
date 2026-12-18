/* ============================================================
   Admin routes — three levels, resolved per request

   owner    — the email(s) in ADMIN_EMAILS. Full powers + the ONLY
              ones who can mint or revoke admins.
   admin    — full admin powers minted by the owner (users, logs,
              role changes). Cannot mint/revoke admins.
   readonly — PARTIAL access minted by the owner: read users + stats
              + the admin list only. No logs, no writes, nothing
              sensitive. Any mutating call gets 403 admin_readonly.

   Everyone else gets 401 (bad token) or 403 (valid user, no grant).
   Grants live in the `admins` table (v4.1), so promoting someone no
   longer needs an env change + redeploy.
   ============================================================ */

import { Hono } from 'hono'
import type { Bindings, Variables } from '../types'
import { verifyJWT } from '../lib/jwt'
import { assertTokenFresh } from '../middleware/auth'
import {
  ensureAuthTablesOnce,
  bumpTokenVersion,
  deleteAdminRow,
  deleteAllUserRefreshTokens,
  deleteUserCascade,
  getAdminByEmail,
  listAdminRows,
  listAuditRows,
  logRequest,
  setUserStatus,
  upsertAdminRow,
  writeAudit,
} from '../lib/db'
import { VERSION } from '../version'
import { publishEvent } from '../lib/events'
import { adminGrantSchema, adminRoleSchema, parseWith } from '../lib/validate'

const admin = new Hono<{ Bindings: Bindings; Variables: Variables }>()

/** Parse ADMIN_EMAILS into a lowercase set. */
function adminEmails(c: any): Set<string> {
  return new Set(
    (c.env.ADMIN_EMAILS ?? '')
      .split(',')
      .map((e: string) => e.trim().toLowerCase())
      .filter(Boolean)
  )
}

/**
 * Resolve the caller's admin level: owner (env bootstrap) beats the
 * `admins` table, which holds the owner-minted grants.
 */
async function resolveLevel(c: any, payload: any): Promise<'owner' | 'admin' | 'readonly' | null> {
  if (adminEmails(c).has(String(payload.email).toLowerCase())) return 'owner'
  await ensureAuthTablesOnce(c.env.DB)
  const row = await getAdminByEmail(c.env.DB, payload.email)
  if (row?.role === 'admin' || row?.role === 'readonly') return row.role
  return null
}

/**
 * v4.9.1: guarantee the admins are ALWAYS in the user list.
 *
 * The window query is newest-first, so a long tail of newer rows pushes the
 * owner accounts (registered at the fork, before ~700 rows of test junk)
 * past LIMIT 500 — they vanished from the console entirely, and the
 * owner-delete guard then answered 404 on an undefined id instead of the
 * 409 it promises. Owners come from ADMIN_EMAILS (the source of truth);
 * the `admins` table is the supplementary list of owner-minted grants.
 * Both are looked up by email, so no pagination window can ever hide an
 * admin again. Every row also gains a computed `admin_level` so the
 * console can badge who is who.
 */
async function withAdminsAlwaysPresent(c: any, rows: any[]): Promise<any[]> {
  const owners = adminEmails(c)
  let granted: { email: string; role: string }[] = []
  try {
    await ensureAuthTablesOnce(c.env.DB)
    granted = (await listAdminRows(c.env.DB)).map((r: any) => ({
      email: String(r.email ?? '').toLowerCase(),
      role: String(r.role ?? ''),
    }))
  } catch {
    // a grants-table blip must never break the plain user list
  }
  const levelOf = (email: string): 'owner' | 'admin' | 'readonly' | null => {
    const e = String(email ?? '').toLowerCase()
    if (owners.has(e)) return 'owner'
    const g = granted.find((x) => x.email === e)
    return g?.role === 'admin' || g?.role === 'readonly' ? g.role : null
  }
  const seen = new Set(rows.map((r: any) => r.id))
  const emails = [...new Set([...owners, ...granted.map((g) => g.email)])]
  for (const email of emails) {
    const row = (await c.env.DB.prepare(
      `SELECT id, email, role, status, created_at, updated_at FROM users WHERE lower(email) = lower(?) LIMIT 1`
    ).bind(email).first()) as any
    if (row && !seen.has(row.id)) {
      seen.add(row.id)
      rows.push(row)
    }
  }
  return rows
    .map((r: any) => ({ ...r, admin_level: levelOf(r.email) }))
    .sort((a: any, b: any) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
}

/** Guard: valid, fresh access token AND some admin grant. */
async function adminGuard(c: any, next: any) {
  const authHeader = c.req.header('Authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401)
  }
  const payload = await verifyJWT(authHeader.slice(7), c.env.JWT_SECRET, 'access')
  if (!payload) {
    return c.json({ error: 'Invalid or expired token' }, 401)
  }
  const stale = await assertTokenFresh(c, payload)
  if (stale) return stale

  const level = await resolveLevel(c, payload)
  if (!level) {
    await logRequest(c.env.DB, '/api/v1/admin', c.req.method, c.req.header('CF-Connecting-IP') ?? 'unknown', 403, payload.sub)
    return c.json({ error: 'Forbidden: admin access only', code: 'not_admin' }, 403)
  }
  c.set('user', payload)
  c.set('admin', payload)
  c.set('adminLevel', level)
  await next()
}

/** Guard for mutating admin routes: readonly admins bounce here. */
function requireWrite(c: any): Response | null {
  if (c.get('adminLevel') === 'readonly') {
    return c.json(
      { error: 'Read-only admin: this action needs a full admin', code: 'admin_readonly' },
      403
    )
  }
  return null
}

admin.use('*', adminGuard)

/* -- Module map -- */
admin.get('/', (c) => {
  return c.json({
    module: 'admin',
    version: `v${VERSION}`,
    your_level: c.get('adminLevel'),
    levels: {
      owner: 'full powers + the only level who can mint/revoke admins',
      admin: 'full admin powers (users, logs, role changes)',
      readonly: 'partial: read users, stats and the admin list only',
    },
    endpoints: [
      'GET    /api/v1/admin/me',
      'GET    /api/v1/admin/stats',
      'GET    /api/v1/admin/users',
      'GET    /api/v1/admin/logs?limit=50       (full admins)',
      'GET    /api/v1/admin/admins              (any level)',
      'POST   /api/v1/admin/admins              (owner only)',
      'DELETE /api/v1/admin/admins/:id          (owner only)',
      'POST   /api/v1/admin/users/:id/role      (full admins)',
      'POST   /api/v1/admin/users/:id/suspend   (full admins)',
      'POST   /api/v1/admin/users/:id/ban       (full admins)',
      'POST   /api/v1/admin/users/:id/reactivate (full admins)',
      'POST   /api/v1/admin/users/:id/force-logout (full admins)',
      'DELETE /api/v1/admin/users/:id           (full admins; owners refused)',
      'GET    /api/v1/admin/audit?limit=100     (full admins)',
      'GET    /api/v1/admin/export?type=users|items|logs|audit&format=json|csv  (full admins)',
    ],
  })
})

/* -- Who am I (admin identity + level) -- */
admin.get('/me', (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Unauthorized' }, 401)
  return c.json({
    status: 'ok',
    admin: { id: user.sub, email: user.email, role: user.role, level: c.get('adminLevel') },
  })
})

/* -- Live server stats -- */
admin.get('/stats', async (c) => {
  await ensureAuthTablesOnce(c.env.DB)
  const one = (q: string) => c.env.DB.prepare(q).first<{ n: number }>()
  try {
    const [users, apiKeys, liveSessions, logs24h, items, pendingOtp, rateLimitedIps, admins] = await Promise.all([
      one('SELECT COUNT(*) AS n FROM users'),
      one('SELECT COUNT(*) AS n FROM api_keys'),
      one("SELECT COUNT(*) AS n FROM refresh_tokens WHERE expires_at > datetime('now')"),
      one("SELECT COUNT(*) AS n FROM api_logs WHERE created_at > datetime('now', '-1 day')"),
      one('SELECT COUNT(*) AS n FROM items'),
      one("SELECT COUNT(*) AS n FROM otp_codes WHERE used = 0 AND expires_at > datetime('now')"),
      one('SELECT COUNT(DISTINCT ip) AS n FROM rate_limits'),
      one('SELECT COUNT(*) AS n FROM admins'),
    ])
    return c.json({
      status: 'ok',
      server: { version: VERSION },
      counts: {
        users: users?.n ?? 0,
        api_keys: apiKeys?.n ?? 0,
        live_sessions: liveSessions?.n ?? 0,
        requests_24h: logs24h?.n ?? 0,
        items: items?.n ?? 0,
        pending_otp: pendingOtp?.n ?? 0,
        rate_limited_ips: rateLimitedIps?.n ?? 0,
        admins: admins?.n ?? 0,
      },
    })
  } catch (e) {
    return c.json({ error: 'Stats query failed', message: e instanceof Error ? e.message : String(e) }, 500)
  }
})

/* -- User list (non-sensitive columns only; readable by every level) -- */
admin.get('/users', async (c) => {
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '100', 10) || 100, 1), 500)
  const { results } = await c.env.DB.prepare(
    `SELECT id, email, role, status, created_at, updated_at FROM users ORDER BY created_at DESC LIMIT ?`
  ).bind(limit).all()
  // v4.9.1: the window is newest-first and capped at 500, so the owner
  // accounts (older than the junk tail) could fall outside it entirely.
  // Merge them (ADMIN_EMAILS + the admins table) so the console and the
  // owner guards never depend on where the window happens to end.
  const users = await withAdminsAlwaysPresent(c, [...(results ?? [])])
  return c.json({ status: 'ok', users, count: users.length })
})

/* -- Recent request logs (carries IPs: full admins only, not readonly) -- */
admin.get('/logs', async (c) => {
  const denied = requireWrite(c)
  if (denied) return denied
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50', 10) || 50, 1), 500)
  const { results } = await c.env.DB.prepare(
    `SELECT id, endpoint, method, ip, user_id, api_key_id, status, created_at
     FROM api_logs ORDER BY id DESC LIMIT ?`
  ).bind(limit).all()
  return c.json({ status: 'ok', logs: results ?? [], count: (results ?? []).length })
})

/* -- Owner-minted admin grants (any level may read the list) -- */
admin.get('/admins', async (c) => {
  await ensureAuthTablesOnce(c.env.DB)
  const rows = await listAdminRows(c.env.DB)
  return c.json({
    status: 'ok',
    owners: [...adminEmails(c)],
    admins: rows,
    count: rows.length,
  })
})

/* -- Mint / change an admin grant — OWNER ONLY (the ADMIN_EMAILS owner) -- */
admin.post('/admins', async (c) => {
  if (c.get('adminLevel') !== 'owner') {
    return c.json(
      { error: 'Owner only: only the owner (ADMIN_EMAILS) can mint admins', code: 'owner_only' },
      403
    )
  }
  const body = await c.req.json().catch(() => null)
  const parsed = await parseWith(body, adminGrantSchema)
  if (!parsed.ok) return parsed.response

  const email = parsed.data.email
  // The grantee must be a registered account: no point granting admin to a
  // stranger, and it keeps the grant list tied to real users.
  const user = await c.env.DB.prepare(`SELECT id, email FROM users WHERE email = ?`).bind(email).first<{ id: string; email: string }>()
  if (!user) {
    return c.json({ error: 'User not found: that email has no account yet', code: 'user_not_found' }, 404)
  }
  // An owner email can never be downgraded to a partial grant.
  if (adminEmails(c).has(email)) {
    return c.json({ error: 'That email is already an owner (ADMIN_EMAILS)', code: 'already_owner' }, 409)
  }

  const actor = c.get('user')
  const row = await upsertAdminRow(c.env.DB, email, parsed.data.role, actor?.email ?? 'owner')
  try {
    await publishEvent(c.env.DB, null, 'admin.granted', { email, role: parsed.data.role }, 'system')
  } catch {
    // events are best-effort
  }
  await writeAudit(c.env.DB, { actorId: actor?.sub, actorEmail: actor?.email, action: 'admin.granted', target: email, detail: { role: parsed.data.role } })
  await logRequest(c.env.DB, '/api/v1/admin/admins', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 201, actor?.sub)

  return c.json({
    status: 'granted',
    admin: row,
    note:
      parsed.data.role === 'readonly'
        ? 'Partial access: reads users + stats only, no writes, no logs, nothing sensitive.'
        : 'Full admin powers (cannot mint or revoke admins).',
  }, 201)
})

/* -- Revoke a grant — OWNER ONLY -- */
admin.delete('/admins/:id', async (c) => {
  if (c.get('adminLevel') !== 'owner') {
    return c.json(
      { error: 'Owner only: only the owner (ADMIN_EMAILS) can revoke admins', code: 'owner_only' },
      403
    )
  }
  const id = c.req.param('id')
  const removed = await deleteAdminRow(c.env.DB, id)
  if (!removed) {
    return c.json({ error: 'Admin grant not found' }, 404)
  }
  const actor = c.get('user')
  await writeAudit(c.env.DB, { actorId: actor?.sub, actorEmail: actor?.email, action: 'admin.revoked', target: id, detail: {} })
  await logRequest(c.env.DB, '/api/v1/admin/admins/:id', 'DELETE', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, actor?.sub)
  return c.json({ status: 'revoked', id, note: 'Their access ends on the next request.' })
})

/* -- v4.2: user management (suspend / ban / reactivate / force-logout / delete) -- */

/** Shared guard for user mutations: full admins only, owners can't be touched. */
async function guardTargetUser(c: any, id: string): Promise<{ user: { id: string; email: string } | null; response: Response | null }> {
  const denied = requireWrite(c)
  if (denied) return { user: null, response: denied }
  // c is any in this helper, so cast instead of passing type args to an untyped call
  const row = (await c.env.DB.prepare(`SELECT id, email FROM users WHERE id = ?`).bind(id).first()) as { id: string; email: string } | null
  if (!row) return { user: null, response: c.json({ error: 'User not found' }, 404) }
  if (adminEmails(c).has(String(row.email).toLowerCase())) {
    return { user: null, response: c.json({ error: 'That account is an owner (ADMIN_EMAILS) and cannot be managed this way', code: 'target_is_owner' }, 409) }
  }
  return { user: row, response: null }
}

/** Kill every session: refresh tokens deleted + token version bumped. */
async function killSessions(c: any, userId: string) {
  await deleteAllUserRefreshTokens(c.env.DB, userId)
  await bumpTokenVersion(c.env.DB, userId)
}

admin.post('/users/:id/suspend', async (c) => {
  const guarded = await guardTargetUser(c, c.req.param('id'))
  if (guarded.response) return guarded.response
  const status = await setUserStatus(c.env.DB, guarded.user!.id, 'suspended')
  await killSessions(c, guarded.user!.id)
  await writeAudit(c.env.DB, { actorId: c.get('user')?.sub, actorEmail: c.get('user')?.email, action: 'user.suspended', target: guarded.user!.id, detail: { email: guarded.user!.email, status } })
  await logRequest(c.env.DB, '/api/v1/admin/users/:id/suspend', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, guarded.user!.id)
  return c.json({ status: 'suspended', id: guarded.user!.id, note: 'Account cannot log in; sessions signed out. Reactivate to restore.' })
})

admin.post('/users/:id/ban', async (c) => {
  const guarded = await guardTargetUser(c, c.req.param('id'))
  if (guarded.response) return guarded.response
  const status = await setUserStatus(c.env.DB, guarded.user!.id, 'banned')
  await killSessions(c, guarded.user!.id)
  await writeAudit(c.env.DB, { actorId: c.get('user')?.sub, actorEmail: c.get('user')?.email, action: 'user.banned', target: guarded.user!.id, detail: { email: guarded.user!.email, status } })
  await logRequest(c.env.DB, '/api/v1/admin/users/:id/ban', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, guarded.user!.id)
  return c.json({ status: 'banned', id: guarded.user!.id, note: 'Account is locked out at login; sessions signed out.' })
})

admin.post('/users/:id/reactivate', async (c) => {
  const guarded = await guardTargetUser(c, c.req.param('id'))
  if (guarded.response) return guarded.response
  const status = await setUserStatus(c.env.DB, guarded.user!.id, 'active')
  await writeAudit(c.env.DB, { actorId: c.get('user')?.sub, actorEmail: c.get('user')?.email, action: 'user.reactivated', target: guarded.user!.id, detail: { email: guarded.user!.email, status } })
  await logRequest(c.env.DB, '/api/v1/admin/users/:id/reactivate', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, guarded.user!.id)
  return c.json({ status: 'active', id: guarded.user!.id, note: 'Account can log in again.' })
})

admin.post('/users/:id/force-logout', async (c) => {
  const denied = requireWrite(c)
  if (denied) return denied
  const id = c.req.param('id')
  const exists = await c.env.DB.prepare(`SELECT id FROM users WHERE id = ?`).bind(id).first<{ id: string }>()
  if (!exists) return c.json({ error: 'User not found' }, 404)
  await killSessions(c, id)
  await writeAudit(c.env.DB, { actorId: c.get('user')?.sub, actorEmail: c.get('user')?.email, action: 'user.force_logout', target: id, detail: {} })
  await logRequest(c.env.DB, '/api/v1/admin/users/:id/force-logout', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, id)
  return c.json({ status: 'force_logged_out', id, note: 'Every session for this user is dead (refresh and access tokens).' })
})

/** Admin deletes a user account — same cascade as self-serve deletion. */
admin.delete('/users/:id', async (c) => {
  const denied = requireWrite(c)
  if (denied) return denied
  const actor = c.get('user')
  const id = c.req.param('id')
  if (id === actor?.sub) {
    return c.json({ error: 'You cannot delete your own account from the console', code: 'cannot_delete_self' }, 400)
  }
  const row = await c.env.DB.prepare(`SELECT id, email FROM users WHERE id = ?`).bind(id).first<{ id: string; email: string }>()
  if (!row) return c.json({ error: 'User not found' }, 404)
  if (adminEmails(c).has(String(row.email).toLowerCase())) {
    return c.json({ error: 'Owner accounts cannot be deleted (the server would lose admin)', code: 'target_is_owner' }, 409)
  }
  const counts = await deleteUserCascade(c.env.DB, row.id, row.email)
  await writeAudit(c.env.DB, { actorId: actor?.sub, actorEmail: actor?.email, action: 'user.deleted', target: row.id, detail: { email: row.email, removed: counts } })
  await logRequest(c.env.DB, '/api/v1/admin/users/:id', 'DELETE', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, row.id)
  return c.json({ status: 'user_deleted', id: row.id, removed: counts })
})

/* -- v4.2: audit trail (full admins only — entries carry emails) -- */
admin.get('/audit', async (c) => {
  const denied = requireWrite(c)
  if (denied) return denied
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '100', 10) || 100, 1), 500)
  const rows = await listAuditRows(c.env.DB, limit)
  return c.json({ status: 'ok', audit: rows, count: rows.length })
})

/* -- v4.2: data export (full admins only) -- */
admin.get('/export', async (c) => {
  const denied = requireWrite(c)
  if (denied) return denied
  const type = c.req.query('type') ?? 'users'
  const format = c.req.query('format') ?? 'json'
  let rows: Record<string, unknown>[] = []
  if (type === 'users') {
    const { results } = await c.env.DB.prepare(`SELECT id, email, role, status, created_at, updated_at FROM users ORDER BY created_at DESC LIMIT 5000`).all<Record<string, unknown>>()
    rows = results ?? []
  } else if (type === 'items') {
    const { results } = await c.env.DB.prepare(`SELECT id, name, value, app_id, created_at FROM items ORDER BY created_at DESC LIMIT 5000`).all<Record<string, unknown>>()
    rows = results ?? []
  } else if (type === 'logs') {
    const { results } = await c.env.DB.prepare(`SELECT id, endpoint, method, ip, user_id, status, created_at FROM api_logs ORDER BY id DESC LIMIT 5000`).all<Record<string, unknown>>()
    rows = results ?? []
  } else if (type === 'audit') {
    const audit = await listAuditRows(c.env.DB, 5000)
    rows = audit as unknown as Record<string, unknown>[]
  } else {
    return c.json({ error: 'type must be users | items | logs | audit' }, 400)
  }

  const stamp = new Date().toISOString().slice(0, 10)
  if (format === 'csv') {
    const cols = rows.length ? Object.keys(rows[0]) : (type === 'users' ? ['id', 'email', 'role', 'status', 'created_at', 'updated_at'] : ['id'])
    const escape = (v: unknown) => {
      const s = v === null || v === undefined ? '' : String(v)
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
    }
    const csv = [cols.join(','), ...rows.map((r) => cols.map((k) => escape(r[k])).join(','))].join('\n')
    await writeAudit(c.env.DB, { actorId: c.get('user')?.sub, actorEmail: c.get('user')?.email, action: 'admin.export', target: type, detail: { format, rows: rows.length } })
    return new Response(csv, { status: 200, headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="uas-${type}-${stamp}.csv"` } })
  }
  await writeAudit(c.env.DB, { actorId: c.get('user')?.sub, actorEmail: c.get('user')?.email, action: 'admin.export', target: type, detail: { format, rows: rows.length } })
  return c.json({ status: 'ok', type, count: rows.length, rows })
})

/* -- Promote / demote a user (legacy role column) — full admins -- */
admin.post('/users/:id/role', async (c) => {
  const denied = requireWrite(c)
  if (denied) return denied

  const body = await c.req.json().catch(() => null)
  const parsed = await parseWith(body, adminRoleSchema)
  if (!parsed.ok) return parsed.response
  const role = parsed.data.role
  const id = c.req.param('id')

  const before = await c.env.DB.prepare('SELECT role FROM users WHERE id = ?').bind(id).first<{ role: string }>()
  if (!before) {
    return c.json({ error: 'User not found' }, 404)
  }
  await c.env.DB.prepare("UPDATE users SET role = ?, updated_at = datetime('now') WHERE id = ?").bind(role, id).run()

  const actor = c.get('user')
  // A role change is a security event: kill their sessions immediately.
  await deleteAllUserRefreshTokens(c.env.DB, id)
  await bumpTokenVersion(c.env.DB, id)
  await writeAudit(c.env.DB, { actorId: actor?.sub, actorEmail: actor?.email, action: 'user.role_changed', target: id, detail: { previous_role: before.role, role } })
  await logRequest(c.env.DB, '/api/v1/admin/users/:id/role', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, actor?.sub)

  return c.json({
    status: 'role_updated',
    id,
    previous_role: before.role,
    role,
    note: "All of this user's sessions were signed out.",
  })
})

/* -- v4.5: realtime rooms management --
   stats are readable by every admin level (like /stats); every mutation
   needs a full admin (readonly bounces at requireWrite). */
import {
  ensureRoomsTables,
  listAllRoomsWithCounts,
  removeRoomMember,
  roomsStats,
  setMembershipStatus,
  setRoomClosed,
  setRoomInviteEnabled,
  setRoomMaxMembers,
} from '../lib/rooms'

admin.get('/rooms', async (c) => {
  await ensureRoomsTables(c.env.DB)
  const stats = await roomsStats(c.env.DB)
  const rooms = await listAllRoomsWithCounts(c.env.DB, 200)
  return c.json({ status: 'ok', stats, rooms, count: rooms.length })
})

/** Shared guard for room mutations: exists + full admin. */
async function guardRoom(c: any, id: string): Promise<{ room: any; response: Response | null }> {
  const denied = requireWrite(c)
  if (denied) return { room: null, response: denied }
  const room = (await c.env.DB.prepare(`SELECT id, name, owner_id FROM rooms WHERE id = ?`).bind(id).first()) as any
  if (!room) return { room: null, response: c.json({ error: 'Room not found', code: 'room_not_found' }, 404) }
  return { room, response: null }
}

admin.post('/rooms/:id/close', async (c) => {
  const guarded = await guardRoom(c, c.req.param('id'))
  if (guarded.response) return guarded.response
  const body = await c.req.json().catch(() => ({}))
  const closed = body?.closed !== false // default true for this action
  await setRoomClosed(c.env.DB, guarded.room.id, closed)
  await writeAudit(c.env.DB, { actorId: c.get('user')?.sub, actorEmail: c.get('user')?.email, action: 'admin.room_closed', target: guarded.room.id, detail: { closed, name: guarded.room.name } })
  await logRequest(c.env.DB, '/api/v1/admin/rooms/:id/close', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, c.get('user')?.sub)
  return c.json({
    status: closed ? 'closed' : 'reopened',
    id: guarded.room.id,
    note: closed
      ? 'Room is closed: no joins, requests, invites or new messages. Members can still read history.'
      : 'Room is open again.',
  })
})

admin.post('/rooms/:id/limit', async (c) => {
  const guarded = await guardRoom(c, c.req.param('id'))
  if (guarded.response) return guarded.response
  const body = await c.req.json().catch(() => ({}))
  const max = Number(body?.max_members ?? 0)
  if (!Number.isFinite(max) || max < 0) {
    return c.json({ error: 'max_members must be a number >= 0 (0 = unlimited)', code: 'invalid_body' }, 400)
  }
  await setRoomMaxMembers(c.env.DB, guarded.room.id, max)
  await writeAudit(c.env.DB, { actorId: c.get('user')?.sub, actorEmail: c.get('user')?.email, action: 'admin.room_limit', target: guarded.room.id, detail: { max_members: max } })
  await logRequest(c.env.DB, '/api/v1/admin/rooms/:id/limit', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, c.get('user')?.sub)
  return c.json({ status: 'limit_set', id: guarded.room.id, max_members: max })
})

admin.post('/rooms/:id/invite', async (c) => {
  const guarded = await guardRoom(c, c.req.param('id'))
  if (guarded.response) return guarded.response
  const body = await c.req.json().catch(() => ({}))
  const enabled = body?.enabled !== false
  await setRoomInviteEnabled(c.env.DB, guarded.room.id, enabled)
  await writeAudit(c.env.DB, { actorId: c.get('user')?.sub, actorEmail: c.get('user')?.email, action: 'admin.room_invite_toggle', target: guarded.room.id, detail: { enabled } })
  await logRequest(c.env.DB, '/api/v1/admin/rooms/:id/invite', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, c.get('user')?.sub)
  return c.json({ status: enabled ? 'invites_enabled' : 'invites_disabled', id: guarded.room.id, enabled })
})

/** Force-approve a pending request (admin override). */
admin.post('/rooms/:id/approve/:userId', async (c) => {
  const guarded = await guardRoom(c, c.req.param('id'))
  if (guarded.response) return guarded.response
  const ok = await setMembershipStatus(c.env.DB, guarded.room.id, c.req.param('userId'), 'active')
  if (!ok) return c.json({ error: 'No membership row for that user', code: 'request_not_found' }, 404)
  await writeAudit(c.env.DB, { actorId: c.get('user')?.sub, actorEmail: c.get('user')?.email, action: 'admin.room_member_approved', target: c.req.param('userId'), detail: { room: guarded.room.id } })
  await logRequest(c.env.DB, '/api/v1/admin/rooms/:id/approve/:userId', 'POST', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, c.get('user')?.sub)
  return c.json({ status: 'approved', room_id: guarded.room.id, user_id: c.req.param('userId') })
})

/** Kick a member out of any room (revoke access). */
admin.delete('/rooms/:id/members', async (c) => {
  const guarded = await guardRoom(c, c.req.param('id'))
  if (guarded.response) return guarded.response
  const body = await c.req.json().catch(() => ({}))
  const userId = String(body?.user_id ?? '')
  if (!userId) return c.json({ error: 'user_id required', code: 'invalid_body' }, 400)
  if (userId === guarded.room.owner_id) {
    return c.json({ error: 'The room owner cannot be removed', code: 'owner_cannot_leave' }, 409)
  }
  await removeRoomMember(c.env.DB, guarded.room.id, userId)
  await writeAudit(c.env.DB, { actorId: c.get('user')?.sub, actorEmail: c.get('user')?.email, action: 'admin.room_member_removed', target: userId, detail: { room: guarded.room.id } })
  await logRequest(c.env.DB, '/api/v1/admin/rooms/:id/members', 'DELETE', c.req.header('CF-Connecting-IP') ?? 'unknown', 200, c.get('user')?.sub)
  return c.json({ status: 'removed', room_id: guarded.room.id, user_id: userId })
})

export default admin