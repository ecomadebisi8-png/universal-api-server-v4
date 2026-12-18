# Changelog — Universal API Server

All notable changes live here, newest first. Each released version is also pushed
to its own GitHub repository named by version (`universal-api-server-v3`, `…-v3.1`, …).

---

## [4.9.2] — 2026-12-18 · RAG retrieval moves to Vectorize (shadow-proven) · 31/31

**The retrieval engine now has two implementations behind one flag.**
`RAG_VECTORIZE` (wrangler var, read per request): `off` = the v4.9.0 D1
cosine scan (the default when unset), `shadow` = run BOTH, answer from D1
and report the comparison, `on` = Vectorize only. Only `searchChunks()`
and the write path changed — chunking, grounding and the ask flow are
untouched. The index `uas-docs` (1024 dims, cosine) holds the SAME
bge-m3 vectors as D1's base64 rows; upserts ride along with every index
and delete cascades clean up both stores.
- Ship state: **`RAG_VECTORIZE = "shadow"`** in production — the suite
  proves the engines agree (overlap 1.0 on the probe document) while D1
  keeps answering. Flipping to `on` is a one-var change when ready.
- Focused suite `tests/test-rag.mjs`: **31 passed / 0 failed**, including
  the new shadow asserts (engine reported, Vectorize query ran, engines
  agree, answer unchanged).

**Bring-up lessons (both cost real debugging time):**
- **Vectorize metadata filters need metadata INDEXES.**
  `wrangler vectorize create-metadata-index uas-docs --property-name=user_id --type=string`
  (and the same for `doc_id`). Without them the filter silently returns
  NOTHING — no error, just zero matches — which looks exactly like a
  broken insert. Diagnosed with an unfiltered probe: the index had the
  vectors, only the filter was blind.
- **The index is eventually consistent.** A freshly indexed document's
  vectors can take up to a minute to answer a query. The suite's shadow
  assert polls (8 × 15s) instead of flaking on the lag, and shadow mode
  answering from D1 is what makes that lag harmless in production.

---

## [4.9.1] — 2026-12-18 · the admins can never fall off the user list again · 30/30 focused

**The fix (Method B).** `GET /api/v1/admin/users` now merges the owner accounts
(`ADMIN_EMAILS` — the source of truth) and every owner-minted grant (the
`admins` table — the supplementary list) into EVERY windowed response. The
window query is newest-first with a 500-row cap, and the users table had grown
to 712 rows (mostly test junk registered after the fork), so both owners sat
past the edge of every window: they vanished from the console, and the
owner-delete guard then answered `404` on an undefined id instead of the `409
target_is_owner` it promises. Those were two of the three pre-existing
full-suite failures; the live repro showed `owner1 in list: false` before the
fix and `true` after, with the granted-admin DELETE now returning
`409 target_is_owner`.
- Every row in the response carries a computed `admin_level`
  (`owner` | `admin` | `readonly` | `null`) so the console can badge who is who
- The grants-table lookup is fail-safe: a blip there degrades to the plain
  windowed list, never a 500
- **Also removed: the two leftover v4.8.7 debug probes** in `src/index.ts`.
  `POST /_wireprobe` was UNAUTHENTICATED and replayed caller prompts through
  the worker's own `EXTERNAL_AI_API_KEY` (a free-riding endpoint on the Groq
  key); `POST /_adminprobe` was UNAUTHENTICATED and disclosed admin levels.
  `/_speakprobe` was already gone (verified before this release).
- **Version honesty:** `VERSION` and `package.json` never caught up with the
  tags — health reported `4.8.7` while 4.9.0 was live. This release deploys as
  **4.9.1** and reports 4.9.1.
- Focused suite `tests/test-new.mjs`: **30 passed / 0 failed** (2 new asserts:
  the owner present at `?limit=1` with `admin_level: owner`; a granted full
  admin deleting the owner → `409 target_is_owner`). One run flaked on the
  Groq spoken tail (a no-digits stats sentence) and passed clean on re-run —
  model nondeterminism, no pipeline file touched.
- `tests/run-new.sh` + `tests/run-rag.sh` hardened: the deploy retries (the
  known wrangler flake silently produced a suite run against the WRONG,
  shield-ON build — 16 false failures), readiness probes use a per-run email
  (the fixed `runnew@example.com` had gone stale and could never answer 201
  again), and the runner now ABORTS instead of testing the wrong build.
- **Console (test-ui):** the Documents card loads on boot (key-only sessions too),
  shows which document is selected, previews a document's chunks
  (`GET /ai/docs/:id`), renders grounded answers with numbered citation rows
  (title · chunk · score · snippet) plus an honest `grounded` badge, explains a
  413 or a no-text-layer PDF instead of a raw failure, and bridges to the agent's
  cross-library `search_docs`. `admin.html` user rows carry the computed **admin
  level** from the 4.9.1 merge, and the chat model dropdown no longer offers the
  embedding-only bge-m3.

## [4.9.0] — 2026-12-18 · RAG over the caller's own documents · 27/27

