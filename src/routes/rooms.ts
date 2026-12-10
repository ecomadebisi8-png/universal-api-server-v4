/* ============================================================
   Realtime rooms (v4.4) — routes + live socket proxy
   ─────────────────────────────────────────────────────────────
   REST surface (JWT or API key, like the events module):

   POST   /api/v1/rooms                     create a room
   GET    /api/v1/rooms                     list my rooms
   GET    /api/v1/rooms/:id                 info + members + online count
   POST   /api/v1/rooms/:id/join            become a member
   POST   /api/v1/rooms/:id/leave           leave the room
   POST   /api/v1/rooms/:id/messages        post a message (also fan-out to live sockets)
   GET    /api/v1/rooms/:id/messages        history (cursor: id DESC, ?before_id=&limit=)
   WS     /api/v1/rooms/:id/ws?token=<jwt>  live socket (typing + presence + messages)

   Auth: JWT in the Authorization header, OR ?token=/X-API-Key.
   (WebSocket upgrades can't set headers from a browser, so the
   WS route accepts both a header and a query param.)
   The DO itself is only reachable through this route: membership
   is checked in D1 here FIRST, and the verified identity travels
   to the DO in x-uas-user — a Worker→DO call, not a client header.
   ============================================================ */

import { Hono } from 'hono'
import type { Bindings, Variables } from '../types'
import { verifyJWT } from '../lib/jwt'
import { hashApiKey } from '../lib/random'
import { getApiKeyByHash, getTokenVersion } from '../lib/db'
import { keyAllowsMethod } from '../middleware/auth'
import { parseJson } from '../lib/request'
import { publishEvent } from '../lib/events'
import {
  addRoomMember,
  countRoomMembers,
  createRoom,
  ensureRoomsTables,
  getRoom,
  getRoomByInviteCode,
  getUserIdByEmail,
  insertRoomMessage,
  isRoomMember,
  latestRoomMessages,
  leaveRoom,
  listPendingRequests,
  listRoomMembers,
  listRoomMessages,
  listRoomsForUser,
  removeRoomMember,
  requestRoomMembership,
  rotateInviteCode,
  setMembershipStatus,
  setRoomClosed,
  setRoomInviteEnabled,
  setRoomMaxMembers,
  type RoomMessageRow,
} from '../lib/rooms'

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>()

interface Caller {
  userId: string
  email: string
}

/** Resolve the caller for REST (JWT header or X-API-Key) and WS (?token=).
 *  A 3-segment query value is treated as a JWT (browsers can't set headers
 *  on a WebSocket upgrade); anything else is an API key. */
async function resolveCaller(c: any): Promise<Caller | null> {
  const authHeader = c.req.header('Authorization')
  if (authHeader?.startsWith('Bearer ')) {
    const payload = await verifyJWT(authHeader.slice(7), c.env.JWT_SECRET, 'access')
    if (payload?.sub) return { userId: payload.sub, email: payload.email ?? '' }
    return null
  }
  const key = c.req.header('X-API-Key') ?? c.req.query('token') ?? c.req.query('key') ?? ''
  if (!key) return null
  if (key.split('.').length === 3) {
    const payload = await verifyJWT(key, c.env.JWT_SECRET, 'access')
    if (!payload?.sub) return null
    const version = await getTokenVersion(c.env.DB, payload.sub)
    if (version === null || (payload.pv ?? 0) !== version) return null // fresh tokens only
    return { userId: payload.sub, email: payload.email ?? '' }
  }
  const row = await getApiKeyByHash(c.env.DB, await hashApiKey(key))
  if (!row) return null
  const uid = String(row.user_id ?? '')
  if (!uid) return null
  return { userId: uid, email: '' }
}

/** The DO namespace, or a 503 response when the binding is absent. */
function roomNamespace(c: any): DurableObjectNamespace | Response {
  const ns = c.env.ROOMS as DurableObjectNamespace | undefined
  if (!ns) return c.json({ error: 'Rooms storage not configured', code: 'rooms_unconfigured' }, 503)
  return ns
}

