<div align="center">

# Universal API Server

### The whole server, explained — every endpoint, every feature, how to use it

**v4.8.5 · Hono + TypeScript + Cloudflare Workers + D1 + Workers AI + Durable Objects**

Live: **[universal-api-server-v4.ecomadebisi8-94e.workers.dev](https://universal-api-server-v4.ecomadebisi8-94e.workers.dev)**
Test UI: **[Test console](https://ecomadebisi8-png.github.io/universal-api-server-v4/test-ui/index.html)** (pages: index, status, auth, api-keys, sandbox, database, ai, apps, webhooks, events, admin, profile, rooms). The Turnstile challenge has its own page (`test-ui/turnstile.html`) that is deliberately not in the nav: register/login/forgot redirect there, solve, and come back automatically to finish the action.
Maintained for Temiloluwa — this file is the single source of truth for the server.
Updated with every release. Newest details always in [CHANGELOG.md](./CHANGELOG.md).

</div>

---

## 1. What this is

One backend for everything. Not a microservice, not a demo — a **complete
product API** that any app, bot, website or device can register on, get an API
key, and immediately get:

- **Accounts** — register/login, JWT sessions, refresh tokens, OTP, API keys
- **A database** — D1 (SQLite) key-value + structured items, scoped per app
- **AI** — chat + embeddings through Cloudflare Workers AI, an OpenAI-compatible
  endpoint (`POST /v1/chat/completions`), persistent conversations and user
  memory (shipped in v3.6)
- **Real-time** — a live event bus (SSE feed + cursor sync) that every module
  publishes to (v3.3)
- **Multi-app namespacing** — logged-in users create "apps"; API keys and data
  live inside an app; an app key can't see outside its app (v3.5)
- **Webhooks** — your server calls back when things happen, HMAC-signed,
  retried, dead-lettered — plus a **built-in test inbox** so you can watch real
  verified deliveries arrive without deploying any receiver (v3.7 → v3.8.1, current)
- **File storage** — profile avatars in Backblaze B2 with signed read URLs
- **Admin** — stats, user list, role management, request logs

Everything runs on **Cloudflare's free tier** — no server to run, no card
required for what's deployed today (§15).

---

## 2. 60-second quick start

```bash
# 1. Register and capture the access token
curl -s https://universal-api-server-v4.ecomadebisi8-94e.workers.dev/api/v1/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"me@example.com","password":"StrongPass123!"}'
# → { "access_token": "eyJ…", "user": {…} }

# 2. POST your first item (JWT accepted, API key also works)
TOKEN=eyJ… # paste the one you got
curl -s https://universal-api-server-v4.ecomadebisi8-94e.workers.dev/api/v1/db/items \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"first-note"}'

# 3. Create an app + an app-scoped key (server-to-server traffic uses these)
curl -s https://universal-api-server-v4.ecomadebisi8-94e.workers.dev/api/v1/apps \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"my-backend","slug":"my-backend"}'
# → { "app": { "id": "app_…" } }
curl -s https://universal-api-server-v4.ecomadebisi8-94e.workers.dev/api/v1/apps/app_…/keys \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"server-key"}'
# → { "key": "…" } — save it: shown once (prefix shown after)

# 4. Chat with the built-in AI (uses the key or JWT)
curl -s https://universal-api-server-v4.ecomadebisi8-94e.workers.dev/api/v1/ai/chat \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"Explain D1 to me like I am 12"}],"model":"@cf/meta/llama-3.1-8b-instruct"}'
```

That's the whole loop: **account → data → app keys → AI**. Everything below is
the same idea, extended.

---

## 3. How requests are authenticated

Three credentials, one identity model. Your account (email) is the root; apps
and keys hang off it.

| Credential | Header | Use it for | Notes |
|---|---|---|---|
| **JWT** | `Authorization: Bearer eyJ…` | browser/mobile apps, your own frontend | lives ~1h, refresh via `POST /api/v1/auth/refresh` |
| **API key** | `X-API-Key: uas_…` or `Authorization: Bearer uas_…` | servers, scripts, SDKs, webhooks receivers | scoped to an app in v3.5; each key has its own D1 quotas |
| **Neither** | — | public info only | health, AI model catalog, webhook event catalog |

Default key: at signup every account gets a **default API key** minted
server-side, returned at every login (`POST /api/v1/auth/login` →
`default_key`), rotatable at `POST /api/v1/auth/api-keys/default/rotate`. It's
owner-class and **not** app-scoped — see §14.

---

## 4. Full endpoint map

Base URL below is shortened to what follows
`https://universal-api-server-v4.ecomadebisi8-94e.workers.dev`.

### Health

| Method | Endpoint | Auth | What it does |
|---|---|---|---|
| GET | `/` | — | service heartbeat: version, uptime, env, D1 status |
| GET | `/openapi.json` | — | the full OpenAPI 3.1 spec — every operation has an `operationId` (SDKs generate from this) |
| GET | `/docs` | — | Swagger UI — every endpoint, tryable in a browser |

The root payload also states the local date/time (Africa/Lagos), handy for
debugging timezone bugs.

### Auth — `/api/v1/auth`

| Method | Endpoint | Auth | Body / notes |
|---|---|---|---|
| POST | `/register` | — | `{email, password}` → `{access_token, refresh_token, user, default_key}`; hourly per-IP limit (v4.3); breached passwords rejected `400 password_breached` (v4.3.2) |
| POST | `/login` | — | `{email, password}` → same shape; `default_key` returned here too. After `MAX_LOGIN_ATTEMPTS` failures the email locks for `LOGIN_LOCKOUT_DURATION_SECONDS` (default 5 / 900s); the error message carries the exact remaining time, e.g. `14m 59s`, and never restarts (`429 account_locked`, v4.3 — configurable since v4.3.1, see §15) |
| POST | `/refresh` | — | `{refresh_token}` → new token pair. Rotating: replaying a consumed token signs out every session (`401 refresh_reuse_detected`, v4.3) |
| POST | `/logout` | JWT | forgets this device's session |
| POST | `/logout-all` | JWT | revokes every refresh token AND every access token (pv bump) |
| POST | `/change-password` | JWT | `{current_password, new_password}` — kills every session (v4.1) |
| POST | `/forgot` | — | start a password reset — always the same answer, no user enumeration (v4.1) |
| POST | `/reset` | — | `{email, code, new_password}` — finish the reset; kills every session (v4.1) |
| GET | `/sessions` | JWT | your live devices with labels; `?refresh_token=` flags the current one (v4.1) |
| DELETE | `/sessions/:id` | JWT | sign out one device (v4.1) |
| DELETE | `/account` | JWT | self-serve deletion — `{password}`; cascade erases keys, sessions, conversations, webhooks (v4.1) |
| POST | `/send-otp` | — | email a 6-digit code (10 min TTL; login codes are echoed while `DEV_OTP_ECHO=true`); one new code per 60s per email (`429 otp_resend_cooldown`, v4.3) |
| POST | `/verify-otp` | — | `{email, code}` → logs in with a fresh token pair |
| GET | `/me` | JWT | the authenticated user |
| GET | `/api/v1/auth/api-keys` | JWT | list your keys (masked) |
| POST | `/api/v1/auth/api-keys` | JWT | `{name, app_id?}` → key shown **once** |
| DELETE | `/api/v1/auth/api-keys/:id` | JWT | revoke |
| GET | `/api/v1/auth/api-keys/default` | JWT | metadata for your default key |
| POST | `/api/v1/auth/api-keys/default/rotate` | JWT | new default key (returned once) |

Passwords are hashed with PBKDF2 (Workers WebCrypto — no bcrypt native bindings
on the edge).

### Apps — `/api/v1/apps`

| Method | Endpoint | Body / notes |
|---|---|---|
| POST | `/` | `{name, slug}` → create an app (unique slug per account) |
| GET | `/` | list your apps |
| GET | `/:id` | detail |
| POST | `/:id/keys` | mint an **app-scoped** key: `{name}` |
| DELETE | `/:id` | delete app; its keys stop being scoped and survive as owner-class |

App keys are how mobile games, browsers, IoT gadgets and other **clients**
authenticate. Server-side automations that touch everything use the default key.

### Database — `/api/v1/db`

| Method | Endpoint | Body / notes |
|---|---|---|
| POST | `/items` | `{name, …}` — any JSON shape is stored (see `data` column) |
| GET | `/items` | list (cursor pagination land in v3.9) |
| GET | `/items/:id` | fetch one |
| DELETE | `/items/:id` | soft delete |

With an app key you only ever see that app's rows — enforced server-side, not
just by the SQL `WHERE` (§14).

### AI — `/api/v1/ai`

| Method | Endpoint | Body / notes |
|---|---|---|
| POST | `/chat` | `{messages: [{role: system|user|assistant, content}], model?, max_tokens?, temperature?, stream?, finetune?, conversation_id?}` → token stream by default; `stream:false` returns one JSON body `{status, model, finetune, response, usage, conversation_id}` |
| POST | `/embed` | `{texts: string[]}` (1–100) → 768-dim vectors (useful for search) |
| GET | `/models` | model catalog with public monthly quotas |
| GET | `/quota` | your daily usage vs. the free-tier limit |
| POST | `/conversations` | `{title}` → a persistent chat thread |
| GET | `/conversations` | your threads |
| GET | `/conversations/:id/messages` | full history of a thread |

Conversation + memory endpoints (v3.6) summarised:

| Method | Endpoint | Body / notes |
|---|---|---|
| GET | `/conversations/:id` | thread + messages |
| PATCH | `/conversations/:id` | rename / archive |
| DELETE | `/conversations/:id` | delete thread |
| POST | `/memory` | `{content}` — a fact the AI should remember about you |
| GET | `/memory` | your stored facts |
| DELETE | `/memory/:id` | forget one fact |

**OpenAI-compatible endpoint** — so existing SDKs work unchanged:

```bash
POST /v1/chat/completions     # { "model": "llama-3.1-8b-instruct", "messages": [...], "stream": true }
                            # v4.4: stream:true returns real OpenAI SSE chunks
                            # (chat.completion.chunk + delta ... data: [DONE]),
                            # so the official OpenAI SDK works pointed here.
GET  /v1/models
```

### Which AI models you can pick (v4.3 console)

The chat endpoint accepts **any model id in the Workers AI catalog** — the
console's model dropdown ships with a curated set, then appends anything the
live catalog advertises, so new models appear without a code change:

| Model id | Best for | Context |
|---|---|---|
| `@cf/meta/llama-3.1-8b-instruct-fp8` | fast + cheap default-class chat | 128K |
| `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | strong all-rounder | 24K |
| `@cf/meta/llama-4-scout-17b-16e-instruct` | tool use, big context | 131K |
| `@cf/deepseek-ai/deepseek-v4-flash-0731` | huge context, agentic | 1M |
| `@cf/deepseek-ai/deepseek-r1-distill-qwen-32b` | reasoning / hard problems | 128K |
| `@cf/qwen/qwen3.8-27b` | multilingual + vision input | 262K |
| `@cf/qwen/qwen2.5-coder-32b-instruct` | code | 33K |
| `@cf/openai/gpt-oss-120b` | OpenAI open weights | 128K |
| `@cf/zai-org/glm-5.3-flash` | cheap 1M-context chat | 1M |
| `@cf/ibm-granite/granite-4.0-h-micro` | tiny, reliable (also the memory extractor) | 131K |

Embeddings: `@cf/baai/bge-base-en-v1.5` (default, 768-dim) and
`@cf/qwen/qwen3-embedding-0.6b` are both available via `POST /api/v1/ai/embed`.
`GET /api/v1/ai/models` returns the live catalog with public quotas — it is the
source the dropdown merges with. Responses stream over SSE, so the console's
typewriter effect is the server, not a fake.

### Events — the real-time bus — `/api/v1`

| Method | Endpoint | What it does |
|---|---|---|
| GET | `/:app/events` | **SSE stream** of live events for one app |
| GET | `/events/history` | last N events (JWT or key) |
| GET | `/sync/changes?since=<cursor>` | cursor sync — "what changed since I was last here" |

Every action — signup, item create, key mint, AI message, app rename — is
published as an event (v3.3). Webhooks (v3.7) consume this same bus; so can
your app. For a web client:

```js
const es = new EventSource('https://…/api/v1/my-app/events')
es.onmessage = (e) => console.log(JSON.parse(e.data))
```

### Realtime rooms — `/api/v1/rooms` (v4.4 — messaging layer)

Named rooms with live WebSockets: **D1 is the source of truth, one Durable
Object per room owns the live side** (socket fanout, typing, presence). An
idle room costs nothing — hibernation keeps the sockets without an awake
isolate.

| Method | Endpoint | Auth | Body / notes |
|---|---|---|---|
| POST | `/api/v1/rooms` | JWT or API key | `{name}` → `{id, name, ws_url}`; the creator is owner + first member |
| GET | `/api/v1/rooms/mine` | JWT or API key | the rooms I own or belong to |
| GET | `/api/v1/rooms/:id` | member | info: room row + member count + live `online` count from the DO |
| POST | `/api/v1/rooms/:id/join` | JWT or API key | **request** to join by room id — pending until the owner approves (`202 requested`) |
| POST | `/api/v1/rooms/join-by-invite` | JWT or API key | join instantly with an invite code `{code}` (respects caps + closed rooms) |
| POST | `/api/v1/rooms/:id/leave` | member | leave; access is revoked immediately (`403 room_not_member` after) |
| POST | `/api/v1/rooms/:id/messages` | member | `{content}` (4 KB max) → persisted row + live fan-out to every socket |
| GET | `/api/v1/rooms/:id/messages` | member | history newest-first, cursor pagination `?before_id=N&limit=50` |
| WS | `/api/v1/rooms/:id/ws` | `?token=<jwt>` | the live socket — browsers can't set headers on an upgrade |

**Invite codes & links (owner):** every room carries an unguessable
`invite_code`. `POST /:id/invite` returns it plus a shareable URL that reuses
this same rooms.html UI route (`.../rooms.html?invite=<code>&room=<id>` —
opening it while signed in shows a one-click "Join this room" banner).
`{"rotate":true}` mints a new code and kills the old link;
`POST /:id/invite/toggle {"enabled": false}` disables invite codes entirely.
The link base is wrangler-configurable for when the console moves:
`ROOMS_UI_BASE` (production UI), `ROOMS_UI_BASE_DEV` (what `wrangler dev`
serves, picked when `ENVIRONMENT=development`) and `ROOMS_UI_PATH`.

**Join requests:** joining by room id files a pending request; the owner sees
the queue at `GET /:id/requests` and approves with
`POST /:id/requests/:userId/approve`. Pending users are inert everywhere
(`403 room_not_member`, even on chat).

**Caps & closed rooms:** rooms have `max_members` (0 = unlimited — a next
joiner past the cap gets `409 room_full`) and a closed flag (no joins,
requests, invites or new messages, `403 room_closed`; history stays readable).

**Admin control (`/api/v1/admin/rooms`, full admins; stats readable by every
level):** stats (rooms, active members, pending requests, closed) + a row per
room with counts, invite flag, cap and close state; close/reopen, set limit,
toggle invites, force-approve a request, or kick a member out of any room —
each action lands in the audit trail.

Socket protocol (documented at `GET /api/v1/rooms`): send
`{"type":"message","content":"hi"}` or `{"type":"typing"}`; receive
`{"type":"message",id,room_id,user_id,content,created_at}`,
`{"type":"typing","user_id"}` or `{"type":"presence","online"}`.

Membership is checked in the Worker **before** the DO is touched, and the
verified identity rides to the DO in `x-uas-user` (a Worker→DO call — a
client can't forge it). REST posts and socket posts share one insert path,
so a message can never be written twice. Kill switch: `ROOMS_ENABLED=false`.

```js
// Node: join a room and listen live (messages persist to D1 either way)
const ws = new WebSocket(`wss://<host>/api/v1/rooms/${roomId}/ws?token=${jwt}`)
ws.onopen = () => ws.send(JSON.stringify({ type: 'message', content: 'hello room' }))
ws.onmessage = (e) => console.log(JSON.parse(e.data))
```

### Webhooks — `/api/v1/webhooks` (v3.7 — current)

Register a URL; the server POSTs every matching event, signed.

| Method | Endpoint | Body / notes |
|---|---|---|
| POST | `/` | `{url, events[], description?}` → subscription + `whsec_…` secret **(shown once)** |
| GET | `/` | list yours; secrets masked |
| GET | `/events` | the subscribable catalog — public info |
| GET | `/:id` | detail + recent deliveries |
| GET | `/:id/deliveries` | outbox: status, attempts, http code, error, next retry |
| PATCH | `/:id` | update url/events/active (pause + resume) |
| DELETE | `/:id` | delete; pending cancelled, delivered history kept |
| POST | `/:id/test` | synchronous signed test POST → returns the HTTP result |
| POST/GET/DELETE | `/inbox` | the built-in receiver: point a webhook here, watch verified landings (§7) |

Events you can subscribe to:
`user.registered`, `user.login`, `api_key.created`, `api_key.deleted`,
`app.created`, `app.deleted`, `item.created`, `item.deleted`,
`ai.conversation.created`, `ai.message.created`, `ai.memory.added`,
`webhook.created`.

**How receiving works** — your endpoint gets:

```
POST https://your-app.example.com/uas-hook
Content-Type: application/json
X-UAS-Signature: t=1732990000,v1=b6a…           ← HMAC — see §7
X-UAS-Event: item.created
X-UAS-Delivery: dlv_…
{ "id": "evt_…", "type": "item.created", "created_at": "…", "data": {…} }
```

Respond `2xx` to mark delivered. `4xx` (except 408/429) is terminal. Anything
else is retried with exponential backoff (2m → 4m → … capped at 1h, **8
attempts**) and lands in `dead` status where you can see it — nothing is
silently dropped. Cron fires every minute, so expect delivery within ~1–2
minutes of the event. A webhook URL must be **https** (plain http would leak
the payload in transit).

### Profile & files — `/api/v1/profile`

| Method | Endpoint | Body / notes |
|---|---|---|
| GET | `/` | your profile |
| PATCH | `/` | update fields |
| GET/POST | `/avatar/upload`, `/avatar/display-url` | B2-backed avatar flow |
| GET | `/avatar` | fetch your avatar image |

Avatars live in a private B2 bucket; reads are served through short-lived
signed URLs minted by the worker (no public bucket).

### Admin — `/api/v1/admin` (three levels, resolved per request)

| Method | Endpoint | Auth | What it does |
|---|---|---|---|
| GET | `/me` | any level | the calling admin + their level |
| GET | `/stats` | any level | server-wide counters |
| GET | `/users` | any level | user list (with status) |
| GET | `/logs` | owner, admin | request logs — they carry IPs, so readonly is refused |
| POST | `/users/:id/role` | owner, admin | promote/demote; kills that user's sessions |
| POST | `/users/:id/suspend` | owner, admin | block login + kill sessions |
| POST | `/users/:id/ban` | owner, admin | block login + kill sessions (sterner) |
| POST | `/users/:id/reactivate` | owner, admin | back to active |
| POST | `/users/:id/force-logout` | owner, admin | sign out every device, account untouched |
| DELETE | `/users/:id` | owner, admin | delete a user + cascade (owners refused) |
| GET | `/admins` | any level | owner-minted grants (+ the owner emails) |
| POST | `/admins` | **owner only** | `{email, role: admin\|readonly}` — mint a grant |
| DELETE | `/admins/:id` | **owner only** | revoke a grant |
| GET | `/audit` | owner, admin | the admin audit trail |
| GET | `/export` | owner, admin | users/items/logs/audit as JSON or CSV |

The three levels: **owner** = the emails in `ADMIN_EMAILS` (full powers, and
the ONLY ones who can mint or revoke admins); **admin** = full admin powers
granted by the owner; **readonly** = partial access granted by the owner, can
read users, stats and the grants list but every mutating or sensitive route
answers `403 admin_readonly`. Grants live in the `admins` table, so promoting
someone needs no env change and no redeploy — and revoking takes effect on
their next request.

Guard rails everywhere: owners can't be managed or deleted
(`409 target_is_owner`), no admin deletes their own account
(`400 cannot_delete_self`), every consequential action lands in the audit
trail, and `MAINTENANCE_MODE=true` closes the public API (admins, health and
the auth entry points stay open) while you do the dangerous stuff.

---

## 3.5. API docs (browse and try every endpoint)

- **`GET /openapi.json`** — the full OpenAPI 3.1 spec (56 paths, security declared
  per endpoint). This is the machine-readable contract; SDK generators and
  Postman both consume it.
- **`GET /docs`** — Swagger UI in your browser: every endpoint clickable, with
  the right auth declared, so you can fire real calls against the live worker
  without writing any code.

Both are public, like the AI model catalog.

## 5. How to use it — three ways

### A. With curl (above)

Fine for one-off checks and shell scripts. Always store keys in env vars,
never in URLs or command history:

```bash
export UAS_TOKEN=eyJ…      # or UAS_KEY=uas_…
```

### B. From JavaScript / Node

The UI does exactly this (`test-ui/assets/app.js`):

```js
const BASE = 'https://universal-api-server-v4.ecomadebisi8-94e.workers.dev'
export async function api(method, path, { token, body } = {}) {
  const r = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!r.ok) throw new Error(`${path} → ${r.status}`)
  return r.json()
}

const me = await api('GET', '/api/v1/auth/me', { token })
const item = await api('POST', '/api/v1/db/items', { token, body: { name: 'note-1' } })

// Streaming AI — same EventSource pattern as the bus:
const es = new EventSource(`${BASE}/api/v1/my-app/events`)
```

Minimal Node signature-verification for webhooks (copy into your receiver):

```js
import crypto from 'node:crypto'
export function verify(rawBody, sigHeader, secret, skewSec = 300) {
  const [t, v] = sigHeader.split(',').map((p) => p.trim())
  const ts = Number(t.slice(2)), v1 = v.slice(3)
  if (Math.abs(Date.now() / 1000 - ts) > skewSec) return false      // replay guard
  const digest = crypto.createHmac('sha256', secret)
    .update(ts + '.' + rawBody).digest('hex')
  return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(v1))
}
```

Read the raw body — re-stringifying parsed JSON breaks the HMAC (key order
and whitespace matter).

### C. From Python / other SDKs

v3.9 shipped both pilots. **Install the SDKs** (they live in your home
folder, outside the server repo):

```python
pip install -e ~/uas-python        # JS: npm i uas-kestrel-12e461
from uas import UAS, verify_webhook_signature