Upload (pdf/txt/md/csv/code) or paste a document at `POST /api/v1/ai/docs` →
extract (unpdf for pdf, TextDecoder otherwise) → `normalizeText` (blank lines
are load-bearing — chunkText splits on them) → `chunkText` (~1500 chars, 200
overlap, paragraph-aware) → embed every chunk with bge-m3 → store in
`ai_docs` / `ai_doc_chunks` / `ai_doc_vectors` (base64 Float32).
`POST /:id/ask` embeds the question with `EMBED_QUERY_PREFIX`, searches with
**hybrid ranking** (dense cosine + a 0.18 lexical bonus — cosine alone ranked
the kit-rule passage above the one that literally says "plays its home matches
at Stamford Bridge", because bge associates home↔away), refuses honestly below
0.25, and answers ONLY from the passages it quotes. A too-short document
removes its own row instead of leaving a failed stub. New agent tool
`search_docs`, a Documents card on ai.html, and `tests/test-rag.mjs` +
`run-rag.sh` (27/27). Kill switches: `AI_DOCS_ENABLED`,
`AI_TOOL_DOCS_ENABLED`, `DEFAULT_EMBED_MODEL`.

## [4.8.7] — 2026-12-18 · auth that works with a key alone + a guardrail that never hides the key

- **`jwtAuth` binds EITHER credential** — JWT first, API key as fallback.
  `bindKeyIdentity()` synthesizes `c.set('user', {sub, email, role,
  via_key:true})` from the key's user row, so every identity route
  (`/auth/me`, `/profile/me`, keys, apps, webhooks) works with a key alone and
  no longer answers "Missing or invalid Authorization header".
  `assertTokenFresh` skips the pv check for `via_key` identities — the key
  itself is the freshness proof. The console sends both headers and refreshes
  an expired JWT once and retries (a cached `app.js` after a Pages sync was
  the #1 "still broken" cause — always hard-refresh).
- **The truth guardrail now runs LAST**, after the composer: it only ADDS what
  the final answer is missing (the created-key line + "Save it now", the real
  status of failed steps) and never pre-empts the composed answer. Previously
  a truncated generation from the model loop skipped the guardrail entirely
  and the created key was lost.
- **The admin agent group** (12 `admin_*` tools): stats, list/find users,
  audit tail, suspend/reactivate/ban/unban, force-logout, revoke-key,
  grant/revoke admin, set maintenance, delete user. Invisible to non-admins —
  `enabledTools()` builds the catalog per caller and `executeAdminTool`
  re-checks owner-only/readonly. Writes the real `admins` schema.
- The conversational tail (`AI_AGENT_SPEAK`): the agent TALKS from real tool
  results and suggests a next step; failures always state the real status.
  The router wires its tool results onto the wire so the tail has data.

## [4.8.6] — 2026-12-17 · account biodata

Optional name/age/bio/location/occupation/phone/website/birthday/pronouns
captured at signup, saved via `PATCH /api/v1/profile/me` (merge semantics),
and read by the AI (`who_am_i` + a profile system prompt so plain chats answer
"what is my name"). Kill switches: `ACCOUNT_BIODATA_ENABLED`,
`AI_PROFILE_CONTEXT_ENABLED`. Settings card on auth.html.

---

## [4.2.0] — 2026-12-06

"Admin ops" — user management with teeth, an audit trail, data export and a
maintenance switch. Fifth v4 feature release after the v4.1 identity work.

### User management (full admins + owner; readonly gets 403 admin_readonly)
- `POST /api/v1/admin/users/:id/suspend` — login blocked, sessions killed
- `POST /api/v1/admin/users/:id/ban` — same, sterner label
- `POST /api/v1/admin/users/:id/reactivate` — back to active
- `POST /api/v1/admin/users/:id/force-logout` — sign out every device without
  touching the account state
- `DELETE /api/v1/admin/users/:id` — admin deletes a user, cascading exactly
  like the self-serve path (keys un-scope first, then keys, apps, sessions,
  conversations, memories, webhooks, events, grants, then the user row)
- Guards: owners can't be managed or deleted (`409 target_is_owner`), no one
  deletes themselves (`400 cannot_delete_self`), every state change kills the
  target's sessions instantly (refresh tokens + token version bump)
- `users.status` column (`active` | `suspended` | `banned`); login refuses a
  non-active account with `403 account_suspended` / `403 account_banned`
- The user list carries the status so the console can show it

### Audit trail (`admin_audit` table + `GET /api/v1/admin/audit`)
- Every consequential admin action is recorded: grants, revocations, role
  changes, suspend/ban/reactivate/force-logout, user deletion and exports —
  with actor, target and a JSON detail blob. Full admins only (entries carry
  emails). Newest first, capped at 500.

### Data export (`GET /api/v1/admin/export`)
- `type=users|items|logs|audit`, `format=json|csv` (proper RFC-4180 escaping,
  `Content-Disposition` filename). Full admins only; exports are themselves
  audited.

### Maintenance mode (`MAINTENANCE_MODE=true`)
- Closes the public API with `503 maintenance_mode`; `/health`, `/docs`,
  `/openapi.json`, `/api/v1/auth/login|refresh` and `/api/v1/admin` stay open,
  and a valid admin access token (owner/admin/readonly) passes through.
  Zero cost when off (the middleware short-circuits on the var). Verified live
  both ways with a temporary `--var` deploy.

### Suite
- `tests/test-v4.mjs` now 123/123 live (was 94): the whole user-management
  matrix including guard denials, the audit trail, both export formats, and a
  request throttle that keeps the live suite under the 100/min limiter (past
  request 40 every call paces itself).

---

## [4.8.5] — 2026-12-16 · the agent runs several tools, heals itself, and never hides an error · 254/255 live

**Multi-tool turns.** One message can drive several tools — the router maps
EVERY clear intent ("list my api keys and tell me my ai quota" → both calls),
and the model protocol now explicitly allows several JSON calls per reply
(one per line or a JSON array). Live proof: the answer carries BOTH the real
key list and the real quota numbers, in order.

**Self-healing chains.** When a tool declares a follow-up it runs immediately
in the same answer — a wrong key id no longer dead-ends: the failure is
reported AND your real keys are listed right there so you can retry without
asking twice. Live proof: `revoke the key with id deadbeef99` →
`⚙ revoke_api_key → failed` + the real key list + "⚠ revoke_api_key failed:
revoke miss — No key with that id for this user."

**New tools.**
- `verify_api_key` — "is key 4a99e0d5 real?" → its details (name, class,
  permissions, last used, revoked), never touching anything. A miss
  self-heals into the key list too.
- `who_am_i` — "who am i?" → the caller's own email/identity, the key in
  use, and their admin level. ("what can you see about me")

**A wrong key id now works.** `revoke key <id>` accepts the 8-char id the
answers display (resolved by unique prefix), so the id you SEE is the id you
can use. Live proof: `revoke key e7925e9a` → revoked, and the key list is
really empty afterwards.

**The admin group is now gated per caller.** `enabledTools()` and
`GET /ai/tools` build the catalog FOR THE CALLER: the `admin` group exists
only for admins (owner/admin/readonly via the same ADMIN_EMAILS + admins
table the routes trust). A normal user's catalog doesn't contain them —
they can't see or call what they can't see. The agent handler gains the
caller's email for level checks. Kill switches: `AI_TOOL_ADMIN_ENABLED`,
`AI_TOOL_IDENTITY_ENABLED`.

**Tests:** 254/255 (6 new asserts: two-tool turn, both real values,
self-heal chain, loud failure, who_am_i, verify without touching).
The single miss is still the known client-side WebSocket 1006 flake.

## [4.8.3] — 2026-12-15 · the smart model has a safety net + a model list you can actually pick · 248/249 live

**Automatic fallback.** If the smart provider is down, rate-limited or
rejects a request, the server quietly falls back to the local LoRA instead
of erroring — the response says so (`fallback: "local"`, shown in the
console as "⚠ the smart model was unavailable, the local one answered").
Live proof: a deliberately broken model id produced a normal LoRA answer
instead of a 500. `EXTERNAL_AI_FALLBACK=false` surfaces the error instead.

**The model catalog is honest now.** `GET /ai/models` lists the provider's
real models (marked `provider: external`, with `active` for the one in use)
plus the LoRA, and reports `default_chat_model`. The console dropdown offers
those real models instead of the dead `@cf/*` ids that silently fell back.

**Key ids you can use.** Agent answers show each key's id (8-char form) and
a "revoke key <id>" tip, create answers carry the new key's id for later, and
every failed step is reported to the user ("⚠ tool failed — reason")
instead of being swallowed.

**Tests:** 248/249 — the whole suite's AI sections exercise the Groq path
and pass; the single miss is still the known client-side WebSocket 1006 flake.

## [4.8.4] — 2026-12-15 · the smarter model is LIVE: Groq gpt-oss-120b · 248/249 live

**Groq is connected and serving.** `EXTERNAL_AI_ENABLED=true` +
`EXTERNAL_AI_BASE_URL=https://api.groq.com/openai/v1` + the
`EXTERNAL_AI_API_KEY` secret + `EXTERNAL_AI_MODEL=openai/gpt-oss-120b`
(a 117B-class MoE — the strongest model on this key). Non-streamed chat
AND the agent now run on it; streaming stays on the LoRA until a
stream-capable provider path is added.

**Live proofs:** the agent answered "explain what my api key can do on
this server" by calling `list_api_keys` and replying with the REAL key
list ("default — owner class, read, last used 2026-12-15 23:00:50"); a
general-knowledge chat answered at 120B quality; and a deliberately
broken external model produced a clean 500 — proving the chat path
really runs on the external provider (not a silent fallback).

**Honesty fix:** the chat response now reports the model that ACTUALLY
answered (it used to echo the requested/default name while the LoRA
did the work), and the `/models` probe showed `llama-3.3-70b-versatile`
is NOT available on this Groq key — only gpt-oss-120b/20b, qwen3.8-27b
and allam-2-7b are.

**Tests:** 248/249 — the whole suite's AI sections now exercise the Groq
path and pass; the single miss is still the known client-side
WebSocket 1006 flake.

## [4.8.2] — 2026-12-15 · memory discipline + a smarter model one var away · 248/249 live

**Memory stores only what you tell it to remember.** Auto-distillation
(learning facts from conversations every 4th turn) is now OFF by default —
`AI_MEMORY_AUTO_EXTRACT=true` brings it back. Memory facts are stored when
YOU say "remember that…" (POST /api/v1/ai/memory) or add one in the console,
and those facts still ride along in every chat.

**A smarter model, one var away.** The account can only run the small LoRA,
so v4.8.2 adds an optional external provider (OpenRouter-compatible):
`EXTERNAL_AI_ENABLED=true` + `EXTERNAL_AI_BASE_URL` + the `EXTERNAL_AI_API_KEY`
secret + `EXTERNAL_AI_MODEL` (e.g. `meta-llama/llama-3.3-70b-instruct` on
OpenRouter). Non-streamed chat and the agent then run on THAT model — real
70B-class reasoning, your key, your billing. Off by default; streaming stays
on the LoRA until a stream-capable provider path is added.

**Tests:** 248/249 (unchanged; the single miss is still the known
client-side WebSocket 1006 flake, healthy in isolation).

## [4.8.1] — 2026-12-15 · the agent that answers with real data · 248/249 live

**Fixes for the failures found in the first console session** (the model
described tools instead of using them, and hid the very key it created):
- **Deterministic intent router** — obvious phrasings ("what is my ai
  quota", "create an api key", "list my keys/apps/conversations") pick the
  tool WITHOUT the model: exactly one tool step, no chance of the model
  "explaining" instead of acting. Live proof: *"Your AI quota today: 0 of
  20,000 daily tokens used — 20,000 left."*
- **Answers composed from the REAL tool data** — the final answer is built
  from the actual tool payloads server-side, so the key you just created is
  SHOWN (with the save-once warning), key lists carry real names/classes,
  quota carries real numbers. A small model's meta-paraphrase never hides
  values again. The model is only consulted for phrasing when no tool ran.
- **Agent mode in normal chats** — `POST /ai/chat {agent:true}` runs the
  same tool-capable core, gated by `AI_CHAT_TOOLS_ENABLED` (default on).
  The console's chat composer has an Agent-mode checkbox (persisted) that
  switches Send to the agent, plus stale-conversation recovery: a deleted
  chat no longer wedges the composer with a 404.
- **Admins never hit an AI quota wall** — `AI_QUOTA_ADMIN_UNLIMITED`
  (default on): owners + granted admins bypass the daily budget in chat,
  conversations and the agent. (Fixed on the way: the admins lookup threw
  a 500 before its table bootstrap — now fail-safe; and `getDailyUsage`
  returns `{used, requests}`, not a number.)

**Tests:** 248/249 (5 new asserts: one-step routed quota, real numbers in
the answer, the created key visible in the reply, agent-mode chat runs
tools, real key list). The single failure remains the room-WebSocket 1006
client-side flake, unchanged and proven healthy in isolation.

## [4.8.0] — 2026-12-15 · the AI agent: talk to the server and it acts · 243/244 live

**`POST /api/v1/ai/agent`** — one request in, actions out. Ask in plain
English; the server decides whether a tool is needed, runs it **as the
calling user**, and answers with the real values plus a next step. Live
proofs: "what is my ai quota today?" → calls `get_ai_quota` and answers
with the real number; "create an api key named X" → calls `create_api_key`
and the key is really created. `GET /api/v1/ai/tools` lists the live
catalog.

**Tools (all scoped to the caller, none cross-user):** `list_api_keys`
(metadata only), `create_api_key` (plaintext shown once, like the HTTP
route), `revoke_api_key`, `list_apps`, `list_conversations`,
`get_ai_quota`. Turns and tool steps persist into a chosen conversation
like normal chat. The user turn is saved BEFORE the model call, so an
outage never loses it.

**Why a protocol instead of native tool_calls:** probing showed this
account's Workers AI runs only the UAS Default LoRA (every other chat id
answers 5007, and the tools task runs on none). The model follows a JSON
protocol (`{"tool":"name","args":{}}`) that works on any chat model; the
moment a tool-capable model is available we switch to native calls. The
protocol instruction sits LAST among system messages — this LoRA follows
the instruction nearest the user's turn.

**Truth-only model catalog:** trimmed to what actually runs (the LoRA +
2 embeds). `/ai/chat` silently ran the LoRA for every requested model
before; the catalog no longer pretends otherwise.

**Kill switches:** `AI_TOOLS_ENABLED` (master), `AI_AGENT_MAX_STEPS`
(1–8, default 4), `AI_TOOL_KEYS_ENABLED`, `AI_TOOL_DATA_ENABLED`,
`AI_TOOL_CONVERSATIONS_ENABLED`, `AI_TOOL_QUOTA_ENABLED`.

**Console:** an Agent playground on ai.html — ask, watch each tool step
render, quick buttons (quota / list keys), live catalog loader, saves
into the selected chat.

**Tests:** 243/244 (suite section 27, 13 asserts incl. a real tool call
for quota + key creation + persistence + isolation guards). The one
failure is the room-WebSocket test: it fails at the 1006 transport level
only inside the 15-minute suite run, while the identical path
(join-request → approve → member socket → persisted message) passes in
isolated probes against the same deploy — a client/network artifact on
this machine (Node 26), not a server fault.

## [4.7.3] — 2026-12-14 · key in the welcome mail, prettier emails, one-call AI conversations

**Welcome mail carries the default API key.** A new user's welcome mail now
includes their default (owner-class) key in a highlighted block — the only
moment it is shown in full — plus what the key can do and a rotate hint.
**All three transactional templates redesigned**: gradient header bar, dark
monospace code block, green key block, footer note; inline-styled so they
survive mainstream clients (verified rendered: balanced DOM, no leaks).

**`POST /api/v1/ai/conversations/:id/messages`** — the one-call way to keep
chatting. The user's turn is persisted BEFORE the model call (a model outage
can never swallow what was said), the full history + remembered facts ride
along as context, the reply is persisted with model + usage, quota is
enforced exactly like `/ai/chat` (same identity resolution), and the memory
distiller still runs every Nth turn. `insertMessageRow` now returns the row
so the endpoint can echo both persisted turns.

**Bug the suite caught, fixed before release**: the route first persisted the
user turn, then built the context AND appended the same turn again — two
consecutive user messages, which Workers AI rejects (`Conversation roles
must alternate…` → 500). Context now comes from history alone. Proven live:
turn 1 "remember my favourite colour is deep blue" → reply persisted; turn 2
"what colour did I say I liked?" → "You said that your favourite colour is
deep blue" (the model genuinely recalls it across turns).

**Tests:** +9 asserts (new section 26): create → send → both turns persisted
with usage → history grows 2→4 turns → empty content 400 → unknown
conversation 404 → another user 404 on someone else's thread → rename →
delete → gone. Suite 223/223 after the fix (was 223/6 with the bug).

## [4.7.2] — 2026-12-13 · Brevo email delivery is LIVE

**Delivery on.** `EMAIL_DELIVERY_ENABLED = "true"` + `BREVO_SENDER_EMAIL =
adebisitemiloluwa8@gmail.com` (verified sender) + the already-set
`BREVO_API_KEY` secret. `DEV_OTP_ECHO` finally flipped to `"false"`.

**Proven live**: `POST /auth/send-otp` for the owner returned
`note: "Code sent to your inbox"` with **no** echoed code, and the mail
arrived in the owner's real inbox within seconds — subject "Your sign-in
code", body contains the code, landed in INBOX (not spam). From now on
every login code and reset code is emailed, never echoed; register also
sends the welcome mail on every signup.

**Suite runner hardened**: `tests/run-suite.sh` now deploys the temp build
with BOTH `TURNSTILE_ENABLED=false` AND `EMAIL_DELIVERY_ENABLED=false` —
the 200+ test registrations would otherwise fire real emails at fake
@example.com addresses and Brevo would hard-bounce them, damaging the
sender's reputation. Production always restores at the end. The suite keeps
asserting the echo path (the temp build), and the live-delivery path is
what you just saw proven by hand.

## [4.7.1] — 2026-12-10 · the Turnstile challenge gets its own page · live keys wired

**Standalone challenge page** — `test-ui/turnstile.html`, a dedicated page that
exists ONLY for the bot check. It is not linked from index.html and not in the
nav (verified: zero references in either).

**The flow** (what the console now does):
1. Register / login / forgot on `auth.html` → if no fresh token is waiting, the
   page remembers the action + the exact fields typed, and redirects to
   `turnstile.html?next=auth.html`
2. The challenge page solves the widget, stores the token in localStorage and
   redirects back to `auth.html?action=<register|login|forgot>`
3. auth.html refills the same fields and re-runs the action with the token;
   success starts the session immediately. Nothing the user typed is lost.
4. Tokens are single-use, so every guarded action makes a fresh hop — and the
   hop count is capped at 3 with a clear "wait a minute" message, so a bad
   loop can never trap the user.

**Live keys wired** (both uploaded as worker secrets, never written to disk or
the repo): `TURNSTILE_SECRET_KEY` set + `TURNSTILE_ENABLED = "true"` →
live probes answer `400 turnstile_required` without a token and
`403 turnstile_failed` with a bad one. `BREVO_API_KEY` is set and waiting;
email delivery stays OFF until Brevo's sender is verified and
`BREVO_SENDER_EMAIL` + `EMAIL_DELIVERY_ENABLED = "true"` are set.

**Verified live**: console click → the hop lands on the challenge page, and
the worker's siteverify path answers correctly from inside the worker. The
widget's own solve + auto-return is a real-browser test (Turnstile silently
refuses automated/headless browsers — which is the shield working), so that
last hop is exercised by hand in the console.