/**
 * Member-cap check (v4.5): rooms can set max_members (0 = unlimited).
 * Returns the 409 response to send, or null when the newcomer fits.
 */
async function enforceMemberLimit(c: any, room: { id: string; max_members?: number }): Promise<Response | null> {
  const max = Number(room.max_members ?? 0)
  if (!max || max <= 0) return null
  const count = await countRoomMembers(c.env.DB, room.id)
  if (count >= max) {
    return c.json(
      { error: `This room is full (${count}/${max} members)`, code: 'room_full', limit: max },
      409
    )
  }
  return null
}

function roomsDisabled(c: any): Response | null {
  if (c.env.ROOMS_ENABLED === 'false') {
    return c.json({ error: 'Rooms disabled', enabled: false }, 503)
  }
  return null
}

/** Guard a room-scoped route: auth + membership (owner always passes). */
async function loadRoomForCaller(c: any): Promise<{ room: any; caller: Caller } | Response> {
  const disabled = roomsDisabled(c)
  if (disabled) return disabled
  const caller = await resolveCaller(c)
  if (!caller) return c.json({ error: 'Unauthorized' }, 401)
  const room = await getRoom(c.env.DB, c.req.param('id'))
  if (!room) return c.json({ error: 'Room not found', code: 'room_not_found' }, 404)
  if (room.owner_id !== caller.userId && !(await isRoomMember(c.env.DB, room.id, caller.userId))) {
    return c.json({ error: 'Not a member of this room', code: 'room_not_member' }, 403)
  }
  return { room, caller }
}

/* -- Module info -- */
app.get('/', async (c) => {
  const disabled = roomsDisabled(c)
  if (disabled) return disabled
  await ensureRoomsTables(c.env.DB)
  return c.json({
    status: 'ok',
    module: 'rooms',
    version: 'v4.4',
    endpoints: [
      'POST /api/v1/rooms                       create a room {name} — returns an invite_code',
      'GET  /api/v1/rooms/mine                  list my rooms',
      'GET  /api/v1/rooms/:id                   info + members + online count',
      'POST /api/v1/rooms/:id/join              REQUEST to join by room id (pending until the owner approves)',
      'POST /api/v1/rooms/join-by-invite        join instantly with an invite code {code}',
      'POST /api/v1/rooms/:id/invite            owner: invite code + shareable UI URL (?rotate=true)',
      'POST /api/v1/rooms/:id/invite/toggle     owner: enable/disable invite codes',
      'GET  /api/v1/rooms/:id/requests          owner: pending join requests',
      'POST /api/v1/rooms/:id/requests/:uid/approve  owner: approve a request',
      'GET  /api/v1/rooms/:id/members           the member list (emails, roles, pending flags)',
      'POST /api/v1/rooms/:id/members           owner: add an existing user by {email}',
      'DELETE /api/v1/rooms/:id/members         owner: remove a member {user_id|email}',
      'POST /api/v1/rooms/:id/leave             leave',
      'POST /api/v1/rooms/:id/messages          post a message (persists + live fan-out)',
      'GET  /api/v1/rooms/:id/messages          history ?before_id=0&limit=50',
      'WS   /api/v1/rooms/:id/ws?token=jwt      live socket: messages/typing/presence',
    ],
    socket_protocol: {
      send: '{"type":"message","content":"hi"} | {"type":"typing"}',
      receive: '{"type":"message",id,room_id,user_id,content,created_at} | {"type":"typing",user_id} | {"type":"presence",online}',
    },
  })
})