uas = UAS()
uas.login(email="me@example.com", password="StrongPass123!")   # token adopted
item = uas.create_item(name="note-1")
reply = uas.ai_chat(messages=[{"role": "user", "content": "hi"}], stream=False)
```

Same surface as the JS SDK, zero runtime dependencies, 10/10 live smoke
in each. The stdlib `requests` recipe still works if you'd rather not
install anything:

```python
import requests
BASE = "https://universal-api-server-v4.ecomadebisi8-94e.workers.dev"
tok = requests.post(f"{BASE}/api/v1/auth/register",
    json={"email": "me@example.com", "password": "StrongPass123!"}).json()
H = {"Authorization": f"Bearer {tok['access_token']}"}
requests.post(f"{BASE}/api/v1/db/items", headers=H, json={"name": "note"})
# OpenAI SDK also works directly:
from openai import OpenAI
client = OpenAI(base_url=f"{BASE}/v1", api_key=tok["default_key"])
chat = client.chat.completions.create(
    model="llama-3.1-8b-instruct",
    messages=[{"role": "user", "content": "hi"}])
```

---

## 6. Using the test UI (no code required)

Live at
`https://ecomadebisi8-png.github.io/universal-api-server-v4/test-ui/` —
one page per module, all talking to the live worker:

| Page | What you do there |
|---|---|
| `index.html` | the console home / feature map |
| `status.html` | live heartbeat, version, uptime, D1 state |
| `auth.html` | register, login, OTP, change password, password reset, your live sessions (per-device sign-out), account deletion; the login card shows a **live lockout countdown** when the account is locked, ticking down to zero |
| `api-keys.html` | list keys, create app-scoped keys, the default-key card (reveal/copy/rotate/use-as-active), **paste & activate any key** (validated against the server before it goes live) |
| `apps.html` | create apps, mint app keys, tag and remove apps |
| `sandbox.html` | every endpoint as a clickable form — fastest way to try an endpoint |
| `database.html` | create/read/delete items; see which app scope returned them |
| `admin.html` | stats, users (suspend/ban/reactivate/force-logout/delete), roles, logs, the admin grants card (owner-only minting), audit trail, data export |
| `ai.html` | AI playground — model dropdown (live catalog + curated), streaming chat, conversations that resume across devices/reloads, memory manager, OpenAI-compat copy, compact key-swap box in the session card |
| `events.html` | live SSE stream + cursor sync playground |
| `rooms.html` | realtime rooms console — create/join/leave, REST post, live socket chat with typing + presence (v4.4) |
| `webhooks.html` | register webhooks (secret reveal), event catalog, per-webhook outbox with status/attempts/error, signed test, pause/resume/delete, copy-paste Node verifier, **built-in test inbox** (one-click "Create webhook → inbox" → verified landings with signatures) |

