/* ============================================================
   ChatRoom — the live side of a room (v4.4 Durable Object)
   ─────────────────────────────────────────────────────────────
   One DO instance per room id (keyed by the room id string). The
   D1 tables stay the source of truth for members and messages;
   this object owns everything LIVE:

   - WebSocket fanout with the Hibernation API (sockets survive
     isolate restarts, and an idle room costs nothing)
   - message persistence: every socket message goes through the
     same insertRoomMessage() helper the REST route uses, so both
     paths produce identical rows
   - typing indicators (ephemeral — broadcast only, never stored)
   - presence: online count is derived from the live socket list

   The Worker authenticates and checks membership BEFORE talking
   to the DO, and forwards the verified identity in x-uas-user
   (a Worker→DO call, not a client header).
   ============================================================ */

import type { Bindings } from '../types'
import { insertRoomMessage, type RoomMessageRow } from '../lib/rooms'

interface RoomUser {
  id: string
  email: string
}

interface Attachment {
  user: RoomUser
  roomId: string
}

export class ChatRoom {
  constructor(
    private state: DurableObjectState,
    private env: Bindings
  ) {}

  private userFrom(request: Request): RoomUser | null {
    const raw = request.headers.get('x-uas-user')
    if (!raw) return null
    try {
      const u = JSON.parse(raw) as RoomUser
      return u?.id ? u : null
    } catch {
      return null
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    // Pathname is /room/{roomId}/{action} — take only the id segment (the
    // action suffix ("/message", "/ws") must never leak into the room id).
    const rest = url.pathname.startsWith('/room/') ? url.pathname.slice(6) : ''
    const roomId = rest.split('/')[0] ?? ''
    const user = this.userFrom(request)

    /* -- WebSocket upgrade -- */
    if (request.headers.get('Upgrade') === 'websocket') {
      if (!user || !roomId) return new Response('unauthorized', { status: 401 })
      const pair = new WebSocketPair()
      const client = pair[0]
      const server = pair[1]
      this.state.acceptWebSocket(server)
      server.serializeAttachment({ user, roomId } satisfies Attachment)
      this.broadcast({ type: 'presence', online: this.onlineCount() })
      return new Response(null, { status: 101, webSocket: client })
    }

    if (!roomId) return new Response('room id required', { status: 400 })

    /* -- REST messages (from the Worker route): persist + fan out -- */
    if (request.method === 'POST' && url.pathname.endsWith('/message')) {
      const sender = user
      if (!sender) return new Response('unauthorized', { status: 401 })
      let content = ''
      try {
        const body = (await request.json()) as { content?: string }
        content = String(body?.content ?? '')
      } catch {
        return new Response('invalid body', { status: 400 })
      }
      const row = await insertRoomMessage(this.env.DB, roomId, sender.id, content)
      this.broadcast({ type: 'message', ...row })
      return Response.json(row)
    }

    if (request.method === 'GET' && url.pathname.endsWith('/online')) {
      return Response.json({ online: this.onlineCount() })
    }

    return new Response('not found', { status: 404 })
  }

  /* -- Hibernation handlers -- */

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    const attachment = (ws.deserializeAttachment() as Attachment | null) ?? null
    if (!attachment) return
    let parsed: { type?: string; content?: string } = {}
    try {
      parsed = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message))
    } catch {
      return
    }
    if (parsed.type === 'typing') {
      this.broadcast({ type: 'typing', user_id: attachment.user.id })
      return
    }
    if (parsed.type === 'message' && parsed.content) {
      // Persist then fan out — same helper as the REST path.
      void insertRoomMessage(this.env.DB, attachment.roomId, attachment.user.id, parsed.content)
        .then((row: RoomMessageRow) => {
          this.broadcast({ type: 'message', ...row })
        })
        .catch((e) => console.error('[ChatRoom] persist failed:', e))
    }
  }

  webSocketClose(ws: WebSocket, _code: number, _reason: string, _ctx: any): void {
    try {
      ws.deserializeAttachment()
    } catch {
      // attachment already gone: nothing to announce
    }
    this.broadcast({ type: 'presence', online: this.onlineCount() }, ws)
  }

  webSocketError(ws: WebSocket, _error: unknown, _ctx: any): void {
    try {
      ws.close(1011, 'error')
    } catch {
      // already closed
    }
  }

  /* -- helpers -- */

  private onlineCount(): number {
    try {
      return this.state.getWebSockets().length
    } catch {
      return 0
    }
  }

  /** Send to every live socket except (optionally) one (the closer). */
  private broadcast(payload: Record<string, unknown>, except?: WebSocket): void {
    const text = JSON.stringify(payload)
    for (const ws of this.state.getWebSockets()) {
      if (ws === except) continue
      try {
        ws.send(text)
      } catch {
        // socket closing between listing and send: harmless
      }
    }
  }
}