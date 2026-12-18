# HANDOFF — Universal API Server v4 (UAS v4)

**Written:** 2026-12-18 (updated same day for the 4.9.1 fix) · **Live:** v4.9.1 · **Tag:** `v4.9.1`
**Project root:** `C:\Users\Temiloluwa\universal-api-server-v4`
**Live worker:** https://universal-api-server-v4.ecomadebisi8-94e.workers.dev
**Repo:** `github.com/ecomadebisi8-png/universal-api-server-v4` (public — needed for Pages)
**DB:** D1 `universal-api-db-v4` (id `7091410f-8518-4d6a-95c3-ce8dff2cd869`, WEUR)

Read this file top to bottom before touching anything. The rule from Temiloluwa:
**never break what already works; every new feature is individually toggleable and
individually testable.**

---

## 1. What this server is

A Hono + TypeScript app on Cloudflare Workers: auth, API keys, apps, a generic
database, webhooks, events, **realtime rooms on Durable Objects**, email delivery,
an **AI agent that calls tools on the caller's own resources**, and now **RAG over
the caller's own documents**. One worker, D1 for state, Workers AI for models,
Groq for the smart model.

Stack facts that matter:
- **Only the Mistral 7B LoRA runs on this Cloudflare account** (`@cf/mistral/mistral-7b-instruct-v0.2-lora`). Every other *chat* model id returns 5007.
- **Embeddings DO run**: `@cf/baai/bge-m3` → 200, 1024 dims, verified live
  (`cos(chelsea, the blues)=0.456` vs `cos(chelsea, bread)=0.309`).
  `@cf/google/embeddinggemma-2` returns 502 (different input schema — don't use it).
- The smart model is **Groq `openai/gpt-oss-120b`** via `EXTERNAL_AI_*` vars.
  `llama-3.3-70b-versatile` is NOT available on this key. `EXTERNAL_AI_FALLBACK=true`
  means any provider failure silently falls back to the LoRA and the response says
  `fallback: 'local'`.

## 2. Architecture

```
src/
  index.ts                  app assembly + every route mount + the scheduled cron
  types.ts                  Bindings/Variables — every env var is declared HERE
  middleware/
    auth.ts                 jwtAuth (JWT *or* key), authOrApiKey, assertTokenFresh
    rate-limit.ts           per-IP/per-key, X-RateLimit-* headers
    idempotency.ts          Idempotency-Key replay protection
  routes/
    auth.ts  api-keys.ts  api-keys-default.ts  apps.ts  items.ts  webhooks.ts
    events.ts  rooms.ts  admin.ts  profile.ts  ai.ts  ai-agent.ts  ai-docs.ts
  lib/
    db.ts                   the D1 access layer, ensureXxxTables (idempotent ALTERs)
    ai.ts  ai-external.ts    LOra + Groq/fallback, chatWithFallback
    ai-agent.ts → ai-tools.ts  tool catalog, intent router, executor, composers
    ai-docs.ts               RAG: extract → normalize → chunk → embed → search
    ai-memory.ts  ai-quota.ts  b2.ts  rooms.ts  random.ts  events.ts
durable-objects/ChatRoom.ts  WebSocket fanout on the Hibernation API
test-ui/                    the console (served from the v3.1 Pages repo)
tests/                      test-v4.mjs (full), test-new.mjs (focused), test-rag.mjs
```

**Route mounting order matters.** `app.use(...)` middleware registered *after* a
route never sees it. The idempotency middleware is mounted *before* the route mounts.

### The auth model (the thing that cost the most debugging time)
- `jwtAuth` binds **either** credential — **JWT first, API key as fallback**.
  `bindKeyIdentity()` synthesizes `c.set('user', {sub, email, role, via_key:true})`
  from the key's user row, so every identity route (`/auth/me`, `/profile/me`, keys,
  apps, webhooks) works with a key alone.
- `assertTokenFresh` **skips the pv check for `via_key` identities** — the key itself
  is the freshness proof (revoking a key deletes it).
- The console sends **both** headers and refreshes an expired JWT once and retries
  (`api()` in `test-ui/assets/app.js`).

### The AI agent (how it actually works)
There is no native tool-calling on this account, so the agent uses a **JSON protocol**:
the system prompt (which must sit **LAST** among system messages, and whose wording is
frozen — two "improved" rewrites made the model describe tools instead of calling them)
instructs `{"tool":"name","args":{}}`; the server parses, executes **as the caller**,
pushes results onto the wire, and loops (max `AI_AGENT_MAX_STEPS`=4).

Answer pipeline, in order — **this order is load-bearing**:
1. `routeIntents()` → deterministic router for obvious phrasings (no model call)
2. the model loop (can run several tools per turn, `follow_up` self-heals)
3. the **conversational tail** — the model *speaks* from real tool results and suggests
   a next step (`AI_AGENT_SPEAK`)
4. `composeAnswer()` / `composeAdminAnswer()` — the fallback when the model is silent
5. the **TRUTH GUARDRAIL LAST** — only *adds* what the final answer is missing:
   the created key line + "Save it now", and the real status of failed steps (⚠)
   It must never pre-empt the composed answer.