**Traffic light for tokens:** every page has a token bar. If a call returns
`401`, log in on `auth.html` first; the bar shows whether you're using the JWT
or an API key as the active credential — and the pill next to it
(`via user` / `via key`) declares which one goes on the wire, switchable in one
click. Every page also **auto-refreshes its own data** (quota, lists, stats,
audit — skipped while the tab is hidden), so there's no reload button to hunt
for. The `ai.html` chat **remembers which conversation you had open** and
re-opens it with its full history on the next visit, on any device.

---

## 7. Webhook signatures in detail (v3.7)

Each envelope carries three headers — `X-UAS-Signature`,
`X-UAS-Event`, `X-UAS-Delivery`. The signature is:

```
t = unix seconds when the server signed
v1 = hex(HMAC-SHA256(secret, "<t>.<raw body string>"))
```

Verify with the snippet in §5B. Reject `t` older than 5 minutes (anti-replay).
Rotating = delete + re-register (secrets are hashed at rest and only shown at
creation, exactly like API keys).

### Test it in 60 seconds — the built-in inbox
Don't want to stand up a receiver just to try webhooks? Point a subscription at
**`POST /api/v1/webhooks/inbox`** — the worker receives its own webhook,
verifies the real HMAC against the stored secret, and shows you the verdict.
A Cloudflare quirk (a worker fetching its own `*.workers.dev` hostname gets a
404) is handled by delivering inbox URLs **in-process**: identical signing and
verification, no network hop. External URLs are untouched.

