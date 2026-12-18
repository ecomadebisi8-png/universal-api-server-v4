# UPGRADE DIRECTIONS — UAS v4

Companion to `HANDOFF.md`. Strategic, not tactical: what to build next and why,
in the order I'd do it. Written 2026-12-18, live at v4.9.0.

---

## The one-line thesis

The server's moat is **the agent acting on the caller's own resources with real
grounding**. Everything that deepens that (memory, retrieval quality, verification)
is worth more than anything that widens it (more endpoints). Guard that focus.

---

## Tier 1 — finish what's started (highest value, lowest risk)

### 1.1 Fix the admin user list (small, blocking, embarrassing)
`admin.get('/users')` returns nothing for the owner lookup, which fails two
full-suite asserts. Prune the ~670 rows of `@example.com` test junk first, then
re-read `src/routes/admin.ts` and confirm the query + the 500-row cap. Expect this
to be a 30-minute job, and re-run the full suite after.

### 1.2 Vectorize (the RAG scaling step)
`searchChunks()` in `src/lib/ai-docs.ts` loads every one of the caller's vectors and
scores them in the Worker. Fine at hundreds of chunks. The migration is deliberately
one function:
- `wrangler vectorize create uas-docs --dimensions=1024 --metric=cosine`
- upsert `{id: chunk_id, values: embedding, metadata: {user_id, doc_id, position}}`
- `searchChunks()` becomes a `query()` + a metadata filter; the rest of RAG is untouched
- a shadow-mode flag (`RAG_VECTORIZE=shadow`) to compare D1 vs Vectorize results before
  the cut-over — verification, always.

### 1.3 Re-indexing + document versions
Right now editing a document means delete + re-upload. Add `PATCH /api/v1/ai/docs/:id`
that re-chunks and re-embeds in place, and keep the previous version's chunks for 7 days
(`superseded_at`) so an answer can still cite what it cited.

## Tier 2 — deepen the agent

### 2.1 Conversation memory that's earned, not extracted
Memory auto-extraction is OFF by default (`AI_MEMORY_AUTO_EXTRACT`) and that is
correct. Next step: a `remember_this` tool the user can point at ("remember that my
stadium is Stamford Bridge") so recall is explicit, plus a recall tool. Explicit beats
inferred, and it's the feature Temiloluwa actually asked for.

### 2.2 Streaming answers for the agent
Streaming works for plain chat but not the agent or `/docs/:id/ask` — the multi-step
loop buffers. Worth it: a grounded answer quoting three passages is *long*, and the
silence while it composes is the one rough edge users feel. Needs its own tail that
streams the final speak turn after the tools have run.

### 2.3 Tool-result verification
The truth guardrail catches the *obvious* lies (a failed step claimed as success, a
hidden key). The next level: for numeric answers, re-derive the number from the tool
payload before speaking — the composer already builds them, so this is extracting the
numbers into the guardrail too, not a rewrite.

## Tier 3 — the platform work on his list

Email verification + 2FA (Turnstile already guards registration, Brevo already
delivers) · conversation search + sharing (already has the FTS5 surface from the RAG
work — reuse it) · usage metering (the quota tables already track tokens per key;
surface them) · teams (apps are the natural tenant key) · social login (Google is the
one he has a token for) · SDK publish.

## What I would NOT do

- **A bigger model on the Cloudflare side** — only the LoRA runs there; every attempt
  returns 5007. The smart path is Groq and it works.
- **Native tool-calling** — no tool-capable model on this account. The JSON protocol
  is the honest answer, and the agent loop around it is now solid.
- **A frontend rewrite** — the console works and is synced; deepen it, don't replace it.
- **Multi-region / a bigger D1** — he's a single user with real users; correctness first.

## How to pick the next one

Start with 1.1 (it's blocking a green full suite), then 1.2 (it's the thing that makes
RAG production-honest), then whichever of Tier 2 matches what he asks for. Tag at the
end of each tier, and keep the pattern: one feature, one kill switch, one focused suite run.