### RAG (v4.9.0, new)
`POST /api/v1/ai/docs` (raw bytes with `X-Doc-Title`/`X-Doc-Name` headers, or JSON
`{title, text}`) → extract (unpdf for pdf, TextDecoder otherwise) → `normalizeText`
(**blank lines are load-bearing** — chunkText splits on them) → `chunkText` (~1500
chars, 200 overlap, paragraph-aware) → embed every chunk with bge-m3 → store
`ai_docs` / `ai_doc_chunks` / `ai_doc_vectors` (base64 Float32).
`POST /:id/ask` embeds the question with `EMBED_QUERY_PREFIX`, searches with
**hybrid ranking** (cosine + 0.18 × keyword bonus), refuses honestly below 0.25, and
answers only from the passages it quotes.
Kill switches: `AI_DOCS_ENABLED`, `AI_TOOL_DOCS_ENABLED`, `DEFAULT_EMBED_MODEL`,
`RAG_VECTORIZE` (`off` = D1 cosine only, `shadow` = both with D1 answering, `on` = Vectorize only).
**v4.9.2 bring-up, do not re-learn these:** the `uas-docs` Vectorize index needs
metadata INDEXES for `user_id` and `doc_id` or filters silently return nothing
(`wrangler vectorize create-metadata-index uas-docs --property-name=user_id --type=string`),
and the index is eventually consistent — fresh vectors can take ~1 minute to answer,
which is why shadow mode answers from D1 and the suite's shadow assert polls.

## 3. HTML file status (read before touching the console)

| File | State | Works | Needs |
|---|---|---|---|
| `test-ui/ai.html` | synced to v4.9.1 | agent playground, model dropdown, tools loader, **Documents card** (paste/upload/list/delete/ask, chunk viewer, grounded badge, selected-doc indicator, ask-via-agent bridge, loads on boot), admin quick-buttons | nothing known |
| `test-ui/assets/app.js` | synced | `api()` sends both credentials + refreshes an expired JWT once; `rawBody` opt for uploads | nothing known |
| `test-ui/auth.html` | synced | login/register, biodata card, `me()` explains a 401 instead of dumping JSON | nothing known |
| `test-ui/admin.html` | updated v4.9.1 | user rows carry the computed **admin level** (owner/admin/readonly) from the 4.9.1 merge | nothing known |
| `test-ui/index.html`, `status.html`, `sandbox.html`, `database.html`, `webhooks.html`, `rooms.html`, `profile.html`, `apps.html`, `api-keys.html` | unchanged this round | existing features | — |

**Pages sync is manual and easy to forget.** The console is served from THIS repo's
GitHub Pages (repo `universal-api-server-v4`; the old v3.1 folder no longer exists on
this machine — verified 2026-12-18). After changing any `test-ui/*` file: commit,
push, then tell Temiloluwa to **hard-refresh (Ctrl+Shift+R)** — a cached
`app.js` is the #1 cause of "it still shows the old behaviour".
Pages lag: 15–30 s after push (append `?cb=<epoch>` to bypass).

## 4. Test results

| Suite | What | Result |
|---|---|---|
| `tests/test-rag.mjs` (+ `run-rag.sh`) | v4.9.0 RAG, new | **27 passed / 0 failed** |
| `tests/test-new.mjs` (+ `run-new.sh`) | the v4.8.x surfaces (agent, admin, auth) | **30 passed / 0 failed** (2 new asserts for the 4.9.1 admin-list fix; one run flaked on the Groq spoken tail and passed clean on re-run) |
| `tests/test-v4.mjs` | the full suite (run on tag days only) | 259 asserts; last run 259/3 — three OLD failures, see below |