```bash
# 1. point a webhook at the inbox
curl -X POST $B/api/v1/webhooks -H "Authorization: Bearer $TOK" \
  -H 'Content-Type: application/json' \
  -d "{\"url\":\"$B/api/v1/webhooks/inbox\",\"events\":[\"item.created\"]}"

# 2. fire a real event — POST an item (or use /api/v1/db/items with your key)

# 3. watch the verified landings
curl $B/api/v1/webhooks/inbox -H "Authorization: Bearer $TOK"
# → deliveries with "verified": 1 and the actual signature header
```

In the console (`webhooks.html`) it's one button: **Create webhook → inbox**,
then trigger any event — verified badges and payloads appear live.

Delivery states you may observe in the outbox: `pending` (queued / waiting for
retry backoff), `delivered`, `retrying` (attempt N failed, next retry
scheduled), `dead` (8 attempts exhausted — fix your receiver, then re-send with
the test button).

---

## 8. Architecture in one picture

```
                         ┌────────────────────────────┐
   browser / SDK ───────▶│  Worker (Hono app)          │
   curl / python  ──────▶│  src/index.ts               │
                         │                            │
   middlewares:          │  JWT / API-key auth (RBAC) │
   CORS · logs · rate ──▶│  per-route rate limits     │
                         │                            │
   modules (routers):    │  auth · api-keys · apps ·  │
                         │  db · ai · ai-convos ·     │
                         │  events · webhooks ·       │
                         │  profile · admin ·         │
                         │  openai-compat (/v1)       │
                         └───┬──────────┬─────────┬───┘
                             │          │         │
                    D1 (users,   Workers AI    B2 bucket
                    apps, keys, (chat, embed)  (avatars,
                    items, events,             private +
                    webhooks,                 signed URLs)
                    deliveries)
                             │
                    Cron (every minute)  ──▶ webhook outbox scan + deliver
                    Cron (daily 04:00)    ──▶ retention prune
```

