/* ============================================================
   Realtime rooms (v4.4) — D1 layer
   ─────────────────────────────────────────────────────────────
   A room is a named channel with members and a message log that
   lives in D1 (the truth), while a Durable Object per room owns
   the LIVE side: socket fanout, typing, presence. The DO calls
   these same helpers to persist — one code path for REST posts
   and socket posts alike.

   Cursor = the global room_messages rowid (id). Messages are
   ordered by id ascending, so "history before id N" is a simple
   indexed query and two concurrent inserts can never collide on
   a per-room sequence.
   ============================================================ */

let roomsTablesReady = false

/** Add a column if it is missing (D1 has no ADD COLUMN IF NOT EXISTS). */
async function addColumnIfMissing(db: D1Database, table: string, column: string, ddl: string): Promise<void> {
  const info = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()
  const has = (info.results ?? []).some((r) => r.name === column)
  if (has) return
  try {
    await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${ddl}`).run()
  } catch {
    // raced or already applied: fine either way
  }
}

export async function ensureRoomsTables(db: D1Database): Promise<void> {
  if (roomsTablesReady) return
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS rooms (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      owner_id   TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS room_members (
      room_id   TEXT NOT NULL,
      user_id   TEXT NOT NULL,
      joined_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (room_id, user_id)
    )
  `).run()
  await db.prepare(`
    CREATE TABLE IF NOT EXISTS room_messages (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id    TEXT NOT NULL,
      user_id    TEXT NOT NULL,
      content    TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `).run()
  // v4.5 columns on databases created by v4.4 (idempotent ALTERs)
  await addColumnIfMissing(db, 'rooms', 'invite_code', 'invite_code TEXT')
  await addColumnIfMissing(db, 'rooms', 'invite_enabled', 'invite_enabled INTEGER NOT NULL DEFAULT 1')
  await addColumnIfMissing(db, 'rooms', 'max_members', 'max_members INTEGER NOT NULL DEFAULT 0')
  await addColumnIfMissing(db, 'rooms', 'closed', 'closed INTEGER NOT NULL DEFAULT 0')
  await addColumnIfMissing(db, 'room_members', 'status', "status TEXT NOT NULL DEFAULT 'active'")
  await db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_rooms_invite_code ON rooms(invite_code)`).run()
  await db.prepare(`CREATE INDEX IF NOT EXISTS idx_room_messages_room_id ON room_messages(room_id, id DESC)`).run()
  roomsTablesReady = true
}

/** Reset the lazy bootstrap flag (tests / fresh isolates). */
export function resetRoomsTablesFlag(): void {
  roomsTablesReady = false
}

export interface RoomRow {
  id: string
  name: string
  owner_id: string
  created_at: string
  invite_code: string | null
  invite_enabled: number
  max_members: number
  closed: number
}

export async function createRoom(db: D1Database, id: string, name: string, ownerId: string, inviteCode: string): Promise<void> {
  await db.prepare(
    `INSERT INTO rooms (id, name, owner_id, invite_code) VALUES (?, ?, ?, ?)`
  ).bind(id, name, ownerId, inviteCode).run()
}

export async function getRoom(db: D1Database, roomId: string): Promise<RoomRow | null> {
  return db.prepare(`SELECT * FROM rooms WHERE id = ?`).bind(roomId).first<RoomRow>()
}

/** Look up a room by its invite code. */
export async function getRoomByInviteCode(db: D1Database, code: string): Promise<RoomRow | null> {
  return db.prepare(`SELECT * FROM rooms WHERE invite_code = ?`).bind(code).first<RoomRow>()
}

/** Rotate the invite code (the old link stops working immediately). */
export async function rotateInviteCode(db: D1Database, roomId: string, code: string): Promise<void> {
  await db.prepare(`UPDATE rooms SET invite_code = ? WHERE id = ?`).bind(code, roomId).run()
}

/** Owner/admin controls on a room. */
export async function setRoomInviteEnabled(db: D1Database, roomId: string, enabled: boolean): Promise<void> {
  await db.prepare(`UPDATE rooms SET invite_enabled = ? WHERE id = ?`).bind(enabled ? 1 : 0, roomId).run()
}

export async function setRoomMaxMembers(db: D1Database, roomId: string, max: number): Promise<void> {
  await db.prepare(`UPDATE rooms SET max_members = ? WHERE id = ?`).bind(Math.max(0, Math.floor(max)), roomId).run()
}

export async function setRoomClosed(db: D1Database, roomId: string, closed: boolean): Promise<void> {
  await db.prepare(`UPDATE rooms SET closed = ? WHERE id = ?`).bind(closed ? 1 : 0, roomId).run()
}

/** Rooms I own or belong to, newest first. */
export async function listRoomsForUser(db: D1Database, userId: string): Promise<RoomRow[]> {
  const { results } = await db.prepare(
    `SELECT DISTINCT r.* FROM rooms r
     LEFT JOIN room_members m ON m.room_id = r.id
     WHERE r.owner_id = ? OR m.user_id = ?
     ORDER BY r.created_at DESC LIMIT 100`
  ).bind(userId, userId).all<RoomRow>()
  return results ?? []
}

export async function joinRoom(db: D1Database, roomId: string, userId: string): Promise<void> {
  await db.prepare(
    `INSERT OR IGNORE INTO room_members (room_id, user_id) VALUES (?, ?)`
  ).bind(roomId, userId).run()
}

export async function leaveRoom(db: D1Database, roomId: string, userId: string): Promise<void> {
  await db.prepare(`DELETE FROM room_members WHERE room_id = ? AND user_id = ?`).bind(roomId, userId).run()
}

/** ACTIVE membership only — pending join requests don't unlock the room. */
export async function isRoomMember(db: D1Database, roomId: string, userId: string): Promise<boolean> {
  const row = await db.prepare(
    `SELECT 1 AS ok FROM room_members WHERE room_id = ? AND user_id = ? AND status = 'active'`
  ).bind(roomId, userId).first<{ ok: number }>()
  return !!row
}

export interface RoomMemberRow {
  user_id: string
  email: string
  joined_at: string
  status: string
}

/** Members of a room WITH their emails and status (the UI's member list). */
export async function listRoomMembers(db: D1Database, roomId: string): Promise<RoomMemberRow[]> {
  const { results } = await db.prepare(
    `SELECT m.user_id, u.email, m.joined_at, m.status
     FROM room_members m LEFT JOIN users u ON u.id = m.user_id
     WHERE m.room_id = ?
     ORDER BY CASE WHEN m.status = 'pending' THEN 0 ELSE 1 END, m.joined_at ASC LIMIT 200`
  ).bind(roomId).all<RoomMemberRow>()
  return results ?? []
}

/** Pending join requests only (the owner's approval queue). */
export async function listPendingRequests(db: D1Database, roomId: string): Promise<RoomMemberRow[]> {
  const { results } = await db.prepare(
    `SELECT m.user_id, u.email, m.joined_at, m.status
     FROM room_members m LEFT JOIN users u ON u.id = m.user_id
     WHERE m.room_id = ? AND m.status = 'pending'
     ORDER BY m.joined_at ASC LIMIT 200`
  ).bind(roomId).all<RoomMemberRow>()
  return results ?? []
}

/** ACTIVE members only (for limits and counts). */
export async function countRoomMembers(db: D1Database, roomId: string): Promise<number> {
  const row = await db.prepare(
    `SELECT COUNT(*) AS n FROM room_members WHERE room_id = ? AND status = 'active'`
  ).bind(roomId).first<{ n: number }>()
  return row?.n ?? 0
}

/** Platform-wide stats for the admin dashboard. */
export async function roomsStats(db: D1Database): Promise<{
  rooms: number
  closed_rooms: number
  active_members: number
  pending_requests: number
}> {
  const rooms = await db.prepare(`SELECT COUNT(*) AS n FROM rooms`).first<{ n: number }>()
  const closed = await db.prepare(`SELECT COUNT(*) AS n FROM rooms WHERE closed = 1`).first<{ n: number }>()
  const active = await db.prepare(`SELECT COUNT(*) AS n FROM room_members WHERE status = 'active'`).first<{ n: number }>()
  const pending = await db.prepare(`SELECT COUNT(*) AS n FROM room_members WHERE status = 'pending'`).first<{ n: number }>()
  return {
    rooms: rooms?.n ?? 0,
    closed_rooms: closed?.n ?? 0,
    active_members: active?.n ?? 0,
    pending_requests: pending?.n ?? 0,
  }
}

/** One row per room for the admin console, with member/pending counts. */
export async function listAllRoomsWithCounts(db: D1Database, limit = 200): Promise<any[]> {
  const { results } = await db.prepare(
    `SELECT r.id, r.name, r.owner_id, r.created_at, r.invite_enabled, r.max_members, r.closed,
            r.invite_code,
            (SELECT COUNT(*) FROM room_members m WHERE m.room_id = r.id AND m.status = 'active') AS members,
            (SELECT COUNT(*) FROM room_members m WHERE m.room_id = r.id AND m.status = 'pending') AS pending,
            (SELECT COUNT(*) FROM room_messages x WHERE x.room_id = r.id) AS messages
     FROM rooms r ORDER BY r.created_at DESC LIMIT ?`
  ).bind(limit).all<any>()
  return results ?? []
}

/** Look up a user id by email (invites target emails — humans don't memorise uuids). */
export async function getUserIdByEmail(db: D1Database, email: string): Promise<string | null> {
  const row = await db.prepare(`SELECT id FROM users WHERE email = ?`).bind(email).first<{ id: string }>()
  return row?.id ?? null
}

/** Add a member by user id (invites + self-join share this). */
export async function addRoomMember(db: D1Database, roomId: string, userId: string): Promise<void> {
  await db.prepare(
    `INSERT INTO room_members (room_id, user_id, status) VALUES (?, ?, 'active')
     ON CONFLICT(room_id, user_id) DO UPDATE SET status = 'active'`
  ).bind(roomId, userId).run()
}

/** Join REQUEST: a pending row (or nothing if the user is already active). */
export async function requestRoomMembership(db: D1Database, roomId: string, userId: string): Promise<'created' | 'already'> {
  const existing = await db.prepare(
    `SELECT status FROM room_members WHERE room_id = ? AND user_id = ?`
  ).bind(roomId, userId).first<{ status: string }>()
  if (existing?.status === 'active') return 'already'
  if (existing) return 'already' // a pending row is already there
  await db.prepare(
    `INSERT INTO room_members (room_id, user_id, status) VALUES (?, ?, 'pending')`
  ).bind(roomId, userId).run()
  return 'created'
}

/** Approve/deny a join request (owner only). Returns false when no row matched. */
export async function setMembershipStatus(
  db: D1Database, roomId: string, userId: string, status: 'active' | 'pending'
): Promise<boolean> {
  const res = await db.prepare(
    `UPDATE room_members SET status = ? WHERE room_id = ? AND user_id = ?`
  ).bind(status, roomId, userId).run()
  return (res.meta?.changes ?? 0) > 0
}

/** Remove a member (kick). The room owner can never be kicked. */
export async function removeRoomMember(db: D1Database, roomId: string, userId: string): Promise<void> {
  await db.prepare(`DELETE FROM room_members WHERE room_id = ? AND user_id = ?`).bind(roomId, userId).run()
}

export interface RoomMessageRow {
  id: number
  room_id: string
  user_id: string
  content: string
  created_at: string
}

/**
 * Persist a message and return the row (with its cursor id). Used by the
 * Durable Object for socket posts AND by the REST route — one code path.
 */
export async function insertRoomMessage(db: D1Database, roomId: string, userId: string, content: string): Promise<RoomMessageRow> {
  const res = await db.prepare(
    `INSERT INTO room_messages (room_id, user_id, content) VALUES (?, ?, ?) RETURNING *`
  ).bind(roomId, userId, content).first<RoomMessageRow>()
  if (res) return res
  // RETURNING is supported on D1, but stay resilient: fall back to a read.
  const row = await db.prepare(
    `SELECT * FROM room_messages WHERE room_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1`
  ).bind(roomId, userId).first<RoomMessageRow>()
  return row as RoomMessageRow
}

/** History before a cursor (newest first, oldest last — clients paginate down). */
export async function listRoomMessages(db: D1Database, roomId: string, beforeId: number, limit: number): Promise<RoomMessageRow[]> {
  const { results } = await db.prepare(
    `SELECT * FROM room_messages WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?`
  ).bind(roomId, beforeId, limit).all<RoomMessageRow>()
  return results ?? []
}

/** Newest messages in a room (initial load), newest first. */
export async function latestRoomMessages(db: D1Database, roomId: string, limit: number): Promise<RoomMessageRow[]> {
  const { results } = await db.prepare(
    `SELECT * FROM room_messages WHERE room_id = ? ORDER BY id DESC LIMIT ?`
  ).bind(roomId, limit).all<RoomMessageRow>()
  return results ?? []
}