/* -- Create a room (creator is owner + first member) -- */
app.post('/', async (c) => {
  const disabled = roomsDisabled(c)
  if (disabled) return disabled
  const caller = await resolveCaller(c)
  if (!caller) return c.json({ error: 'Unauthorized' }, 401)

  const body = await parseJson<{ name?: string }>(c)
  const name = String(body?.name ?? '').trim().slice(0, 80)
  if (!name) return c.json({ error: 'Room name required', code: 'invalid_body' }, 400)

  await ensureRoomsTables(c.env.DB)
  const id = crypto.randomUUID()
  // every room gets an invite code at birth (unguessable, shareable, revocable)
  const inviteCode = crypto.randomUUID().replace(/-/g, '').slice(0, 12)
  await createRoom(c.env.DB, id, name, caller.userId, inviteCode)
  await addRoomMember(c.env.DB, id, caller.userId)
  return c.json({
    status: 'created',
    room: { id, name, owner_id: caller.userId, ws_url: `/api/v1/rooms/${id}/ws`, invite_code: inviteCode },
  }, 201)
})

/* -- My rooms -- */
app.get('/mine', async (c) => {
  const disabled = roomsDisabled(c)
  if (disabled) return disabled
  const caller = await resolveCaller(c)
  if (!caller) return c.json({ error: 'Unauthorized' }, 401)
  await ensureRoomsTables(c.env.DB)
  const rooms = await listRoomsForUser(c.env.DB, caller.userId)
  return c.json({ rooms, count: rooms.length })
})

/* -- Room info: members + live online count from the DO -- */
app.get('/:id', async (c) => {
  const guard = await loadRoomForCaller(c)
  if (guard instanceof Response) return guard
  await ensureRoomsTables(c.env.DB)
  const members = await countRoomMembers(c.env.DB, guard.room.id)
  let online = 0
  const ns = roomNamespace(c)
  if (ns instanceof Response) return ns
  try {
    const stub = ns.get(ns.idFromName(guard.room.id))
    const res = await stub.fetch(`https://room/room/${guard.room.id}/online`)
    if (res.ok) online = ((await res.json()) as { online?: number }).online ?? 0
  } catch {
    // DO cold/unreachable: report 0 online, the REST data still works
  }
  return c.json({ room: guard.room, members, online })
})

/* -- Join / leave -- */
/* -- Join by ROOM ID = a REQUEST (v4.5): pending until the owner approves -- */
app.post('/:id/join', async (c) => {
  const disabled = roomsDisabled(c)
  if (disabled) return disabled
  const caller = await resolveCaller(c)
  if (!caller) return c.json({ error: 'Unauthorized' }, 401)
  await ensureRoomsTables(c.env.DB)
  const room = await getRoom(c.env.DB, c.req.param('id'))
  if (!room) return c.json({ error: 'Room not found', code: 'room_not_found' }, 404)
  if (room.closed) return c.json({ error: 'This room is closed — no new members', code: 'room_closed' }, 403)
  const result = await requestRoomMembership(c.env.DB, room.id, caller.userId)
  if (result === 'already' && (await isRoomMember(c.env.DB, room.id, caller.userId))) {
    return c.json({ status: 'already_member', room_id: room.id })
  }
  return c.json({
    status: 'requested',
    room_id: room.id,
    note: 'The room owner must approve your request before you can chat',
  }, 202)
})

/* -- Join by INVITE code: instant active member (respects closed + limits) -- */
app.post('/join-by-invite', async (c) => {
  const disabled = roomsDisabled(c)
  if (disabled) return disabled
  const caller = await resolveCaller(c)
  if (!caller) return c.json({ error: 'Unauthorized' }, 401)
  const body = await parseJson<{ code?: string }>(c)
  const code = String(body?.code ?? '').trim()
  if (!code) return c.json({ error: 'Invite code required', code: 'invalid_body' }, 400)
  await ensureRoomsTables(c.env.DB)
  const room = await getRoomByInviteCode(c.env.DB, code)
  if (!room) return c.json({ error: 'Invalid or expired invite code', code: 'invite_invalid' }, 404)
  if (room.closed) return c.json({ error: 'This room is closed', code: 'room_closed' }, 403)
  if (!room.invite_enabled) return c.json({ error: 'Invite codes are disabled for this room', code: 'invite_disabled' }, 403)
  if (room.owner_id === caller.userId || (await isRoomMember(c.env.DB, room.id, caller.userId))) {
    return c.json({ status: 'already_member', room_id: room.id })
  }
  const limit = await enforceMemberLimit(c, room)
  if (limit) return limit
  await addRoomMember(c.env.DB, room.id, caller.userId)
  return c.json({ status: 'joined', room_id: room.id }, 201)
})