The event bus (`src/lib/events.ts` + `events` table) is the spine: routes
publish; webhooks, SSE, `/sync/changes` all consume it.

**Mount order is load-bearing** (this cost us debugging time in v3.4): the
catch-all `events` router mounts at `/api/v1` **after** the specific modules,
and auth guards are scoped per sub-path, otherwise public routes get swallowed.
A comment is kept in `src/index.ts`.

---

## 9. Data model (D1 tables)

- `users` — identity, PBKDF2 hash, role, `status` (active/suspended/banned, v4.2), `token_version` (the instant session-kill counter, v4.1)
- `refresh_tokens` — rotating session tokens (per device, with a device label)
- `admins` — owner-minted admin grants: email, role (`admin` full / `readonly` partial), granted_by (v4.1)
- `admin_audit` — who did what to whom, when (v4.2)
- `otp_codes` — hashed 6-digit codes per email, `purpose` `login` or `reset` (v4.1)
- `api_keys` — owner-class or `app_id`-scoped, AES-GCM encrypted at rest, per-key usage counters
- `apps` — user-created application namespaces
- `items` — your data rows (any JSON), tagged by app when written with an app key
- `events` — append-only event log with a monotonic `seq` (the sync cursor)
- `webhooks` — subscriptions (url, events JSON, secret hash, active)
- `rooms` / `room_members` / `room_messages` — realtime rooms (v4.4): rooms, their members, and the message log (cursor = `room_messages.id`)
- `webhook_deliveries` — the outbox (event snapshot, status, attempts, http code, error, next_retry_at)
- `ai_conversations` / `ai_messages` / `ai_memory` — chat threads and remembered facts (v3.6)
- `login_attempts` — per-email failure counter + lock deadline (v4.3)
- `used_refresh_tokens` — consumed refresh tokens, so a replay is detectable (v4.3)
- `route_limits` — per-route hourly buckets for register/forgot (v4.3)