## [4.7.0] — 2026-12-10 · Turnstile + Brevo email + rooms→event bus · 216/216 live

**Turnstile bot shield** (SHIPS OFF — needs your keys)
- New `src/lib/turnstile.ts` + `src/middleware/turnstile.ts`. Mounted on
  `register`, `login`, `forgot`. The browser widget result travels in
  `X-Turnstile-Token`; the worker exchanges it with Cloudflare siteverify
  (5s timeout). Missing header → `400 turnstile_required`; Cloudflare
  rejection → `403 turnstile_failed` (with the CF error codes); a NETWORK
  outage fails open and is logged (same house rule as HIBP — a vendor
  blip must not lock everyone out of login).
- Inert unless `TURNSTILE_ENABLED != "false"` AND `TURNSTILE_SECRET_KEY`
  exists. `TURNSTILE_ENABLED = "false"` is the shipped default.
- Verified live with CF's official test keys: no token → 400, garbage
  token → 403 `turnstile_failed` (`invalid-input-response`), plus a
  temporary inside-the-worker probe that proved siteverify is reachable
  from the worker (then removed).

**Brevo email delivery** (SHIPS OFF — needs your keys)
- New `src/lib/email.ts`: transactional sends via Brevo's SMTP API
  (8s timeout, never throws, returns a result the caller logs).
- When `EMAIL_DELIVERY_ENABLED = "true"` + `BREVO_API_KEY` +
  `BREVO_SENDER_EMAIL`: register sends a welcome mail, send-otp and
  forgot email the code and **never echo it** in the response.
- When OFF (the default): the DEV_OTP_ECHO flow is untouched. If the
  flag is ON but delivery fails (no key / Brevo down), the route falls
  back to the dev echo and logs it — a mail outage can never break
  login or reset. Verified live: flag on + no key → send-otp still 200
  with the echoed code.

**Rooms ↔ event bus (v4.8 feature, shipped in this release)**
- A room message now ALSO lands on the event bus (`room.message`,
  global scope, payload = room id + message id + content). Every
  device of every member gets it via `/events` SSE and the offline
  `/sync/changes` pull — not just members with a live socket open.
- Toggle: `ROOMS_EVENTS_ENABLED = "false"` = back to DO-socket-only.
  Verified live both ways (off → 0 bus rows for a probe room's message).

**Tests:** 216/216 live (+9 new: shield-off register passes with no
token, both OTP echoes intact while delivery is off, forgot stays
generic for unknown emails, room message reaches the bus with its
payload, version). SDK smoke 16/16.

## [4.6.1] — 2026-12-10 · pack kill switches + console controls · 207/207 live

Same worker surface as 4.6.0 plus the switches and the UI to exercise them.

**Kill switches (wrangler vars, default ON — `"false"` disables each):**

| Var | What "false" does |
|---|---|
| `RATE_LIMIT_HEADERS` | stops sending `X-RateLimit-Limit/Remaining/Reset` — the 100/min limiting itself still happens, only the informational headers go away |
| `CURSOR_PAGINATION` | `/db/items` ignores `?cursor&limit` and returns the full list again (pre-v4.6 behaviour) |
| `IDEMPOTENCY_KEYS` | the `Idempotency-Key` header is ignored: POSTs behave exactly as they did before v4.6 |

All three verified live with a temporary all-off deploy (no headers; limit=1
returned the full 11-row list with no `next_cursor`; the same key written
twice produced two different item ids), then production restored and
re-verified (headers present; same key replayed).

**Scope fix:** idempotency keys are now scoped per ACCOUNT, not per token —
a Bearer token's `sub` is resolved inside the middleware (CPU-only JWT
verify, no D1 read) and API keys are hashed. Before this, scoping by the raw
Authorization header meant every token refresh (or a fresh login) silently
broke replay — a retry after re-login created a duplicate write. Proven live:
the same key written under token A replayed under token B (same item id).

**Console:** `database.html` gains the controls to exercise all three
features without touching a terminal — an Idempotency-Key field with "New
key" + "Send again (same key → replay)" buttons (the request that replays is
labelled right there), and cursor pagination controls ("Load first page" /
"Load next page" + a live next-cursor readout). Every console page now prints
the rate-limit trio and the `IDEMPOTENT REPLAY` flag under each request, via
the shared `api()`/`consoleLog()` helpers in `app.js`.

**Tests:** 207/207 live. (One transient B2 503 from Backblaze appeared
mid-run and cleared on re-run — upstream, not us.)

## [4.6.0] — 2026-12-10 · the professional-API pack · 207/207 live

Deploy `70c2dd1d`. The three things every production-grade API eventually
needs, all opt-in — nothing changes for clients that don't use them.

**Rate-limit headers:** every response now carries the standard trio —
`X-RateLimit-Limit: 100`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (unix
epoch) — computed from the live memory/D1 counter, and the 429 adds
`Retry-After`. Clients can back off intelligently instead of hammering into a
wall.

**Cursor pagination:** `GET /api/v1/db/items?cursor=<id>&limit=N` (1..100,
default 50 when any param is present). Cursor = the last item id you saw, so
pages never shift while you scroll — no offset drift, no missed rows.
`next_cursor: null` means you're at the end. With no params the route returns
the full list exactly as before.