/** Owner-only: get (or rotate) the invite code + the shareable UI URL. */
app.post('/:id/invite', async (c) => {
  const guard = await loadRoomForCaller(c)
  if (guard instanceof Response) return guard
  if (guard.room.owner_id !== guard.caller.userId) {
    return c.json({ error: 'Only the room owner manages invites', code: 'owner_only' }, 403)
  }
  await ensureRoomsTables(c.env.DB)
  const body = await parseJson<{ rotate?: boolean }>(c)
  let code = guard.room.invite_code
  if (body?.rotate || !code) {
    code = crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    await rotateInviteCode(c.env.DB, guard.room.id, code)
  }
  // The link reuses the SAME rooms.html UI route (no separate page). Which
  // base is used depends on the environment: ENVIRONMENT=development (or the
  // worker's own origin being local) points at the dev UI, else the var'd
  // production base. Both are plain wrangler vars — change them, redeploy.
  const isDev = c.env.ENVIRONMENT === 'development' || c.env.ENVIRONMENT === 'dev'
  const base = isDev
    ? (c.env.ROOMS_UI_BASE_DEV || 'http://localhost:8787')
    : (c.env.ROOMS_UI_BASE || 'https://ecomadebisi8-png.github.io/universal-api-server-v4')
  const uiPath = c.env.ROOMS_UI_PATH || '/test-ui/rooms.html'
  const inviteUrl = `${base.replace(/\/+$/, '')}${uiPath}?invite=${code}&room=${guard.room.id}`
  return c.json({
    invite_code: code,
    invite_url: inviteUrl,
    invite_enabled: !!guard.room.invite_enabled,
    room_name: guard.room.name,
  })
})

/** Owner-only: enable/disable invite codes for the room. */
app.post('/:id/invite/toggle', async (c) => {
  const guard = await loadRoomForCaller(c)
  if (guard instanceof Response) return guard
  if (guard.room.owner_id !== guard.caller.userId) {
    return c.json({ error: 'Only the room owner manages invites', code: 'owner_only' }, 403)
  }
  await ensureRoomsTables(c.env.DB)
  const body = await parseJson<{ enabled?: boolean }>(c)
  await setRoomInviteEnabled(c.env.DB, guard.room.id, body?.enabled !== false)
  return c.json({ status: 'updated', invite_enabled: body?.enabled !== false })
})

/* -- Join requests: pending queue + owner approval -- */
app.get('/:id/requests', async (c) => {
  const guard = await loadRoomForCaller(c)
  if (guard instanceof Response) return guard
  if (guard.room.owner_id !== guard.caller.userId) {
    return c.json({ error: 'Only the room owner reviews requests', code: 'owner_only' }, 403)
  }
  await ensureRoomsTables(c.env.DB)
  const pending = await listPendingRequests(c.env.DB, guard.room.id)
  return c.json({ requests: pending, count: pending.length })
})

app.post('/:id/requests/:userId/approve', async (c) => {
  const guard = await loadRoomForCaller(c)
  if (guard instanceof Response) return guard
  if (guard.room.owner_id !== guard.caller.userId) {
    return c.json({ error: 'Only the room owner approves requests', code: 'owner_only' }, 403)
  }
  await ensureRoomsTables(c.env.DB)
  const limit = await enforceMemberLimit(c, guard.room)
  if (limit) return limit
  const userId = c.req.param('userId')
  const ok = await setMembershipStatus(c.env.DB, guard.room.id, userId, 'active')
  if (!ok) return c.json({ error: 'No pending request from that user', code: 'request_not_found' }, 404)
  const members = await listRoomMembers(c.env.DB, guard.room.id)
  return c.json({ status: 'approved', user_id: userId, members, count: members.length })
})

