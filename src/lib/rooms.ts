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
}

export async function createRoom(db: D1Database, id: string, name: string, ownerId: string): Promise<void> {
  await db.prepare(`INSERT INTO rooms (id, name, owner_id) VALUES (?, ?, ?)`).bind(id, name, ownerId).run()
}

export async function getRoom(db: D1Database, roomId: string): Promise<RoomRow | null> {
  return db.prepare(`SELECT * FROM rooms WHERE id = ?`).bind(roomId).first<RoomRow>()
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

export async function isRoomMember(db: D1Database, roomId: string, userId: string): Promise<boolean> {
  const row = await db.prepare(`SELECT 1 AS ok FROM room_members WHERE room_id = ? AND user_id = ?`).bind(roomId, userId).first<{ ok: number }>()
  return !!row
}

export async function countRoomMembers(db: D1Database, roomId: string): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM room_members WHERE room_id = ?`).bind(roomId).first<{ n: number }>()
  return row?.n ?? 0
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