**Idempotency-Key replay protection** (`src/middleware/idempotency.ts` +
`idempotency_keys` table): POST to `/api/v1/db/items`, `/api/v1/webhooks`,
`/api/v1/apps`, `/api/v1/rooms` (incl. room messages) accepts an
`Idempotency-Key` header. First use stores key + request fingerprint +
response (24h TTL, pruned by the daily cron). A replay of the SAME key with
the SAME body returns the stored response byte-for-byte, flagged
`Idempotent-Replay: true` — the second write never happens. The same key with
a DIFFERENT body is a client bug → `422 idempotency_key_reuse`. No header →
the route behaves exactly as before (fully opt-in). Only responses under 500
are stored (a server fault isn't a record of a write).

One real bug caught while building this: the first version scoped keys via
`c.get('user')`, but app-level middleware runs BEFORE route auth, so every
request scoped as `anon` — two accounts using the same literal key would
collide, and one user's replayed response could be served to another. Keys
are now scoped by the credential header (unique per account, unforgeable).
The suite has a dedicated cross-user test that now passes.

**Tests:** section 24 — the three headers on a live response, cursor pages
without overlap, replay-same-body/no-second-write, the `Idempotent-Replay`
flag, the 422 on a mismatched body, opt-in behaviour with no header, and the
cross-user scope. **207/207 live**; SDK smoke 16/16. Test users from the run
deleted; the DB is back to the 5 real accounts.

## [4.5.0] — 2026-12-10 · invites, join approval & admin room controls · 194/194 live

Deploy `3921c51f`. Everything the rooms console was missing to actually
*run* a community: bugs fixed first, then invites, approvals and admin power.

**The "no such account" bug — fixed and explained.** The response you saw
(`{"error":"Not Found","path":...}`) was the app's generic catch-all 404: the
member routes existed locally but had not been deployed yet, so the live
worker answered with a route-level 404 while the console read it as
"no such account" and said so. v4.5 ships those routes AND tightens the
contract: an unknown invite target now answers a *coded*
`404 user_not_found`, and the UI only shows "no such account" for that code —
a generic 404 gets the generic message.

**Invite codes + links (owner only):**
- Every room gets an unguessable `invite_code` at birth. `POST /:id/invite`
  returns the code + a shareable **invite URL that reuses the SAME rooms.html
  UI route** (`.../test-ui/rooms.html?invite=<code>&room=<id>`) — no separate
  page. The lands-in-one-click banner lives on that page.
- The link base is now **wrangler-configurable**: `ROOMS_UI_BASE` (production
  UI), `ROOMS_UI_BASE_DEV` (what `wrangler dev` serves — picked when
  `ENVIRONMENT=development`) and `ROOMS_UI_PATH`. Change them when the console
  moves to a custom domain later; no code edit.
- `POST /:id/invite` with `{rotate:true}` mints a new code — the old link dies
  immediately. `POST /:id/invite/toggle {enabled}` disables codes entirely.

**Join by Room ID is now an approval workflow:**
- `POST /:id/join` no longer makes you a member — it files a **pending**
  request (`202 requested`). Pending users get `403 room_not_member` on
  everything (the suite asserts they can't even post).
- The owner reviews the queue: `GET /:id/requests` and
  `POST /:id/requests/:userId/approve`. Admins can force-approve too
  (`POST /api/v1/admin/rooms/:id/approve/:userId`).
- Join by **invite code** (`POST /api/v1/rooms/join-by-invite`) stays instant —
  that's the point of an invite — and respects the member cap + closed state.
- Memberships carry a `status` (`active`/`pending`); every membership check,
  count and guard filters on ACTIVE, so a pending row is inert everywhere.

**Member caps + closed rooms:**
- `max_members` per room (0 = unlimited), enforced at the door with a coded
  `409 room_full` on invites/approvals. Admin sets it via
  `POST /api/v1/admin/rooms/:id/limit`.
- A **closed** room refuses joins, requests, invites and new messages
  (`403 room_closed`) but still serves history to members.

**Admin rooms dashboard (`GET /api/v1/admin/rooms`):** stats (rooms, active
members, pending requests, closed rooms) + one row per room with member /
pending / message counts, invite flag, cap and close state. Stats readable by
every admin level (like /stats); every mutation needs a full admin and lands
in the audit trail: close/reopen, limit, invite toggle, force-approve, and
kick (revoke access) from any room.

**Console:** rooms.html gets the invite-link panel (copy-to-clipboard),
invite-codes toggle, the pending-requests queue with Approve buttons, Approve/Deny
buttons on pending rows inside the member list, and the `?invite=` landing
banner. admin.html gets a full Rooms management card (stats, room cards,
close/reopen/limit/kick/approve controls).

**The other socket bug — fixed.** The v4.4.0 "socket error" was the page
building its WebSocket URL from `location.host` (GitHub Pages) instead of
`Store.base` (your worker), so it dialed the wrong host entirely. It now
builds from `Store.base` (http→ws, https→wss), checks sign-in AND membership
before dialing, and reports the real reason ("handshake rejected" vs
"socket closed later") with the server's code.

**Tests:** section 23 covers invites (owner-only minting, instant join by
code, bogus-code rejection), the coded 404 for unknown emails, the approval
workflow (pending can't post, queue visibility is owner-only, approval opens
the room), caps (`409 room_full`), close/reopen semantics, and the admin
dashboard + kick + lockout-after-kick. Existing join flows updated to the
pending semantics. **194/194 live**; SDK smoke 16/16. Test accounts from the
run were deleted — the DB is back to the 5 real accounts.

## [4.4.0] — 2026-12-09 · realtime rooms (Durable Objects) + OpenAI streaming · 170/170 live

Deploy `a96f763d`. The two scale plays you picked: the messaging direction
and a true OpenAI drop-in.

**Realtime rooms (v4.4) — "one push, everyone sees it":**
New module at `POST|GET /api/v1/rooms`, room-scoped at
`/api/v1/rooms/:id` (`GET` info, `POST /join|/leave`, `POST|GET /messages`,
`WS /ws`). Architecture: **D1 stays the source of truth, a Durable Object per
room owns the live side** — one `ChatRoom` DO instance per room id.

- `src/durable-objects/ChatRoom.ts`: WebSocket fanout on the **Hibernation
  API** (sockets survive isolate restarts; an idle room costs nothing),
  typing indicators (ephemeral, never stored), presence (online count derived
  from the live socket list).
- Messages: socket posts and REST posts go through **one** insert path
  (`insertRoomMessage()` in `src/lib/rooms.ts`), so a message can never be
  double-written — proved live ("persisted exactly once" in the suite).
- History is cursor paginated by message id (`?before_id=&limit=`), so a
  client scrolls back without offset scans.
- Auth + membership are enforced **in the Worker before the DO is ever
  touched** (`403 room_not_member`), and the verified identity travels to the
  DO in `x-uas-user` (a Worker→DO call, not a client header — clients can't
  forge it). The WS endpoint takes `?token=<jwt>` because browsers can't set
  headers on an upgrade; JWTs in the query are freshness-checked against `pv`.
- Kill switch `ROOMS_ENABLED=false`; the API-key auth path works too, so
  service accounts can post to rooms.
- The REST message route forwards to the DO (persist + fan-out) and falls
  back to a direct insert if the DO is unreachable — a write is never lost.
- Durable Object binding `ROOMS` + migration `new_sqlite_classes` in
  wrangler.toml.

**Live WebSocket protocol** (documented at `GET /api/v1/rooms`):
send `{"type":"message","content":"hi"}` or `{"type":"typing"}`;
receive `{"type":"message",id,room_id,user_id,content,created_at}`,
`{"type":"typing","user_id"}` or `{"type":"presence","online"}`.

**OpenAI streaming (v4.4):** `POST /v1/chat/completions` with
`stream: true` now re-frames Workers AI's token stream into the OpenAI chunk
format (`chat.completion.chunk` + delta + `finish_reason: stop`, ending in
`data: [DONE]`). Any OpenAI SDK pointing `base_url` at this worker now gets
real streaming. Usage is estimated from streamed characters (chars/4) since
the upstream stream doesn't report counts; the non-streaming path stays the
exact-count one.

**Tests:** sections 21 (streaming: 200 + SSE content-type, chunk shape,
`[DONE]`, reassembly) and 22 (rooms: create/mine/info, non-member 403, join,
REST message + history + cursor, a **live WebSocket** from a second user
through the DO, persisted-exactly-once, leave → 403 again). **170/170 live.**
SDK smoke 16/16 against the same surface.

## [4.3.2] — 2026-12-08 · HIBP breached-password check · 149/149 live

Deploy `6e8735dc`. Also in this release: the owner password for
`ecomadebisi8@gmail.com` was rotated to Temiloluwa's main password, and the
~122 suite-generated test accounts were deleted from D1 (5 real accounts left:
both owners + temi/temzy/W).

**Server — breached-password check on every password-setting route:**
`POST /register`, `POST /change-password` and `POST /reset` now check new
passwords against Have I Been Pwned with the k-anonymity range query — only the
first 5 characters of the password's SHA-1 hash ever leave the worker, so the
password itself is never transmitted. `src/lib/hibp.ts`:

- Breached password → `400 password_breached` with the occurrence count
  (`breach_count`) and a message that names the count, e.g. "This password has
  appeared in a known data breach (seen 3,861,493 times)."
- **Fails open**: if the HIBP API is unreachable or slow (3.5s timeout), the
  password is accepted — a security vendor's outage must never block signups.
- Placed fail-fast, before any state change: register checks before the user
  row exists (so a rejected register leaves no trace — login after a rejected
  register is a 401), change-password checks before the current-password
  verification (a wrong-current + breached-new still reports the breach first,
  and a rejected change leaves the old password working), and reset checks
  BEFORE the OTP code is consumed, so a rejected reset leaves the code valid
  for the retry with a better password (tested).
- Toggle with `HIBP_CHECK_ENABLED = "false"` (env, documented in §15).

**Tests:** section 20 in `tests/test-v4.mjs` — breached register (400 +
count + no account created), breached change-password (400 + old password
still works), breached reset with the SAME code succeeding on the retry, and
a clean unique password registering fine. **149/149 live.** SDK smoke 16/16
against the same surface.

## [4.3.1] — 2026-12-08 · configurable lockout + exact seconds countdown · 138/138 live

Two changes Temiloluwa requested before Brevo: the lockout must be fully
configurable from wrangler vars, and the remaining time must show exact
minutes+seconds without ever restarting.

**Server — login lockout is now env-configurable** (`loginLockoutPolicy()` in
`src/lib/db.ts`, vars in `wrangler.toml`):

| Var | Default | What it does |
|---|---|---|
| `ENABLE_LOGIN_RATE_LIMIT` | `true` | `"false"`/`"0"`/`"off"` turns the whole feature off (verified live: 10 wrong passwords, zero locks) |
| `MAX_LOGIN_ATTEMPTS` | `5` | failures before the lock; `attempts_left` counts down on each 401 before the lock |
| `LOGIN_LOCKOUT_DURATION_SECONDS` | `900` | lock length in seconds; message counts from the ORIGINAL unlock time |

**The countdown you asked for, exactly as specified:**

- On lock — and on every attempt while locked — the error message carries the
  real remaining time: `"Too many failed attempts. Please try again in 14m 59s."`
  (`formatCountdown()`; under a minute it reads `"45s"`).
- **The timer never restarts.** `locked_until` is only written when the lock
  STARTS; attempts during a lock are rejected before any counter write, so the
  countdown keeps draining. The suite proves it: attempt 2 while locked returns
  a *smaller* `retry_after_seconds` than the lock moment, not a fresh 900.
- **Auto-unlock gives a fresh set of attempts.** Bug found by the new tests:
  the v4.3.0 counter stayed pinned at max after a lock expired, so the very
  next single wrong password re-locked instantly. `recordLoginFailure()` now
  resets the counter when the previous lock has expired (verified live with an
  8-second temporary lock: expiry → correct password logs in → it takes a
  fresh 2 wrong passwords to lock again).
- Body carries `retry_after_seconds` (exact) + `retry_after_minutes` (ceil) so
  clients can drive their own timers.

**Console — auth.html lockout badge:** the login card shows a live ticking
countdown (`🔒 Account locked — try again in 14m 59s`) driven by
`retry_after_seconds`, going green (`🔓 Lock expired`) at zero and clearing on
any successful sign-in.

**Verification (all against the live worker):** production config 138/138 live
tests (incl. the new countdown/no-restart/attempts_left asserts);
`ENABLE_LOGIN_RATE_LIMIT=false` temp deploy → no lockout ever (4/4);
`MAX_LOGIN_ATTEMPTS=2, LOGIN_LOCKOUT_DURATION_SECONDS=8` temp deploy →
lock/auto-unlock/fresh-set all proven (9/9); production settings restored and
re-verified live (the worker's own `retry_after_seconds` ticking down from
Temiloluwa's manual test). SDK smoke unaffected (16/16 earlier against the same
surface).

## [4.3.0] — 2026-12-07 · auth hardening + paste-any-key console · 134/134 live

Deploy `d7f00ee7`. The console release formerly tagged v4.3.0 was renamed to
**v4.2.1** (console-only, API stayed 4.2.0) so the worker now takes 4.3.0.

**Server — auth hardening (PLAN-v4 PART B: security before features):**

- **Login lockout** — 5 failed passwords on one email locks it for 15 minutes
  (`429 account_locked`, with `retry_after_minutes` and an `attempts_left`
  hint on the 401s before the lock). The lock is checked *before* the password
  comparison, so a locked email can't be probed. A successful login clears the
  counter.
- **Refresh-token reuse detection (RTR)** — a consumed refresh token stays
  recorded; replaying it burns the whole family: every refresh token for that
  user deleted + token version bumped, so live access tokens die too
  (`401 refresh_reuse_detected` → then `401 token_revoked` on old access
  tokens). The user can log back in normally afterwards.
- **OTP resend cooldown** — `/auth/send-otp` mints a new code only 60s after
  the newest unused one (`429 otp_resend_cooldown`, `retry_after_seconds`),
  so the endpoint can't be used as a mail cannon before Brevo lands.
- **Per-route hourly limits** — D1-first counters on the two paths that cost
  real resources: `/auth/register` (default 20/h per IP) and `/auth/forgot`
  (default 10/h). Login deliberately stays on the lockout instead. Tunable via
  `REGISTER_LIMIT_HOURLY` / `FORGOT_LIMIT_HOURLY` vars (this worker runs
  200/60 so the test suite survives; tighten toward the defaults when the API
  opens to strangers). Fails open on D1 errors — a limiter outage must not
  take the API down.
- New error codes: `account_locked`, `refresh_reuse_detected`,
  `otp_resend_cooldown`, `route_rate_limited`, `invalid_credentials`.
- New tables: `login_attempts`, `used_refresh_tokens`, `route_limits` (all
  created idempotently at boot on the existing D1; no migration command).

**Console — paste & activate any key (your "use api keys to talk to ai" ask):**

- `api-keys.html` gains a **Paste & activate any key** card: paste any key you
  own (default, personal, or app-scoped) and *Test & activate* proves it
  against the server with a raw `GET /api/v1/ai/quota` (which answers only
  for a live key — no guessing from the string's shape), then it becomes the
  key this browser sends on every X-API-Key call, AI playground included.
  401 → clear "key rejected" toast. The result card shows class, permissions,
  app scope, today's usage and last use.
- `ai.html` gains a compact paste box in the session card — swap keys
  mid-test without leaving the playground. Chat/embed/quota all run on the
  active credential; the token-bar pill ("via user" / "via key") says which
  one is live.

**Tests:** `tests/test-v4.mjs` section 19 covers all three guards live —
lockout (including "correct password refused while locked"), full reuse
detection (rotate → replay → family burn → user can log back in), and the OTP
cooldown. The suite now aborts cleanly with instructions if it ever meets the
register route limit instead of crashing. **134/134 live.**
SDK (uas-kestrel-12e461): **16/16** smoke steps against 4.3.0.

**Docs:** README security section documents each guard + the new codes.

## [4.2.1] — 2026-12-06 · console release (API stays 4.2.0)

No server code changed — the worker is byte-identical to v4.2.0. This release
is the console + SDK catch-up, plus the AI research you asked for.

### AI chat continuity (ai.html)
- **Your open chat is remembered.** Reload the page, close the tab, switch
  devices — the last conversation re-opens with its full history and a
  "resumed" banner (stored per-browser, data still lives server-side, so it
  follows the account). The selected chat is highlighted in the list.
- **Close chat** button: detach from the saved thread and go back to
  stateless mode.
- Messages now carry timestamps; the model choice persists in the browser.

### Model picker + catalog research
- The free-text model input became a **dropdown**: a curated set (Llama 3.1
  8B / 3.3 70B / 4 Scout, DeepSeek V4 Flash + R1 Distill, Qwen 3.8 + Coder,
  GPT-OSS 120B, GLM 5.3 Flash, Granite Micro) merged with whatever
  `GET /api/v1/ai/models` advertises live, so new models appear without a
  code change. ↻ models re-fetches the catalog.
- README §4 gained the full table (context windows + best-for); the chat
  endpoint already accepted every one of these ids.

### Auto-refresh everywhere (app.js `AutoRefresh`)
- Pages register a fetcher + interval and the data keeps itself fresh: AI
  quota + chats + memory (30s/60s), admin stats + grants + audit (30s),
  apps list (30s), webhooks list + inbox (30s/15s), dashboard health (30s).
  Ticks are skipped while the tab is hidden, timers stop on pagehide.

### Credential enforcement made visible
- The token bar now shows **which credential is on the wire** — `via user`
  (JWT) or `via key` (API key) — with a one-click switch. `api()` prefers
  `X-API-Key` only when a page asks or the browser opted in, so user-scoped
  pages (conversations, keys, admin, profile) never leak through a key by
  accident.

### Docs
- README: model table, UI table rows for the new cards, quickstart chat body
  fixed to the real `messages[]` contract, credential/auto-refresh §6 notes.

---

## [4.1.0] — 2026-12-05

"Your account is actually yours" — password reset, per-device sessions,
instant session kill, self-serve deletion, and runtime admins whose powers
the owner controls. Email verification is deliberately NOT in this release
(user deferred it); it lands with Brevo in v4.4.

### Password reset (`POST /api/v1/auth/forgot` + `POST /api/v1/auth/reset`)
- OTP-based on the existing code machine: codes are hashed + salted per email,
  10-minute TTL, single use, 5-attempt kill, and tagged `purpose='reset'` so a
  login OTP can never be replayed on the reset flow (new `purpose` column).
- `/forgot` answers the same generic 200 for known and unknown emails — no
  user enumeration. Codes are echoed in the response while `DEV_OTP_ECHO=true`
  (set on the worker so the flow is usable before email delivery lands; flip
  it to `false` in v4.4).
- A reset kills every session: all refresh tokens deleted + token version
  bumped, so access tokens minted before it stop validating instantly.

### Token version `pv` — instant session kill, everywhere
- Access tokens now carry a `pv` claim; the guard compares it against
  `users.token_version` (one extra indexed SELECT per authenticated request)
  and answers `401 token_revoked` on mismatch (or a deleted account).
- `change-password`, `logout-all`, an admin role change and a password reset
  all bump the version — the old 15-minute access-token windows no longer
  survive a logout. Refresh still mints tokens at the CURRENT version.
- KV caching was considered and dropped: KV writes can lag up to 60s
  globally, which would weaken the kill switch; D1 read-after-write is ~1s.

### Sessions (`GET /api/v1/auth/sessions`, `DELETE /api/v1/auth/sessions/:id`)
- Every login/register/OTP/refresh stores a session row with the browser's
  User-Agent as a device label. Users see their live devices and can sign out
  one at a time (row id, never the token hash). `?refresh_token=` on the list
  flags which row is the caller (hash compared server-side, never exposed).

### Runtime admins (`admins` table, `GET/POST/DELETE /api/v1/admin/admins`)
- Three levels resolved per request: **owner** (ADMIN_EMAILS, unchanged),
  **admin** (full powers), **readonly** (partial).
- **Only the owner can mint or revoke admins** (owner-only routes; even a full
  admin gets `403 owner_only`). The grantee must be a registered account
  (`404 user_not_found` otherwise); an owner email can't be re-granted
  (`409 already_owner`); grants upsert by email so re-granting changes role.
- **Readonly = partial access**: can read the user list, stats and the admin
  grants list. CANNOT read logs (they carry IPs), cannot change roles, cannot
  mint or revoke admins — `403 admin_readonly` on every mutating/sensitive
  route. Promotion and revocation take effect on the next request: no env
  change, no redeploy.
- A role change kills the target's sessions (refresh tokens + pv bump), same
  as a password change.

### Validation (Zod) + self-serve account deletion
- `src/lib/validate.ts`: Zod schemas for register/login/forgot/reset/
  change-password/account-delete/admin bodies. Bad input is a 400 with
  `code:'invalid_body'` and a per-field `issues` array.
- `DELETE /api/v1/auth/account` (password confirm) cascades: webhooks +
  deliveries, AI conversations/messages/memories, events, sessions, OTPs,
  admin grants, apps (un-scoping keys first), keys, then the user row.
  Owners are refused (`409 owner_cannot_delete`) so the server can't be
  locked out of admin.

### Spec + housekeeping
- OpenAPI now 56 paths (was 48): forgot, reset, sessions (list + revoke),
  account delete, admin/me, admin/admins (list + grant + revoke).
- Two stale spec fixes: `change-password` body is `current_password`
  (was documented as `old_password`), and `servers[0]` points at the v4
  worker.
- Suite: `tests/test-v4.mjs` 94/94 live (was 40) — reset flow, replay
  rejection, pv kill on every path, sessions, cascade delete, Zod 400s, and
  the full admin matrix (readonly can/cannot, full admin can, owner-only
  minting, revocation).

---

## [4.0.0] — 2026-12-03

The fork. `universal-api-server-v4` is a full copy of the v3 line at 3.9.0,
moved onto a **fresh worker and a fresh database**. Same code, same behavior,
new home. This release is the fork itself plus nothing else, per PLAN-v4.md.

### The fork
- **New worker**: `universal-api-server-v4` (v3 worker `universal-api-server-v3`
  stays live and untouched so v4 can be proven before any cutover)
- **New database**: `universal-api-db-v4` (id `7091410f-8518-4d6a-95c3-ce8dff2cd869`,
  region WEUR). Schema self-creates on first request; no migration needed.
- **Fresh JWT_SECRET**; B2 keys and all `[vars]` carried over unchanged
- **Version**: 4.0.0 in `src/version.ts` + `package.json`; test-ui titles and
  README headers rebranded to v4

### Intentionally unchanged
- **No data migration**: users, keys, apps, items, conversations, memories,
  webhooks and events all start empty on the new DB (by design, see PLAN-v4.md
  B3). A v4.2 export/import path is the plan if history ever needs to move.
- **No behavior changes**: every route, limiter, cron and module flag is exactly
  as shipped in v3.9.0. The v4 diff vs v3 starts at zero.
- v3 sunset: the v3 worker keeps serving until v4.x is proven in real use
  (target after v4.3), noted here per PLAN-v4.md B4.

### Next
v4.1+ identity work (password reset, email verification, sessions, token
version, role-system fix) per PLAN-v4.md PART C. Test file for this line:
`tests/test-v4.mjs`.

---

## [3.9.0] — 2026-12-03

"Usable from anywhere" — the spec now tells the truth and both SDKs are live.
This is the last v3 release; the v4 fork plan is in `PLAN-v4.md`.

### OpenAPI 3.1 spec repair (`src/lib/openapi.ts`)
- **`/api/v1/ai/chat` request body fixed** to match `src/routes/ai.ts`: it
  required `messages: [{role, content}]` (s role in system/user/assistant)
  with `model?, max_tokens?, temperature?, stream?, finetune?,
  conversation_id?` — the spec claimed a single `message: string`.
- **`/api/v1/ai/chat` 200 description fixed**: `stream:false` returns
  `{status, model, finetune, response, usage, conversation_id}` — the spec
  promised `{reply, conversation_id}`. 400 response added.
- **`/api/v1/ai/embed` fixed**: server takes `texts: string[]` (1–100
  non-empty strings, 400 enforced), the spec claimed `text: string`.
- **operationId added to all 61 operations** (live spec now 61/61; verified
  against `/openapi.json` after deploy) — generated SDK method names work.

### SDKs (Pilots, run outside the server repo)
- **JS** — `~/uas-kestrel-12e461` (TypeScript, zero runtime deps, native
  fetch + Web Crypto). Surface: auth, keys, items, ai (chat/embed/
  conversations/memory), apps, webhooks + HMAC verify helper.
  10/10 live smoke: login adoption, `/me`, public models, keys, items CRUD,
  typed 404, real AI chat, webhook round trip, cleanup.
- **Python** — `~/uas-python` (**stdlib only**, no httpx — zero deps keeps
  it install-anywhere; same surface plus `uas.inbox()`). 10/10 live smoke,
  same steps. Found and fixed a real-world Cloudflare WAF block on the
  default `Python-urllib/3.x` UA (403 "blocked based on your browser's
  signature") — the SDK now ships an identifying User-Agent.
- **Smoke wired into the suite**: `tests/test-v3.7.mjs` now spawns both SDK
  smokes → **60/60 live** (58 server checks + 2 SDK checks).
- **Examples** — `examples/node-usage.mjs` + `examples/python-usage.py`:
  login → me → item → AI chat → cleanup, end to end.

### Notes
- Deploy `3.9.0` self-verifies the spec after boot (suite checks
  `openapi.json` directly).
- No behavior changes to any route; this release is additive-only, as
  `PLAN-v4.md` requires to keep the v4 fork diff clean.

---

## [3.8.1] — 2026-12-02

"The server receives its own webhooks" — the built-in test inbox. Point any
subscription at `/api/v1/webhooks/inbox` and real signed deliveries land where
you can see them: **verified=YES** with the actual HMAC. No external service,
no ngrok, no deploy of a receiver.

### Built-in test inbox (`src/lib/webhook-inbox.ts`, `src/routes/webhooks.ts`)
- `POST /api/v1/webhooks/inbox` — the receiver. Reads the raw body, verifies
  `X-UAS-Signature` against the **stored subscription secret** (real HMAC,
  5-min anti-replay), stores the row in `webhook_inbox`. Always answers 200 —
  rejecting would only feed the retry machinery; the row records the verdict.
- `GET /api/v1/webhooks/inbox` (JWT, ownership-scoped through the webhook join)
  + `DELETE /api/v1/webhooks/inbox` — watch and clear.
- **Delivery engine special-case:** Cloudflare serves a **404 when a worker
  fetches its own `*.workers.dev` hostname** (outbound fetch to other hosts
  works fine — verified with a canary). So inbox targets are delivered
  **in-process**: the payload is still HMAC-signed with the real secret and
  verified back — identical cryptography, just no network hop. External URLs
  still go over real HTTP, unchanged.
- Route-order gotcha fixed: `GET /:id` was shadowing `GET /inbox` — the
  literal `/inbox` handlers are now registered BEFORE the `/:id` routes
  (comment in `src/routes/webhooks.ts`).
- Live-verified: webhook → inbox at `signed test → 200` with
  `verified=YES`, live signature `t=…,v1=…` shown; `item.created` lands via
  the cron tick.
- UI: new inbox card on `webhooks.html` — one-click "Create webhook → inbox",
  auto-refresh, verified badges (✔ HMAC valid / ✘ reason), click-to-copy
  signatures, and the decoded payload.

### Notes
- **58/58 live tests** (`tests/test-v3.7.mjs` — all suites live in this one
  file per Temiloluwa's rule) still pass; version gate widened to 3.7+.

---

## [3.8.0] — 2026-12-01

"Docs first" — the OpenAPI layer Temiloluwa chose next, and the foundation the
JS/Python SDKs generate from. Additive-only: not a single existing route moved.

### OpenAPI 3.1 + Swagger UI (`src/lib/openapi.ts`, `GET /openapi.json`, `GET /docs`)
- Full spec covering all 10 modules, 48 paths: auth (register/login/refresh/
  logout/OTP/change-password), api-keys (list/create/rotate/default), apps
  (CRUD + app-scoped keys), database items, AI (chat/embed/models/quota,
  conversations, memory, OpenAI-compat `/v1/chat/completions` + `/v1/models`),
  events (SSE stream, history, sync/changes), webhooks (register/list/inspect/
  deliveries/test/pause/delete), profile + B2 avatars, admin (stats/users/roles/
  logs).
- Per-endpoint security declared: which endpoints are public, which need the
  JWT bearer, which accept `X-API-Key`; request bodies and error responses
  modelled; `Register`/`AuthResult` shared schemas.
- `GET /docs` serves Swagger UI from the CDN pointed at `/openapi.json` —
  browse + try every endpoint in the browser. Public, like `/ai/models`.
- Mounted before the events catch-all (v3.4 mount-order rule — comment in
  `src/index.ts`). tsc + dry-run clean. Live-verified: `/openapi.json` 200
  with 48 paths; `/docs` serves the Swagger shell.

---

## [3.7.0] — 2026-11-30

Milestone "the server calls back" — webhooks. Subscribe any https URL to your
account's events; the server signs each payload (HMAC-SHA256), delivers from an
outbox with retries and exponential backoff, and dead-letters hard failures
where you can see them. Built on the v3.3 real-time event bus. Temiloluwa chose
webhooks first; the Brevo OTP part of the old v3.6 list is deferred.

### Webhooks (`src/routes/webhooks.ts`, `src/lib/webhooks.ts`, `webhooks` + `webhook_deliveries` tables)
- **`POST /api/v1/webhooks`** — register `{url, events[], description?}` → the subscription + a `whsec_…` secret shown ONCE (rotate = delete + re-register). https-only (plain http would leak the payload).
- **`GET /api/v1/webhooks`** — list mine, secret masked. **`GET /api/v1/webhooks/events`** — the subscribable event catalog (public info).
- **`GET /api/v1/webhooks/:id`** — detail + recent deliveries. **`GET /api/v1/webhooks/:id/deliveries`** — full outbox history (status, attempts, response code, error, next retry).
- **`PATCH /api/v1/webhooks/:id`** — update url / events / active (pause + resume). **`DELETE /api/v1/webhooks/:id`** — delete; pending deliveries cancelled, delivered history kept.
- **`POST /api/v1/webhooks/:id/test`** — synchronous signed test POST, returns the HTTP result (verify a receiver before wiring real subscriptions).
- Ownership-scoped everywhere (404 for other people's webhooks); JWT-only, scoped per sub-path so the events catch-all and the AI module's public routes stay intact.

### Delivery engine (outbox)
- **SCAN (cron, every minute):** new events since a watermark → one delivery row per subscribed webhook. The watermark initializes to the current log tip on first run, so historical events are never replayed into new webhooks. Advances only after a full batch is enqueued — no event is skipped.
- **DELIVER (same tick):** due pending rows (batch of 10) are POSTed with `X-UAS-Signature`, `X-UAS-Event`, `X-UAS-Delivery` headers, 10s timeout. 2xx delivered; 4xx (except 408/429) terminal retry-wise; network errors and 5xx retried with exponential backoff 2m → 4m → … capped at 1h, 8 attempts, then `dead` (visible, never silently dropped).
- **Signing:** `X-UAS-Signature: t=<unix>,v1=<hex HMAC-SHA256("<t>.<raw body>")>`. Receivers recompute (sample Node verifier ships on the UI page) and reject timestamps older than 5 minutes (anti-replay). **The test suite recomputes the HMAC locally from the stored body and verifies the real live signature.**
- Events added to the catalog: `ai.conversation.created/deleted`, `ai.message.created`, `ai.memory.added`, `webhook.created/deleted` (v3.5/3.6 events).
- Kill switch `WEBHOOKS_ENABLED=false` → subscription endpoints 503 and the cron stops scanning/delivering.

### Notes
- Cron list is now `["* * * * *", "0 4 * * *"]` (minute outbox + daily prune — still within the free plan's 3 triggers).
- Cloudflare crons are best-effort: a delivery may land on the tick after its event. The suite polls accordingly.
- **34/34 live tests passing** (`tests/test-v3.7.mjs`, results in `tests/v3.7-results.txt`): validation, secret-once + masked listing, ownership isolation, live outbox round-trip, real HMAC verification, pause/delete, plus the v3.4 mount-order regressions (public `/ai` + `/ai/models` still public).
- New test UI page `webhooks.html`: register with secret reveal, catalog, per-webhook outbox with status/attempts/error, signed test, pause/resume/delete.

---

## [3.6.0] — 2026-11-30

Milestone "the AI remembers" — persistent conversation history + distilled user memory. Every chat is saved in D1, syncs across devices, and the server carries durable facts about each user into every chat's context. Temiloluwa's chosen feature: the AI must never forget anything about the user.

### Persistent conversations (`src/routes/ai-conversations.ts`, `ai_conversations` + `ai_messages` tables)
- **`POST /api/v1/ai/conversations`** — create a chat (`title`, optional `app_id` — apps come from v3.5, ownership-checked).
- **`GET /api/v1/ai/conversations`** — list my chats with `message_count` + last-message preview, newest activity first.
- **`GET /api/v1/ai/conversations/:id`** and **`GET /api/v1/ai/conversations/:id/messages`** — detail + message history (ownership-scoped).
- **`PATCH /api/v1/ai/conversations/:id`** — rename. **`DELETE /api/v1/ai/conversations/:id`** — delete (messages cascade).
- **`POST /api/v1/ai/chat` gains `conversation_id`** — the server replays the last 20 turns as context, persists the new user message + assistant reply, updates the conversation, and returns `conversation_id` in the response. Without it, chat stays exactly as stateless as v3.4/v3.5 (fully backwards compatible).
- **Streaming chats persist too** — the SSE stream is piped through a transform that passes bytes through untouched while decoding frames; on close the reply is saved. A stream failure never breaks persistence or vice versa.
- Events on the v3.3 bus: `ai.conversation.created/deleted`, `ai.message.created` — any device on the account's SSE stream sees new messages live.

### User memory (`ai_memories` table, `src/lib/ai-memory.ts`)
- **`POST /api/v1/ai/memory`** / **`GET /api/v1/ai/memory`** / **`DELETE /api/v1/ai/memory/:id`** — add, list and forget facts about the caller. Facts are ≤500 chars, exact-duplicate-proof, capped at 200 per user.
- Every fact is injected into EVERY chat (new conversation or not) as a system prompt — verified live: a stored "supports Chelsea FC" fact made the model answer correctly in a later chat.
- **Auto-distillation**: every 4th user turn in a conversation, a background extraction call (small Granite micro model, temperature 0) pulls durable facts — name, location, preferences, goals, projects — and stores them flagged `auto`. The user can see and delete auto facts like any other. Extraction failures are swallowed: memory must never break a chat.
- The extractor is a separate cheap model, so auto-memory does not run the chat model's quota per-word budget (see Notes).

### Fixes & compat
- **`extractText` handles the OpenAI-style response shape** (`choices[0].message.content`) in addition to `{response}` — some catalog models (Granite) reply OpenAI-style; this also makes those models usable as the main chat model, not just extractors.
- Module auth is scoped per sub-path on the new module (`/conversations/*`, `/memory/*`) so the AI module's public `/ai` + `/ai/models` routes stay public — the same catch-all lesson from v3.4.
- Kill switch `AI_MEMORY_ENABLED=false` → conversations + memory endpoints 503 and chat rejects `conversation_id` (stateless mode).
- New test UI on the AI page: chats sidebar (create/select/refresh), a rendered chat thread (server history + live streaming bubble), and a memory manager (view facts, see auto-distilled ones, add, forget).

### Notes
- Per-chat write cost: ~3 D1 writes per turn (user + assistant message + conversation touch). This is the feature's necessary cost; single-write paths elsewhere (v3.3 hotfixes) are untouched.
- **49/49 live tests passing** (`tests/test-v3.6.mjs`, results in `tests/v3.6-results.txt`), including cross-device sync via a second login, ownership isolation between two accounts, and the auto-extraction round-trip.

---

## [3.5.0] — 2026-11-30

Milestone "the universal server" — multi-app namespacing: one account fronts many apps, with app-scoped API keys, app-scoped items, and app-tagged events. Test UI gains an Apps console and the API Keys page gets a dedicated default-key card.

### Apps (new module `src/routes/apps.ts`, `src/lib/db.ts` helpers)
- **`apps` table** — apps are owned by a user; slug derived from the name (unique per owner, collisions get `-2`, `-3` …), so `SmartClip Vault` → `smartclip-vault`.
- **`GET /api/v1/apps`** — list my apps. **`POST /api/v1/apps`** — create (`name` 1–100 chars, optional `description` ≤500).
- **`GET /api/v1/apps/:id`** — detail with key/item counters (ownership-scoped).
- **`DELETE /api/v1/apps/:id`** — delete; the app's keys are un-scoped to personal and keep working (a delete never breaks a live key silently), event history is kept.
- **`POST /api/v1/apps/:id/keys`** — mint an app-scoped key (standard class, same validation as user keys). Plaintext shown once.
- All app routes are JWT-only and emit `app.created` / `app.deleted` / `api_key.created` on the v3.3 event bus with the `app_id` tag.

### App scoping (additive to existing modules)
- **API keys** — `api_keys.app_id` column; `POST /api/v1/auth/api-keys` accepts an optional `app_id` (ownership-checked, 404 on a foreign app); key listing returns `app_id` + `app_name` (LEFT JOIN).
- **Items** — `items.app_id` column; `POST /api/v1/db/items` accepts `{ name, app_id? }`; `GET /api/v1/db/items?app_id=` filters. **An app-scoped API key can only read and create items inside its app** — the middleware forces the scope (403 on a cross-app write attempt), it is not just a filter.
- **Events** — `publishEvent` gains an optional `appId` parameter (backwards compatible); `events.app_id` column; new event types `app.created`, `app.deleted`.
- **Auth middleware** — the `apiKey` context carries `app_id`, so scope enforcement works for key-authenticated requests.

### Test UI
- **New `apps.html` console** — create apps, browse them as cards, mint app-scoped keys, create/list app items, delete apps (with the keys-survive warning).
- **`api-keys.html` upgraded** — a dedicated **default-key card** at the top: reveal/copy the owner-class key captured at login, rotate it, or jump to the AI playground; key cards now show class (OWNER/standard) and app scope; key creation has an app-scope dropdown fed from your apps; revoke refreshes the list.
- **Shared engine** — the login/register/verify-otp response's `default_api_key` is now captured into `Store` (auto-activated as the X-API-Key on first visit), nav gains the Apps page, version labels say v3.5.

### Notes
- Frozen modules were touched additively only: new columns, new routes, new parameters — no verified route was rewritten.
- `npx tsc --noEmit` clean; version constant → 3.5.0 (package.json in sync).

---

## [3.4.0] — 2026-11-30

Milestone "the server gets a brain" — Cloudflare Workers AI gateway with per-key quotas, owner-class default API keys (minted at signup, reloaded at every login), and an OpenAI-compatible endpoint. **21/21 live tests passing.**

### AI gateway (`src/lib/ai.ts`, `src/routes/ai.ts`)
- **`POST /api/v1/ai/chat`** — messages in, completion out; `model`, `max_tokens`, `temperature`, `finetune`, `stream` options. Streaming passes the Workers AI SSE stream straight through.
- **`POST /api/v1/ai/embed`** — batch embeddings (1–100 texts) for search/recommendations.
- **`GET /api/v1/ai/models`** — public catalog: 3 chat + 2 embed models, our LoRA fine-tune first.
- **`GET /api/v1/ai/quota`** — per-key daily usage.
- **`POST /v1/chat/completions`** — OpenAI-compatible: any OpenAI SDK points `base_url` at us; unknown model names map to the default fine-tune.
- Default chat model is our own LoRA adapter `uas-default` (mistral-7b base); raw chat template via `raw: true`.
- AI usage emits `ai.request` / `ai.quota_exceeded` events on the v3.3 event bus.

### Default API keys (`src/lib/default-key.ts`, `src/lib/key-store.ts`)
- Every account gets **one owner-class key at signup** (`sk_live_…`), permissions `read/write/admin`, largest daily AI budget.
- **Reloaded on every login** (password + OTP): plaintext is AES-GCM encrypted at rest (HKDF from `JWT_SECRET`), decrypted per request — a DB dump alone can't expose it.
- User-created keys are `standard` class: smaller budget, and **cannot revoke the default key** (403 — rotate only). `POST /api/v1/auth/api-keys/default/rotate` re-issues.

### Quotas (`src/lib/ai-quota.ts`)
- D1 `ai_usage` table, per-key daily token budgets: owner keys get the biggest budget, standard keys a smaller one. Exceeded → 429 + `Retry-After`.
- Streaming is metered with a floor estimate so quota can't be bypassed by streaming.

### Fixes
- **Mount-order 401 on the public catalog** — the events app mounts at `/api/v1` with auth on `*`, so mounting it before `/api/v1/ai` 401'd unauthenticated requests to `/ai/models`. Specific prefixes now mount before the catch-all.
- Bad `messages` bodies (non-array) return 400 instead of 500.

### Test UI
- New `test-ui/ai.html` playground: chat (plain + streaming), embeddings, quota card, default-key load/rotate — synced to the canonical Pages URL.

### Tests
- `tests/test-v3.4.mjs` — **21/21 passing against production** (`tests/v3.4-results.txt`): default-key lifecycle, owner-class enforcement, rotate semantics, AI chat/embed/quota via both auth methods, 400/401 paths, OpenAI-compat shape, db regression.

---

## [3.3.0] — 2026-11-26

Milestone "real-time core" — **push once, appears everywhere**: append-only event bus in D1, live SSE stream, JSON poll, offline sync, plus login-500 hotfixes.

### Real-time (new module `src/routes/events.ts` + `src/lib/events.ts`)
- **Event bus** — append-only D1 `events` table (`seq` AUTOINCREMENT as the client cursor). `publishEvent` never throws (logs a warning) so it is safe to call after any mutation. Events are pruned at 14 days by the daily cron.
- **`GET /api/v1/events`** — Server-Sent Events stream: 2s D1 poll (the correctness mechanism) + in-isolate wake for instant delivery, heartbeat every 15s, `Last-Event-ID` / `?since=` resume. Cursor starts at `MAX(seq)` — only newer events.
- **`GET /api/v1/events/history?since=&limit=`** — JSON poll fallback for clients that cannot hold a stream.
- **`GET /api/v1/sync/changes?since=N`** — offline-first delta pull for mobile.
- **Event publishers** on all main mutations: `user.registered`, `user.login`, `user.password_changed`, `api_key.created`, `api_key.revoked`, `item.created`, `item.deleted`, `profile.avatar_updated`, `profile.avatar_removed`.
- **Visibility rule:** `user_id = NULL` → global event (every subscriber); otherwise only that user and API keys owned by that user.
- **API-key ownership** — the key record now carries `user_id` (`c.set('apiKey', …)`), so key-authenticated streams see their owner's events.
- **Kill switch** — `REALTIME_ENABLED` wrangler var: `"false"` returns 503 on all realtime endpoints; verified locally (see `tests/v3.3-results.txt`).

### Hotfixes
- **Login-500 fix** — rate limiter is now memory-first: D1 confirm only past 25/window (global cap still 100/min). Normal traffic does ~0–2 D1 writes/request instead of 2–5.
- **Sampled logging** — `api_logs`: 100% of 4xx/5xx and security paths, 20% of 2xx. Same audit signal, a fraction of the writes.

### Tests
- `tests/test-v3.3.mjs` — **60/60 passing against production**: health/register/login/me/change-password/keys/items/profile regression, events (history contains `api_key.created` + `item.created`, cursor advances, `since=cursor` → `[]`), SSE receives `item.created` within 4s (Bearer **and** API key), no-auth/invalid-key → 401, kill switch 503s. Results in `tests/v3.3-results.txt`.

### Notes
- Isolates share no memory: the in-isolate subscriber map is a latency optimization only — the D1 poll remains the source of truth.
- No schema migration needed for existing databases beyond the new `events` table (created automatically).

---

## [3.2.0] — 2026-11-20

Milestone "identity" — per-user profile pictures on Backblaze B2 (private bucket) + test-UI polish.

### Profile pictures
- `src/lib/b2.ts` presigns B2 URLs (aws4fetch): 5 MB max, jpg/png/webp/gif/avif.
- Routes at `/api/v1/profile`: `/me`, `/avatar/upload-url`, `/avatar` (attach), `DELETE /avatar`, `/avatar/display-url` (short-lived signed read URLs, 5 min, auto-refresh in the UI).
- Flow: browser → server for a signed URL → browser → B2 direct PUT → browser → server attach. Raw stored object URLs 403 by design (bucket is private).
- Requires worker secrets `B2_KEY_ID`, `B2_APP_KEY`, `B2_BUCKET`, `B2_ENDPOINT`, `B2_REGION`; endpoints return 503 "Storage not configured" until set.
- One-call upload (`POST /avatar/upload`) later added so bytes ride through the Worker — B2's bucket CORS only grants GET, so the presigned browser PUT path was unreliable from the Pages UI.

### Test UI
- 8 pages now (index, status, auth, api-keys, sandbox, database, admin, profile); all list displays render as record cards; favicon on every page; token bar shows the avatar (initials fallback).

---

## [3.1.0] — 2026-11-20

Milestone "hardening + admin" — security fixes, big performance win, owner-only admin panel, rich health endpoint.

### Security
- **OTP codes are now hashed at rest** (salted SHA-256 per email) instead of stored in plaintext.
- **OTP codes are never echoed in production** — the dev-only `otp_code` response field is gated behind `ENVIRONMENT !== 'production'` or an explicit `DEV_OTP_ECHO` opt-in. (Previously anyone could request a code for any email and receive it in the response — a full account-takeover vector.)
- **OTP brute-force guard** — codes die after 5 failed verify attempts.
- **Production-safe error handler** — internal error messages (SQL, stack text) no longer leak in responses; full detail stays in worker logs.
- **Input validation everywhere** — email format + min-8-char password on register, permission allow-lists (`read|write|admin`) and expiry bounds on API-key creation, non-empty ≤200-char names on items.
- **`/api/v1/db/items` now requires auth** (JWT or API key) — D1 writes were previously open to the public.
- Security headers on every response: `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`.
- `.dev.vars` added to `.gitignore`; local dev secrets can no longer be committed.

### Performance
- **Table bootstrap runs once per isolate instead of on every request.** Every request previously executed ~13 `CREATE TABLE IF NOT EXISTS` + index statements against D1 before serving; now memoized per isolate with a self-healing retry on failure. Large latency and D1-billing win.

### Admin (owner-only)
- New module `src/routes/admin.ts` mounted at `/api/v1/admin`, guarded by `ADMIN_EMAILS` (currently `ecomadebisi8@gmail.com, adebisitemiloluwa8@gmail.com` — see wrangler.toml).
  - `GET /api/v1/admin/me` — admin identity.
  - `GET /api/v1/admin/stats` — users, keys, live sessions, 24h requests, items, pending OTPs, throttled IPs, version.
  - `GET /api/v1/admin/logs?limit=N` — recent request log (capped at 500).
  - `GET /api/v1/admin/users` — user list.
  - `POST /api/v1/admin/users/:id/role` — promote/demote (`admin`|`user`).
  - Non-owner tokens get **403**; no token gets **401**.

### Health
- `GET /` now returns version, environment, ISO timestamp, **pretty local date/time** (e.g. "Friday, 20 November 2026", "05:30:43 am", `Africa/Lagos`), **uptime** (e.g. `2h 14m 31s` + raw seconds), and a **D1 ping** (`db: connected|unreachable`).

### API behavior
- `DELETE /api/v1/db/items/:id` returns a real **404** when nothing was deleted.
- `POST /api/v1/auth/change-password` rejects reusing the old password (400).
- Daily cron also prunes dead OTP rows older than 1 day.
- Dead `apiKeyAuth` middleware removed; `authOrApiKey` is the single auth path.

### Ops & tooling
- `wrangler.toml`: compatibility date → 2026-01-01, observability logging enabled, `ADMIN_EMAILS` + `DISPLAY_TIMEZONE` vars.
- Version constant lives in `src/version.ts` (single source of truth).
- Test suite (`test-v3-live.js`) extended to 49 checks: validation paths, auth-gated items, admin 401/403, security headers, OTP no-leak, real 404s.

### Test results
- **49/49 passing** against production (`universal-api-server-v3.ecomadebisi8-94e.workers.dev`).
- OTP happy path + admin happy path additionally verified on a local dev server.

### Test UI (new)
- `test-ui/` folder: `index`, `status`, `auth`, `api-keys`, `sandbox`, `database`, `admin` pages + shared `assets/style.css` + `assets/app.js`.
- Dark glass theme, Chelsea-blue accents, Space Grotesk/Inter/JetBrains Mono, token session bar, live-ticking uptime, syntax-highlighted JSON console, toasts, copy/sign-out actions.
- Note: serve over http (GitHub Pages) for the session token to persist across pages; `file://` origins drop localStorage.

### Migration notes (existing D1 database)
- `ALTER TABLE otp_codes ADD COLUMN code_hash` + `attempts` — applied automatically, idempotent.
- `ALTER TABLE otp_codes DROP COLUMN code` — the legacy plaintext column is dropped (it is NOT NULL with no default and breaks inserts when rows carry only the hash).
- Existing users, refresh tokens, and API keys are untouched.

---

## [3.0.0] — 2025-11 (v3 baseline)

Modular refactor of the monolith (`index.ts` split into `lib/`, `middleware/`, `routes/`):
real API-key listing with ownership-scoped revoke, D1-backed global rate limiting,
edge-cache bypass (`no-store`), malformed-body 400s, change-password + logout-all,
API-key permission enforcement (403), daily cron housekeeping.

## [2.x] — v1/v2 lineage

Single-file Hono worker: register/login/me, JWT access+refresh rotation,
PBKDF2 password hashing, OTP endpoints, API keys, project-alpha/beta sandboxes,
D1 items CRUD, rate limiting, `test-ui.html` served via GitHub Pages.