app.post('/:id/leave', async (c) => {
  const guard = await loadRoomForCaller(c)
  if (guard instanceof Response) return guard
  await leaveRoom(c.env.DB, guard.room.id, guard.caller.userId)
  return c.json({ status: 'left', room_id: guard.room.id })
})

/* -- Members: list (any member) + invite/kick (room owner only) -- */
app.get('/:id/members', async (c) => {
  const guard = await loadRoomForCaller(c)
  if (guard instanceof Response) return guard
  await ensureRoomsTables(c.env.DB)
  const members = await listRoomMembers(c.env.DB, guard.room.id)
  return c.json({
    members,
    count: members.length,
    owner_id: guard.room.owner_id,
    you: guard.caller.userId,
  })
})

app.post('/:id/members', async (c) => {
  const guard = await loadRoomForCaller(c)
  if (guard instanceof Response) return guard
  // invites are owner-only: any member inviting strangers is a spam vector
  if (guard.room.owner_id !== guard.caller.userId) {
    return c.json({ error: 'Only the room owner can add members', code: 'owner_only' }, 403)
  }
  if (guard.room.closed) return c.json({ error: 'This room is closed', code: 'room_closed' }, 403)
  const body = await parseJson<{ email?: string }>(c)
  const email = String(body?.email ?? '').trim().toLowerCase()
  if (!email) return c.json({ error: 'Member email required', code: 'invalid_body' }, 400)

  await ensureRoomsTables(c.env.DB)
  const userId = await getUserIdByEmail(c.env.DB, email)
  if (!userId) {
    // a precise, coded 404 — the UI shows "no such account" for THIS
    return c.json({ error: 'No account with that email — they need to register first', code: 'user_not_found' }, 404)
  }
  const limit = await enforceMemberLimit(c, guard.room)
  if (limit) return limit
  await addRoomMember(c.env.DB, guard.room.id, userId)
  const members = await listRoomMembers(c.env.DB, guard.room.id)
  return c.json({ status: 'added', email, members, count: members.length }, 201)
})

app.delete('/:id/members', async (c) => {
  const guard = await loadRoomForCaller(c)
  if (guard instanceof Response) return guard
  if (guard.room.owner_id !== guard.caller.userId) {
    return c.json({ error: 'Only the room owner can remove members', code: 'owner_only' }, 403)
  }
  const body = await parseJson<{ email?: string; user_id?: string }>(c)
  let target = String(body?.user_id ?? '')
  if (!target && body?.email) {
    target = (await getUserIdByEmail(c.env.DB, String(body.email).trim().toLowerCase())) ?? ''
  }
  if (!target) return c.json({ error: 'Member email or user_id required', code: 'invalid_body' }, 400)
  if (target === guard.room.owner_id) {
    return c.json({ error: 'The room owner cannot be removed', code: 'owner_cannot_leave' }, 409)
  }
  await ensureRoomsTables(c.env.DB)
  await removeRoomMember(c.env.DB, guard.room.id, target)
  const members = await listRoomMembers(c.env.DB, guard.room.id)
  return c.json({ status: 'removed', user_id: target, members, count: members.length })
})

/* -- Post a message: the DO persists (one code path with the socket
      protocol) AND fans out to live sockets; if the DO is unreachable we
      persist directly so the write is never lost. No double insert. -- */