Password hashing = PBKDF2-SHA256, 100k+ iterations. API keys and webhook
secrets = AES-GCM with a worker secret. Nothing sensitive ships in plaintext.

## 10. Limits and quotas (free tier)

| Thing | Limit |
|---|---|
| Worker requests | 100k/day (Cloudflare free) |
| D1 reads / writes | 5M+100k per day |
| AI (default model) | public daily cap at `/api/v1/ai/models`, enforced per key with `429 + Retry-After` |
| Webhook delivery | 8 attempts, backoff capped at 1h, batch 10 per cron tick |
| Body size | 1 MB (Worker platform limit) |
| Webhook URLs | https only, one exception: the built-in inbox (`/api/v1/webhooks/inbox`), which delivers in-process — see §7 |

## 11. Errors you will actually hit

- `401` — credential missing, wrong, or expired → re-login; `403` — role/app
  scope violation (e.g. app key touching another app)
- `404` — wrong path, or a resource that exists but belongs to someone else
  (we don't leak existence)
- `429` — AI quota or rate limit; wait `Retry-After` seconds
- Read-after-write lag: D1 replicas lag ~1s — if a just-created key 401s,
  wait 2 seconds, don't mint three more
- Webhook not firing? check the **events** page (is the event on the bus?) then
  the webhook's **outbox** (queued? dead? what http code?)

## 12. Security model (read before exposing data)

- CORS is open by nature of the public test UI; your apps should still send
  credentials only over HTTPS and prefer API keys over JWTs for servers
- Keys and secrets: hashed at rest, shown once, rotate by creating a new one
- Webhook payloads are signed (HMAC) and replay-windowed
- Admin access is three levels (owner / admin / readonly) — the owner mints
  grants via `POST /api/v1/admin/admins`, and a password change, logout-all,
  password reset or admin role change invalidates every access token
  instantly through the token version (`pv`) check
- **Breached-password check** (v4.3.2) — new passwords on register,
  change-password and reset are checked against Have I Been Pwned with the
  k-anonymity range query: only the first 5 chars of the password's SHA-1 ever
  leave the worker. Breached → `400 password_breached` with the occurrence
  count; the HIBP API being unreachable fails OPEN (a vendor outage never
  blocks signups). `HIBP_CHECK_ENABLED = "false"` disables it
- **Login lockout** (v4.3, configurable since v4.3.1) — after
  `MAX_LOGIN_ATTEMPTS` (default 5) failed passwords an email locks for
  `LOGIN_LOCKOUT_DURATION_SECONDS` (default 900), checked before the password
  comparison so a lock can't be probed away. The error message shows the exact
  remaining time (`14m 59s`) via `retry_after_seconds`, the timer never
  restarts on retries, and after it expires the counter resets to a fresh set
  of attempts. `ENABLE_LOGIN_RATE_LIMIT=false` turns the whole feature off
- **Refresh-token reuse detection** (v4.3) — presenting a consumed refresh
  token burns the whole family (all refresh tokens deleted + `pv` bump), so a
  stolen refresh token can't be replayed even once
- **OTP resend cooldown** (v4.3) — one new code per 60s per email, so the OTP
  endpoint can't mail-bomb
- **Per-route hourly limits** (v4.3) — register (default 20/h) and forgot
  (default 10/h) per IP, D1-first so they hold across isolates; override with
  `REGISTER_LIMIT_HOURLY` / `FORGOT_LIMIT_HOURLY`. The limiter fails open — a
  D1 blip never blocks logins
- File reads (avatars) are gated through signed URLs — the B2 bucket is
  private, the URL is the only door

## 13. Roadmap

- **v3.8** — ✅ OpenAPI 3.1 + Swagger UI — shipped, see §3.5
- **v3.9** — ✅ SDK pilots shipped: JS (`~/uas-kestrel-12e461`) + Python
  (`~/uas-python`), spec repaired to match the server (operationIds on all
  61 operations), SDK smoke tests in the suite, `examples/`
- **v4.0** — ✅ the fork: fresh D1 (`universal-api-db-v4`), new worker, zero
  data migration
- **v4.1** — ✅ identity: password reset, per-device sessions, token version
  (`pv`) instant kill, owner-minted runtime admins (full + readonly), Zod
  validation, self-serve account deletion — 94/94 live
- **v4.2** — ✅ admin ops: user management (suspend/ban/reactivate/
  force-logout/delete), audit trail, data export, maintenance mode — 123/123 live
- **v4.3** — ✅ auth hardening: login lockout, OTP resend
  cooldown (60s), refresh-token reuse detection (family burn), per-route hourly
  limits on register/forgot, structured error codes — 134/134 live. Console:
  paste & activate any API key (validated live), compact key-swap box on the
  AI page
- **v4.3.1** — ✅ configurable lockout: `ENABLE_LOGIN_RATE_LIMIT` /
  `MAX_LOGIN_ATTEMPTS` / `LOGIN_LOCKOUT_DURATION_SECONDS` vars, exact
  minutes+seconds countdown that never restarts, auto-unlock resets the
  counter to a fresh set of attempts, live countdown badge on auth.html —
  138/138 live
- **v4.3.2** — ✅ HIBP breached-password check on register/change-password/
  reset (k-anonymity query, fails open, `HIBP_CHECK_ENABLED=false` to
  disable) — 149/149 live
- **v4.4** — ✅ realtime rooms on Durable Objects (live socket fanout with
  hibernation, typing, presence, REST + WS, one insert path for both
  protocols) + real OpenAI streaming on `/v1/chat/completions` — 170/170 live
- **v4.5** — ✅ rooms run a community: invite codes + links that reuse the
  same UI route (base configurable via `ROOMS_UI_BASE` /
  `ROOMS_UI_BASE_DEV` / `ROOMS_UI_PATH`), join-by-room-id as an owner-approved
  request, member caps (`409 room_full`), closed rooms, admin rooms dashboard
  (stats/kick/limit/close/force-approve), the WS dials the right host
  (`Store.base`, not `location.host`) — 194/194 live
- **v4.6** — ✅ the professional-API pack: `X-RateLimit-Limit/Remaining/Reset`
  headers (+`Retry-After` on 429), cursor pagination on `/db/items`
  (`?cursor=&limit=`), and `Idempotency-Key` replay protection on the
  write-heavy POSTs (24h TTL, `422 idempotency_key_reuse`) — 207/207 live
- **v4.7 (next)** — Turnstile on auth endpoints; after that: real OTP email
  delivery via Brevo (flip `DEV_OTP_ECHO` to false then), `uas-default` LoRA
  training (Hugging Face AutoTrain → `wrangler ai finetune`)
- **v4.0+** — multi-tenant workspaces, OAuth2-as-provider, Durable Object
  realtime rooms, queues for all background work

## 14. Gotchas we already fixed (so you don't re-fix them)

1. Catch-all routers eat public paths → mount specific routers **before** the
   events catch-all; keep auth guards scoped per sub-path (comment in
   `src/index.ts`).
2. D1 read-after-write lag → poll freshly created keys before using them.
3. `app.use('/')` on a sub-app meant to protect everything — protect specific
   prefixes instead.
4. Events SSE needs `text/event-stream` and to stay off buffered write helpers —
   returned directly from the Hono handler.
5. Webhook rows created and delivered in the **same cron tick** can be invisible
   to that tick's delivery pass (D1 lag) — the next tick delivers; the test
   suite polls for `attempts >= 1` for this reason.

## 15. Deploying / running it yourself

Local dev:

```bash
npm install
npx wrangler dev            # local worker + D1 binding
npx tsc --noEmit            # typecheck (part of every release)
```

Publish (the free tier is what's live):

```bash
npx wrangler deploy
# D1 migrations: npx wrangler d1 migrations apply universal-api-db-v3 --remote
```

Required environment (wrangler.toml `[vars]` / secrets):
`JWT_SECRET`, `AES_KEY` (api-key encryption), `B2_KEY_ID` + `B2_APP_KEY` +
bucket name (avatars), `WEBHOOKS_ENABLED` (kill switch), `ADMIN_EMAILS`
(the owner list), `DEV_OTP_ECHO` (`true` echoes OTP codes in responses so the
login/reset flows are usable before email delivery lands in v4.4),
`MAINTENANCE_MODE` (`true` closes the public API while admins keep working),
`ENABLE_LOGIN_RATE_LIMIT` (`false` disables login lockout entirely),
`MAX_LOGIN_ATTEMPTS` (default 5), `LOGIN_LOCKOUT_DURATION_SECONDS` (default
900 — the lockout length; the error message shows the exact time left, e.g.
`14m 59s`), `HIBP_CHECK_ENABLED` (`false` disables the breached-password
check; default on), `ROOMS_UI_BASE` / `ROOMS_UI_BASE_DEV` / `ROOMS_UI_PATH`
(the invite-link bases + UI path), the v4.6 pack switches
`RATE_LIMIT_HEADERS` / `CURSOR_PAGINATION` / `IDEMPOTENCY_KEYS` (each
`"false"` turns its feature off — the limiting still happens, only the
headers stop), and v4.7: `TURNSTILE_ENABLED` (bot shield — SHIPS OFF,
needs `wrangler secret put TURNSTILE_SECRET_KEY` + this var `"true"`),
`EMAIL_DELIVERY_ENABLED` + `BREVO_SENDER_EMAIL` (Brevo mail — SHIPS OFF,
needs the `BREVO_API_KEY` secret + sender; when on, codes are emailed
and never echoed), and `ROOMS_EVENTS_ENABLED` (mirror room messages
onto the event bus, default on, `"false"` disables). All are plain
`[vars]` in wrangler.toml — change and redeploy, no code edit.

## 16. Repo map

```
src/index.ts        app assembly, middleware, cron wiring, mount order
src/version.ts      VERSION + uptime helpers
src/routes/         one file per module (auth, ai, apps, db, events, webhooks…)
src/lib/            jwt, password, db helpers, ai, ai-quota, events, webhooks, webhook-inbox, b2, key-store, rooms, hibp…
src/durable-objects/ ChatRoom — one Durable Object per room (live sockets, typing, presence)
src/middleware/     auth (JWT/API-key/RBAC), logging, rate-limit
tests/              live test suites (test-v4.mjs — 207/207; older suites kept as history) + results files
examples/           node-usage.mjs + python-usage.py — real usage, end to end
test-ui/            the browser console (this project's face)
CHANGELOG.md        newest-first release notes — the detail behind this README
UPGRADE.md          version roadmap + snapshot repo table
AI-MODELS.md        Workers AI models + Hugging Face LoRA training path
```

**Maintaining this file:** every release, update §4's endpoint table for any
new/changed routes, the version banner, CHANGELOG link and roadmap §13. The
test UI table (§6) gains a row when a new console page ships.