**The full-suite failures:** the two admin-list failures (#1 `owner account found in
the user list — got undefined` and #2 `a full admin cannot delete an owner → 409
target_is_owner — got 404`) were ONE root cause — the newest-500 window hid both
owners behind the junk tail, so the delete guard got an undefined id — and are
FIXED by 4.9.1's Method B merge, proven green in the focused suite (a full-suite
re-run is still due on the next tag day). The room WebSocket `1006` flake remains:
a *client-side* Node artifact under suite load; the identical member-socket path
passes in isolated probes.

## 5. How to run tests (Temiloluwa's standing rule)

**Never re-run the whole suite after a single feature.** Use the focused runner:
```bash
bash tests/run-rag.sh     # RAG surfaces   (~2 min)
bash tests/run-new.sh     # agent/admin/auth surfaces (~2 min)
bash tests/run-new.sh && bash tests/run-rag.sh   # both
```
Each one deploys a temp build with `TURNSTILE_ENABLED:"false"`, waits for readiness,
runs, then **restores production** (Turnstile back ON). The full `test-v4.mjs`
(~10 min, hits the 200/h register limiter) is for tag days only.

After a temp deploy, always confirm the shield is back:
```bash
curl -s -o /dev/null -w "%{http_code}\n" -X POST \
  "$BASE/api/v1/auth/register" -H 'Content-Type: application/json' \
  -d '{"email":"x@example.com","password":"TestPass-123"}'   # must be 400/403, never 201
```

## 6. Known bugs / rough edges

1. **FIXED in 4.9.1** — `admin.get('/users')` merges the owners (ADMIN_EMAILS) and
   every grant (the `admins` table) into every windowed response; the window query
   was hiding both owners behind ~700 junk rows. The 500-row cap itself is fine now
   that admins are guaranteed present; pagination beyond 500 is still not offered
   (the console is a single-user tool).
2. **Chunker is dumb about tables/lists** — a markdown table or CSV splits mid-row.
   `chunkText` is paragraph-aware only.
3. **Vectors in D1 don't scale** — fine at hundreds of chunks; past that, move
   `searchChunks()` to a Cloudflare **Vectorize** binding (only that function changes).
4. **No re-indexing** — editing a document means delete + re-upload.
5. **PDF is unpdf only** — no OCR, scanned PDFs yield nothing.
6. **Diagnostic probes — cleaned in 4.9.1.** `/_speakprobe` verified gone; the two
   remaining unauthenticated probes (`/_wireprobe` replayed prompts through the
   worker's own Groq key, `/_adminprobe` disclosed admin levels) were removed.
7. **DB hygiene — measured 2026-12-18, NOT yet pruned** (needs Temiloluwa's GO):
   712 users (~706 junk), 798 api_keys, 185 items, and ~65 STALE admin grants in the
   `admins` table from old suite runs — those grants give real admin powers to junk
   `@example.com` accounts until revoked. `wrangler d1 execute --remote` hangs on this
   machine, so pruning goes through the admin API (list → delete) or the D1 console.
8. **`DELETE /api/v1/db/items/:id` has NO ownership check** — any authenticated caller
   can delete any item (verified in `src/routes/database.ts`; the file's own header calls
   items "a shared resource", so it reads as a design choice, not a bug — but it is an
   authorization gap for a multi-tenant store and should be an explicit decision: either
   document it as intentional or add ownership scoping.
9. **The webhook `EVENT_TYPES` whitelist is behind the bus** — 17 subscribable types, but
   the server also publishes `room.message`, `admin.granted`, `ai.request`,
   `ai.quota_exceeded`, `ai.doc_indexed/asked/deleted`, `user.logout_all` and
   `user.password_reset`, none of which can be subscribed (verified in `src/lib/events.ts`).
   New publishers are expected to be added to the whitelist.
10. **`openapi.ts` is behind the routes** — no `rooms` paths (v4.4), no webhook `inbox`
    path (v3.8), no ai-docs/RAG paths (v4.9), and `/ai/chat` still documents a stale model
    default while `ai.ts` actually serves the external model. Fix this BEFORE any SDK
    regeneration work — SDKs generate from this spec.
11. **Two `admin_audit` schemas** — `ai-tools-admin.ts`'s local `audit()` creates the table
    with a different shape (INTEGER id, `actor_user_id`) than `lib/db.ts`'s `writeAudit`
    (TEXT id, actor_id/actor_email/detail). On a fresh DB whichever CREATE runs first wins.
    Worth unifying before it bites.
12. **`PATCH /profile/me` biodata has no per-field length caps** — the zod caps exist only
    on register; db.ts's `updateUserBiodata` coerces/clamps some fields. Tighten or accept.
13. Minor, noted by the deep read: `db.ts` creates `route_limits` twice (harmless duplicate
    CREATE IF NOT EXISTS), and `admin.ts` has a mid-file `import` (works via ESM hoisting,
    refactor hazard).

## 7. Rules for updating this codebase

1. **Read the real contract first.** Open the source file before writing a client.
2. **Assert every anchor in a python script; never write over a source file with
   write_file.** It has silently replaced whole files twice. Use `patch` for small
   edits, a script that asserts each anchor for structural ones, and `git checkout`
   to recover.
3. **`npx tsc --noEmit` before claiming anything.** A worker that does not compile
   deploys as a 1101.
4. **Every feature gets a kill switch** in `wrangler.toml` + `src/types.ts`, and it is
   read at request time, not boot time.
5. **Run the focused suite after each feature**; run the full suite before a tag.
6. **Never reorder the answer pipeline** (section 2) without re-running the agent
   tests — the guardrail position and the composer position are both load-bearing.
7. **No `innerHTML` with untrusted content** — `textContent` / `replaceChildren` / `esc()`.
8. **Secrets never appear in code, commits, summaries or this file.** Temiloluwa sets
   them himself with `npx wrangler secret put <NAME>`.
9. **Delete scratch scripts the moment they have run** (~/AppData/Local/hermes/cache/scratch).
   He has asked twice.
10. **Update `CHANGELOG.md`, bump the tag, and re-sync `test-ui/`** as one atomic step.

## 8. Roadmap

Near term (his list): SDK publish · email verification + 2FA · conversation search &
sharing · usage metering · notifications · teams · social login.
See `UPGRADE_DIRECTIONS.md` for the strategic version.