app.post('/:id/messages', async (c) => {
  const guard = await loadRoomForCaller(c)
  if (guard instanceof Response) return guard
  const body = await parseJson<{ content?: string }>(c)
  const content = String(body?.content ?? '').trim().slice(0, 4000)
  if (!content) return c.json({ error: 'Message content required', code: 'invalid_body' }, 400)
  if (guard.room.closed) return c.json({ error: 'This room is closed to new messages', code: 'room_closed' }, 403)

  await ensureRoomsTables(c.env.DB)
  const ns = roomNamespace(c)
  if (ns instanceof Response) return ns
  let row: RoomMessageRow
  try {
    const stub = ns.get(ns.idFromName(guard.room.id))
    const res = await stub.fetch(`https://room/room/${guard.room.id}/message`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-uas-user': JSON.stringify({ id: guard.caller.userId, email: guard.caller.email }),
      },
      body: JSON.stringify({ content }),
    })
    row = (await res.json()) as RoomMessageRow
    if (!row?.id) throw new Error('do returned no row')
  } catch {
    row = await insertRoomMessage(c.env.DB, guard.room.id, guard.caller.userId, content)
  }
  // v4.8: the message also lands on the event bus, so EVERY device of every
  // member gets it (the /events SSE stream + the offline /sync pull), not
  // only the members with a live socket open. Global scope (user_id null):
  // clients filter by room_id. Kill switch: ROOMS_EVENTS_ENABLED=false.
  if (c.env.ROOMS_EVENTS_ENABLED !== 'false') {
    await publishEvent(c.env.DB, null, 'room.message', {
      room_id: guard.room.id,
      message_id: row.id,
      user_id: guard.caller.userId,
      content: row.content,
      created_at: row.created_at,
    })
  }
  return c.json({ status: 'sent', message: row }, 201)
})

/* -- History: newest first, paginated down by message id -- */
app.get('/:id/messages', async (c) => {
  const guard = await loadRoomForCaller(c)
  if (guard instanceof Response) return guard
  await ensureRoomsTables(c.env.DB)
  const before = Math.max(0, Number(c.req.query('before_id') ?? '0') || 0)
  const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? '50') || 50))
  const rows: RoomMessageRow[] = before > 0
    ? await listRoomMessages(c.env.DB, guard.room.id, before, limit)
    : await latestRoomMessages(c.env.DB, guard.room.id, limit)
  const nextCursor = rows.length ? rows[rows.length - 1].id : before
  return c.json({ messages: rows, count: rows.length, next_cursor: nextCursor })
})

/* -- Live WebSocket: proxy to the room's Durable Object -- */
app.get('/:id/ws', async (c) => {
  const disabled = roomsDisabled(c)
  if (disabled) return disabled

  const caller = await resolveCaller(c)
  if (!caller) return c.json({ error: 'Unauthorized' }, 401)
  const room = await getRoom(c.env.DB, c.req.param('id'))
  if (!room) return c.json({ error: 'Room not found', code: 'room_not_found' }, 404)
  if (room.owner_id !== caller.userId && !(await isRoomMember(c.env.DB, room.id, caller.userId))) {
    return c.json({ error: 'Not a member of this room', code: 'room_not_member' }, 403)
  }

  const upgrade = c.req.header('Upgrade') ?? ''
  if (!upgrade.toLowerCase().includes('websocket')) {
    return c.json({ error: 'WebSocket upgrade required', code: 'websocket_required' }, 426)
  }

  // Forward the ORIGINAL request (upgrade headers included) to the DO, tagged
  // with the verified identity so the DO trusts this socket's user.
  const ns = roomNamespace(c)
  if (ns instanceof Response) return ns
  const stub = ns.get(ns.idFromName(room.id))
  const headers = new Headers(c.req.header())
  headers.set('x-uas-user', JSON.stringify({ id: caller.userId, email: caller.email }))
  const url = new URL(c.req.url)
  url.pathname = `/room/${room.id}/ws`
  const forwarded = new Request(url.toString(), { method: 'GET', headers })
  return stub.fetch(forwarded)
})

export default app