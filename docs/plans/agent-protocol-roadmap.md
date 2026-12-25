# NavWebMcp roadmap: the next tiers

**Starting point:** master with PR #21 merged (NavWebMcp 2.0.0: flat `invoke` results,
structured errors, the platform clock, a full-schema `capabilityHash`).

**Goal:** every feature here removes a turn, a retry, a wrong guess, or a risk that an
agent runs into today. Each one is measured the same way PR #21 was.

## Already done on master (not in this plan)

| Original recommendation | Where it landed |
|---|---|
| Rate limits and budgets | Credits, protocol 1.4.0 (`docs/credits.md`): metering, `INSUFFICIENT_CREDITS`, `retryAfterMs`, hints |
| Agent attribution in the audit log | SOC2 audit trail (`docs/management-soc2.md`): actor, agent identity, `requestId` / `callId`, hash chain |
| Agent sessions and revocation | Management layer: per-agent identity, liveness, revocation |
| One execution path | `execute()` (`lib/operations/execute.ts`) |

The per-write `reason` and tokens scoped below the role, the last gaps in those areas,
shipped on Day 8 (2.10.0).

## Upstream MCP (checked 2026-11-30)

The roadmap now follows where MCP itself is going, so we build on its extensions
instead of inventing our own versions of them.

| Upstream | Status | Where it lands here |
|---|---|---|
| Spec **2026-07-28** (stateless; `server/discover`; protocol version in each request's `_meta`) | Current revision | Day 6, shipped in 2.4.0 (`mcp-handler` 2.4, `@modelcontextprotocol/server` 2.4) |
| [Events](https://modelcontextprotocol.io/extensions/events/overview) (`io.modelcontextprotocol/events`, SEP-3415) | SEP Final, extension Beta; not in the TypeScript SDK 2.4 | Day 7 shipped poll delivery (2.9.0); webhook in 3.4.0 (3.x B1), push in 3.5.0 (3.x B2) |
| [Skills over MCP](https://modelcontextprotocol.io/extensions/skills/overview) (`io.modelcontextprotocol/skills`, SEP-2640) | Spec final; the TypeScript SDK 2.4 ships it (`@modelcontextprotocol/server/ext/skills`); host support still being built | Day 7, serves `skills/navwebmcp-agent` |
| Token binding to the client ([#1932](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/1932), now "DPoP Profile for MCP"), agent identity for cloud agents ([#1933](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/1933), now "Workload Identity Federation") | Open SEPs, not merged (re-checked 2026-11-29) | Both are about OAuth access tokens; they land with Day 8b's authorization server. Day 8 binds each token to its agent client (`cid`) |
| Enterprise-Managed Authorization (`io.modelcontextprotocol/enterprise-managed-authorization`) | Stable | Day 8b, option C |
| `mcp-handler` 2.4: `experimental_registerMcpEvents`, `experimental_validateMcpEventDelivery` (noticed 2026-11-30) | Experimental | Checked at 3.x B1 (behind `EVENTS_WEBHOOK_CONTROL=experimental`): it works on our store and worker, but still answers an earlier draft's error codes (`-32015`, `-32011`), and its `events/list` lists webhook only. Ours stays the default |
| [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) (`io.modelcontextprotocol/ui`) | Stable (spec 2026-01-26); hosts: Claude, Claude Desktop, VS Code GitHub Copilot, Microsoft 365 Copilot, Goose, Postman, MCPJam, Archestra.AI | 3.x A |
| [OAuth Client Credentials](https://modelcontextprotocol.io/extensions/auth/oauth-client-credentials) (`io.modelcontextprotocol/oauth-client-credentials`) | Stable (spec 2026-07-28); the TypeScript SDK client ships `ClientCredentialsProvider` and `PrivateKeyJwtProvider` | 3.x C, on Day 8b's authorization server |
| [Tasks](https://modelcontextprotocol.io/extensions/tasks/overview) (`io.modelcontextprotocol/tasks`) | Extension (`ext-tasks`); no host support listed yet | 3.x D |
| File uploads | Prototype | Not relevant to this app |
| Next spec release | March 2027 | Re-check this table then |

**Client support** ([client matrix](https://modelcontextprotocol.io/extensions/client-matrix),
re-checked 2026-11-30):
- **Events:** no listed client polls. ChatGPT supports webhook delivery only and OpenCode
  push only, so no listed host could use the poll-only delivery of 2.9.0. That was the
  main reason for 3.x B: webhook shipped in 3.4.0, push in 3.5.0.
- **Skills:** partial in ChatGPT (import), fast-agent and the MCP Inspector (which can
  verify a served skill). None in Claude (web, Desktop or Code).
- **MCP Apps:** the one extension Claude's hosts support (the Apps overview lists Claude,
  Claude Desktop and several others; the matrix table itself is still blank for them).
- **Tasks, OAuth Client Credentials, Enterprise-Managed Authorization:** no host listed.

Day 7 therefore pays off mostly through other clients, the MCP Inspector and our own
conformance kit, and its tests can't rely on a real host.

## How every day runs

Each day is **one branch and one PR**, cut from the **latest master**, and merged before
the next day starts. PR #21 went wrong by branching from a stale branch, so every day also
ends with a "behind master?" check.

**Definition of done**, the same cycle as PR #21:
1. `git fetch` and confirm the branch is master plus this day's commits only
2. `npm test`, `npm run test:redis`, `npm run type-check`, `npm run build`
3. An end-to-end script over real MCP HTTP and `/api/call` for the day's feature
4. `credits-stress.mjs`: `--quick` on a single instance, plus a two-instance run on Redis
5. `bench.mjs` against master on the same machine, run with `REDIS_URL` unset
6. A `CHANGELOG.md` entry, a protocol version bump, and the matching lines in
   `AGENT_INSTRUCTIONS` and `skills/navwebmcp-agent/SKILL.md` (kept in sync)

**Versioning:** every day is additive, so it's a **2.x MINOR** bump. The one item that
would change confirmation semantics (enforcing confirmation tokens) is opt-in, so it
stays MINOR too. Enforcement became the default in 3.0.0 (PR #47).

## Overview

In the order they ship. Day numbers are the original plan's; 2.3.0 and 2.5.0 went to
unplanned features, and Day 6 moved ahead of Day 3 so confirmation can use MCP elicitation.

| Day | Version | Status | Theme | Main agent win |
|---|---|---|---|---|
| 1 | 2.1.0 | Shipped (PR #24) | Idempotency keys | Safe retries of writes |
| 2 | 2.2.0 | Shipped (PR #26) | Dependent batches | Multi-step flows in one round trip |
| — | 2.3.0 | Shipped (PR #27) | Compact JSON in MCP text blocks (not in the plan) | Fewer tokens per result |
| 6 | 2.4.0 | Shipped (PR #28) | MCP 2026-07-28 upgrade | Current MCP clients connect; unlocks elicitation and Day 7 |
| — | 2.5.0 | Shipped (PR #29) | Slim always-on tools (not in the plan) | Connect cost ~6,600 → ~2,000 tokens |
| 3 | 2.6.0 | Shipped (PR #30) | Confirmation previews, tokens, dry-run, elicitation | Real human-in-the-loop; check a plan before asking |
| 4 | 2.7.0 | Shipped (PR #31) | Optional pagination, filters, field selection | Lists stop eating the context window |
| 5 | 2.8.0 | Shipped (PR #33) | Discovery quality | Find the right operation, and call it right, first time |
| 7 | 2.9.0 | Shipped (PR #34) | Events, skills over MCP, output safety | No polling; the skill comes from the server; prompt-injection-aware output |
| 8 | 2.10.0 | Shipped (PR #35) | Least-privilege agent tokens | Safe to hand an agent a token |
| 8b-1 | 2.11.0 | Shipped (PR #37) | Organisation sign-in: OIDC and SAML, groups → roles and per-operation grants | Companies with an IdP sign in, and their agents act under the organisation's permissions |
| 8b-2 | 2.12.0 | Shipped (PR #38) | Our OAuth authorization server, refresh tokens | MCP clients connect with standard OAuth instead of a pasted token |
| 8b-3 | 2.13.0 | Shipped (PR #39) | Enterprise-Managed Authorization (ID-JAG) | IT decides in the IdP which agents may connect; no per-user consent |
| 9–10a | 2.14.0 | Shipped (PR #40) | `SPEC.md`, JSON Schemas, the conformance kit | The protocol is written down and any server can be checked against it |
| 9–10b | — | Shipped (PR #41; untrusted and search back in `lib/`, PR #45) | npm workspace pipeline and the WebMCP polyfill package | `document.modelContext` in any app |
| 9–10c | — | Shipped (PR #42) | `@navwebmcp/bug-reporter` (browser and server parts) | The bug reporter in any web app |
| 9–10d | — | Dropped (2026-11-30) | Feature intros, UI components, audit, credits, telemetry as packages | — (they stay app code) |
| 9–10e | — | Shipped (PR #56; built in PR #43, reverted in PR #44) | `@navwebmcp/server`, the protocol core | Other apps serve their own operations through NavWebMcp |
| 3.0.0 | 3.0.0 | Shipped (PR #47) | The breaking defaults parked in 2.x: free text wrapped as `{ untrusted }`, confirmation tokens required | Safe by default, without opting in |
| 3.x A | 3.1.0 | Shipped (PR #48) | MCP Apps: views inline in the conversation | The user sees and acts on results in the chat, in the hosts that support it |
| 3.x A2-1 | 3.1.1 | Shipped (PR #50) | Zod 4 everywhere | One Zod in the app and the SDKs; unblocks the Apps SDK |
| 3.x A2-2 | 3.2.0 | Shipped (PR #51) | The full MCP Apps SDK, views built from the site's components | Views look like the site, and get fullscreen, links, follow-up messages and streaming input |
| 3.x A3 | 3.3.0 | Shipped (PR #58) | The server asks for what's missing (`INPUT_REQUIRED`, elicitation forms) | A client calls `book` without knowing the free times; the server asks the user and offers them |
| 3.x B1 | 3.4.0 | Shipped (PR #59) | Events by webhook | ChatGPT (webhook only) can receive our events |
| 3.x B2 | 3.5.0 | Shipped (PR #60) | Events by push (`events/stream`) | OpenCode (push only) can receive our events |
| 3.x A4 | 3.6.0 | Shipped (PR #61) | Elicitation in both modes: "Are you sure?" forms, approval on the site (URL mode) | Money and access changes need the person's own approval on our site, which no client or model can fake |
| 3.x A5 | 3.7.0 | Shipped (PR #63) | Offers: optional fields the server shows the user once (a reservation comment) | The user sees what the site's own form would show, not only what the operation needs |
| — | 3.8.0 | Shipped (PR #64) | Secure input (not in the plan): card details on the site's own page, the server finishes the call and sends `action.completed` | Payments without the card ever reaching the model |
| — | 3.9.0 | Shipped (PR #65) | Public and internal operations, service tokens (not in the plan) | Modules and other services call internal APIs that agents never see |
| — | 3.10.0 | Shipped (PR #66) | A person approves a service's confirmed writes (not in the plan) | A service can ask for a write; its owner decides on the site |
| 3.x C | 3.11.0 | Shipped (PR #67) | OAuth Client Credentials, and services on MCP | Background services get their own short-lived tokens, without a person signing in or an admin copying a token |
| Sec P1 | 3.11.1 | Shipped (PR #68) | Security: deployment posture, demo mode opt-in ([remediation plan](security-remediation.md)) | No published key or demo account works in production |
| Sec P2 | 3.11.2 | PR #69 | Security: identity, sign-in and CSRF | Sign-ins can't be replayed or forged from another site |
| Sec P3 | 3.11.3 | PR #70 | Security: request bounds and amplification | One request can't take the server down |
| Sec P4 | 3.11.4 | PR #71 | Security: shared state (quotas, growth, locking, merge) | One user can't fill or wedge the shared state |
| Sec P5 | 3.12.0 | PR #72 | Security: object-level authorization and deny enforcement | Customers reach only their own records; denies hold everywhere |
| Sec P6 | 3.12.1 | PR #73 | Security: confirmations, approvals and payments | No agent approves for the person; no bill is charged twice |
| Sec P7 | 3.12.2 | PR #74 | Security: fail closed when Redis fails; secrets at rest | An outage never resurrects a revoked credential |
| Sec P8 | 3.12.3 | PR #75 | Security: events and service lifecycle | Subscriptions end with the access that created them |
| Sec P9 | 3.13.0 | PR #76 | Security: untrusted content and agent-facing integrity | People's text reaches agents only as `{ untrusted }` data |
| Sec P10 | 3.13.1 | This PR | Security: audit completeness and integrity | Every refusal is on a trail that can't be cut back unnoticed |
| 3.x D | 3.x | | Tasks: long-running calls | Work longer than the 15-second deadline, and approvals that wait |
| Later | — | | Code mode, second implementation, real-LLM benchmark | Proof the protocol carries the claim |

---

## Day 1: Idempotency keys (2.1.0)

**Problem:** `HANDLER_ERROR` is retryable, but retrying `createReservation`, `issueRefund`
or `book` can do the write twice. `HANDLER_TIMEOUT` is worse: the write may have landed.

**Design**
- Every `permission: "write"` operation accepts an optional `idempotencyKey` (1–128 chars).
  It's injected centrally in `execute()`, not added to 30 schemas by hand. The input
  schema publishes it, so the strict-input rule still holds.
- The key is scoped to (user, operation, key). The record stores a hash of the arguments
  and the full `Result`.
  - Replay with the same arguments: return the stored result with
    `idempotency: { replayed: true }`. The handler doesn't run.
  - Same key, different arguments: `IDEMPOTENCY_CONFLICT`, not retryable.
  - A call still running under that key: `IDEMPOTENCY_IN_PROGRESS`, retryable.
- Storage: shared state (Redis when configured), 24 h TTL. The write and the record go
  under the same mutex `withSharedState` already uses, so two instances can't both run it.
- Credits: a replay is charged the per-request base cost only.
- Manifest: `idempotent: true` on write operations in `describe_tool` and
  `getCapabilities`. MCP annotations gain `idempotentHint: true`, which we can now
  honestly claim.
- Composites: `book` passes `${key}:create` down to `createReservation`, so a retried
  `book` is idempotent end to end.
- The hint for `HANDLER_ERROR` / `HANDLER_TIMEOUT` becomes "Retry with the same
  idempotencyKey".

**Tests:** replay; conflict; two concurrent calls on two instances (Redis, in
`redis-live.test.ts`); TTL expiry; a replay isn't double-charged; `book` retried after a
simulated timeout makes one reservation.

**Measure:** a stress scenario ("retry storm on writes") in which 0 duplicate rows is a
pass.

## Day 2: Dependent batches (2.2.0)

**Problem:** `invoke({ calls })` can't feed one call's output into the next call's input,
so search → create → verify costs a round trip per step unless someone wrote a composite.

**Design**
- In a batch, any argument value can be `{ "$ref": "<index>.<path>" }`. Examples:
  `{"$ref": "0.data.slots[0].id"}`, or `{"$ref": "0.data.slots[?available==true][0].id"}`
  for a small filter subset (to decide in open questions).
- A call that holds a `$ref` waits for the call it refers to. Independent calls still run
  in parallel. A `$ref` may only point to an earlier index, so there are no cycles.
- If the referenced call failed, or the path doesn't resolve, this call isn't run and gets
  `DEPENDENCY_FAILED`, whose `details` name the ref.
- The combination counts toward the existing `FANOUT` limits. Item 1 applies per call:
  each batch item can carry its own `idempotencyKey`.
- `describe_tool` for `invoke` documents the syntax. The skill's "never batch dependent
  calls" rule becomes "use `$ref`".

**Tests:** chains, diamonds, a failed dependency, bad paths, forward refs (rejected),
mixed read and write ordering, plus a fan-out limit check.

**Measure:** a new `bench.mjs` lane, "A-invoke-chained": the booking flow as one
dependent batch, against today's 3 calls. Expected: one round trip, with token savings
close to the `book` composite.

## Day 3: Confirmation previews, tokens and dry-run (2.6.0)

**Problem:** the confirmation gate only proves the agent read the schema; the agent can
send `confirm: true` on its own. There's also no way to check a write before asking the
user.

**Design**
- Destructive operations get an optional `preview(input, ctx)` next to `handler`. It says
  what will change: the refund amount, the reservation being cancelled, the fee.
  Composites build theirs from their steps.
- A call without `confirm` now returns `CONFIRMATION_REQUIRED` with:
  - `confirmation.preview`: what the action would do, in data and one sentence
  - `confirmation.token`: an HMAC over (actor, operation, arguments hash, expiry). It
    expires after 5 minutes and works once.
- `confirm: true` keeps working. Passing `confirmationToken` instead proves the
  arguments haven't changed since the user saw the preview. If they changed:
  `CONFIRMATION_STALE`.
- **Opt-in enforcement:** with `REQUIRE_CONFIRMATION_TOKEN=true`, a bare `confirm: true`
  is refused (`CONFIRMATION_REQUIRED`, plus the preview and a token).
- **MCP elicitation:** when the client advertises the elicitation capability, the server
  asks the user directly with the preview text and confirms on their answer. On
  2026-07-28 this is a multi round-trip request: the server answers the call with an
  `InputRequiredResult` carrying `elicitation/create` and a signed `requestState` (our
  confirmation token), and the client re-sends the call with the user's answer. Nothing
  is held open, so it works on serverless. The SDK v2 that Day 6 moved to exports the
  pieces (`inputRequired`, `createRequestStateCodec`); Day 3 is the first to use them. This is the
  only path where the server knows a person approved, and it's audited as
  `approvedBy: "user-elicitation"`.
- **WebMCP:** the existing dialog in `app/providers.tsx` shows the preview text.
- **`dryRun: true`** on any write runs validation, RBAC, credits admission and `preview`,
  never the handler, and returns `{ dryRun: true, preview }`. It's charged at read cost.

**Tests:** token binding (other arguments, other user, expired, reused); elicitation with
a fake client in the in-memory MCP transport; dry-run never mutates (check the store
snapshot before and after); audit records how each approval was given.

**Measure:** e2e checks for each of the 6 destructive operations, and a stress scenario in
which tokens are forged or replayed.

## Day 4: Pagination, filters and field selection (2.7.0)

**Problem:** `listAllReservations`, `listPayments`, `searchTasks` and the others return
everything. Response size costs credits and context. Only one admin operation has a
`limit` today.

**Design (as built)**
- **Optional, by decision:** a call without the new fields gets the full list, exactly as
  before, so 2.7.0 is a MINOR bump. (The first draft defaulted `limit` to 25.)
- An operation opts in with `list: { key, id, defaultLimit? }`; `defineOperation`
  publishes `limit` (1–200), `cursor` and `fields`, and `execute()` pages the handler's
  full result after the output check (`lib/operations/paging.ts`). 17 operations.
- `cursor` is signed with the confirmation key (`p1.` prefix) and bound to the user, the
  agent client, the operation and the other arguments. It records the last item's id
  and its position, so the next page starts right after that item even if the list
  changed; it also remembers the page size.
- `fields` is a projection on the item properties (the id is always kept). In the
  published schema item properties become optional; handlers are still checked against
  the complete item.
- Output keeps each list's own key (no rename to `items`, which would break callers);
  `count` / `total` stays the count before paging, and `nextCursor` is added.
- No generic `filter` object: each operation keeps its own declared filter fields, and
  the missing ones were added (`status` / `from` / `to` on `listAllReservations`,
  `status` on `listReservations`). This keeps each list tool's schema small.
- `getCreditLedgers` keeps its default of 50; `queryAudit` keeps its own `beforeSeq`
  paging.
- `capabilityHash` changes for those operations (expected and intended).

**Tests:** cursor round-trips (every page = the full list), tampered, foreign and
mismatched cursors (`INVALID_INPUT`), items added or removed between pages, projections
pass the output check, unknown `fields` rejected, a paged case per operation in the
output-contract test, and MCP's own output check on a projected page.

**Measure:** response tokens for the list operations at the current seed size and at
10× seed size.

| Operation (items at 10×) | Full | `fields` | `limit: 25` | `limit: 25` + `fields` |
|---|---|---|---|---|
| `searchTasks` (50) | 2,735 | 1,197 | 1,431 | 662 |
| `searchGuests` (50) | 1,690 | 977 | 908 | 552 |
| `listAllReservations` (30) | 1,030 | 455 | 929 | 447 |
| `listCommunications` (20) | 1,179 | 387 | 1,179 | 387 |

At seed size (2–5 items) `limit` changes nothing and `fields` saves 40–65 %. The cost:
each list op's `describe_tool` grows by about 330–400 B (all 17 stay under the 4 KB
credit size unit, pinned by a test); calls that don't use the fields are unchanged.

## Day 5: Discovery quality (2.8.0)

**Problem:** `search` only matches path globs, but agents think in intents ("refund a
guest"). Agents also get arguments wrong on the first try, which costs a turn.

**Design (as built)**
- **Ranked search:** `search({ query, limit? })` runs BM25F (`lib/search/rank.ts`, no
  dependency, client-safe) over each operation's name (camelCase split), title, tags,
  description and module, weighted in that order, with light stemming. Results carry
  `score` and `matchedOn`; role-scoped like the rest of discovery. `pattern` keeps
  working; exactly one of the two is required. This covers PRD §7.7.
- Every business operation got `tags` with the words people use for its task
  ("money back", "no-show", "comp"): most of the gain came from this vocabulary, not the
  algorithm.
- **`describe_tool` gains** (`lib/operations/guides.ts`, one line each): `sideEffects`
  (required on every write), `preconditions`, `nextSteps` (`"operation: what to pass"`,
  e.g. `searchAvailability` → `"createReservation: slots[].id as slotId"`) and
  `compensatedBy`. The schemas drop the redundant `$schema` key.
- **Examples, opt-in:** `describe_tool({ name, examples: true })` adds one valid call and its
  data. They are recorded from the output-contract cases (`npm run gen:examples` writes
  `lib/operations/examples.json`, arrays cut to one item), so every operation has one and
  each is a real call. Opt-in because an example roughly doubles the reply, and
  `describe_tool(book)` would cross the 4 KB credit size unit.

**Tests:** 34 intent queries (`tests/fixtures/intent-queries.json`) scored in CI with a
floor and against glob; 18 held-out queries, written after tuning and never tuned on;
every write has `sideEffects`; every operation a guide names exists; every operation has
an example that validates against both schemas.

**Measure**

| Set | Ranked top-1 | Ranked top-3 | Glob top-1 | Glob top-3 |
|---|---|---|---|---|
| Tuned (34 queries; untuned BM25: 59 % / 76 %) | 97 % | 100 % | 32 % | 56 % |
| Held out (18 queries) | 39 % | 67 % | 22 % | 33 % |

The held-out row is the honest one. Word matching can't connect "what does the guest
like to eat" to preferences or "the check for table 5" to the bill: that gap is what an
embedding re-rank would close (open question 3). Cost: the connect cost grows from 2,003
to 2,088 tokens (budget 2,200); `describe_tool` replies are about 50 B smaller (no
`$schema`), and the guides add a line or two.

## Day 6: MCP 2026-07-28 upgrade (2.4.0, shipped first)

**Problem:** our MCP surface speaks the handshake-based revisions (`2025-11-25` and
earlier). Current clients speak 2026-07-28, and both Events and Skills over MCP require
it. This is a dependency migration, not a NavWebMcp feature, so it gets its own day and
its own PR before anything is built on top of it.

**Design**
- Move from `@modelcontextprotocol/sdk` 1.26 and `mcp-handler` 1.1 to `mcp-handler` 2.x,
  which now depends on the split `@modelcontextprotocol/server` 2.x package (2.4.0 at the
  time of writing). Start the day by reading both changelogs; the import paths and the
  handler API change.
- Serve **both** generations: 2026-07-28 requests (protocol version in `_meta`,
  `server/discover`) and handshake clients through the spec's backward-compatibility
  rules. Dropping the handshake path would cut off today's clients.
- `server/discover` returns what `initialize` returns today: `serverInfo.version`
  (the NavWebMcp semver), `AGENT_INSTRUCTIONS` and the capabilities. Agents still use
  `getContext` + `getCapabilities` for the platform clock and the manifest.
- Statelessness: confirm that nothing in our MCP layer depends on a session.
  `load_tools` is already per user in shared state, so it should carry over; the test
  proves it.
- Credits, `requestId` / `callId`, auth and the body-size limits keep working on both
  paths. The e2e and stress scripts run against both.

**Versioning:** if no NavWebMcp surface changes (manifest, meta-ops, envelope, error
codes), this is a **PATCH**. If `server/discover` adds anything of ours, it's MINOR.

**As shipped (2.4.0, MINOR):** natively called tools now answer bad arguments with
NavWebMcp's `INVALID_INPUT` instead of the SDK's text line, which is observable.
Two findings for later days:
- The SDK v2 only converts **Zod 4** schemas itself. We stay on Zod 3 and hand it our own
  JSON Schemas through `fromJsonSchema`, so `tools/list` now publishes exactly what
  `describe_tool` does. A Zod 4 migration is optional, not needed. *(It shipped anyway, in 3.1.1: 3.x A2-1.)*
- `fromJsonSchema` compiles a validator immediately, and a server is built per request.
  Each operation's SDK schemas are therefore built once per process; doing it per
  request cut throughput about ninefold in the S13 soak.

**Tests:** the existing MCP suites on both protocol generations; an unsupported version
gets `UnsupportedProtocolVersionError` listing ours; `tools/list` matches across the two
paths; a promoted tool shows up on a later request without any session state.

**Measure:** `bench.mjs` and `credits-stress.mjs` before and after, to show no cost or
latency regression from the migration.

## Day 7: Events, skills over MCP and output safety (2.9.0)

Builds on Day 6. Both extensions are advertised in `server/discover`; nothing changes for
a client that doesn't use them.

**Design (as built)**
- **Events** (`io.modelcontextprotocol/events`), poll delivery only. The SDK has no Events
  support yet, so `events/list` and `events/poll` are custom request handlers
  (`lib/adapters/mcp-events.ts`); `events/stream` and `events/subscribe` answer `-32601`.
  - Four event types (`lib/events/types.ts`): `reservation.created`,
    `reservation.cancelled`, `table.status_changed` (occupancy or cleaning) and
    `task.assigned`, each with an `inputSchema` of optional filters and a minimal
    `payloadSchema`. This covers PRD §7.5.
  - **Emitted by `execute()`** after a write succeeds (`lib/events/sources.ts`), so a
    person's click, the in-page agent, MCP and a composite's nested calls all emit, and dry
    runs, failures and idempotent replays don't. A cancel captures the reservation before
    the handler removes it.
  - **Log:** one Redis stream per type when `REDIS_URL` is set (XADD trims past the
    retention; the stream id is the position), an in-process log otherwise.
  - **Cursor:** HMAC'd, bound to the caller, the event type and a hash of the arguments.
    It holds the last position shown and the time the client had seen the whole log up
    to, so a client that keeps polling a quiet log never truncates, and one that stopped
    for longer than the retention (or its `maxAgeMs`) gets `truncated: true` and resumes
    from the oldest event kept.
  - **Retention: 3 days** (`EVENTS_RETENTION_SECONDS`, open question 7), at most 10,000
    events per type.
  - RBAC at subscribe time and on every poll: the role must still allow the type, and a
    customer only receives reservations it owns. A revoked token is refused at the door.
  - A poll is charged like a read, and the route's out-of-credits gate answers it with
    `-32025` (`ResourceExhausted`).
- **Skills over MCP** through the SDK's own `SkillsExtension`: `skills/list`, `skills/get`
  and `resources/read` on `skill://navwebmcp-agent/SKILL.md`. The bytes are compiled in
  (`lib/skills/files.generated.ts`, `npm run gen:skills`, line endings normalised);
  `tests/unit/skills.test.ts` fails when they and `skills/` disagree, and the manifest is
  computed from the served bytes. `AGENT_INSTRUCTIONS` keeps its full rules: no Claude host
  loads skills over MCP yet.
- **Field-level untrusted content, opt-in in 2.x.** `UntrustedText()` (`lib/untrusted.ts`)
  marks `specialNotes`, `body` and `note`. A connection with `?untrusted=wrap` (or the
  `X-NavWebMcp-Untrusted` header) gets them as `{ "untrusted": "..." }` in
  `structuredContent` and the text block, and the wrapped schema in `tools/list` and
  `describe_tool`; `invoke` wraps relayed results by each called operation's schema.
  Opt-in because it changes the field's type (wrapping became the default in 3.0.0);
  `/api/call` and the UI always get strings. Event payloads are always wrapped.
- **`load_tools` / `unload_tools` return `loaded`**, the promoted set, inline. Returning
  the loaded tools' input schemas too was tried and dropped: it added 350 to 1,500 tokens
  into each `load_tools` result in the benchmark's native lanes, repeating what the host
  already receives in `tools/list`.

**Tests:** `tests/unit/events.test.ts` (from now, resume, `maxEvents`/`hasMore`, filters,
RBAC at delivery, role lost, cursor binding and tampering, `truncated` past retention and
`maxAgeMs`, a quiet log never truncating, what emits and what doesn't, payloads against
their schemas), `tests/unit/mcp-extensions.test.ts` (both extensions over the SDK, error
codes, wrapping on a `wrap` connection including `invoke`, `load_tools`),
`tests/unit/untrusted.test.ts` (every field described as untrusted is marked; `/api/call`
stays plain), `tests/unit/skills.test.ts`, and a Redis-live case (a write read back from
the stream by another "instance"). e2e: 26 new checks over real MCP HTTP, including a UI
write reaching an agent as an event. Not tested against the MCP Inspector: its Skills
support is partial and it has no Events support.

**Measure** (`scripts/events-measure.mjs`, seed data, 10 quiet polls before each new
reservation, 3 changes):

| Waiting by | Calls per change | Tokens read per change | Credits per change |
|---|---|---|---|
| `events/poll` | 11 | 72 | 22 |
| re-reading `listAllReservations` | 11 | 6,858 | 22 |

The credits are equal because the seed list is still under the 4 KB size unit; the list
loop's tokens (and, past 4 KB, its credits) grow with the number of reservations, the
poll's don't. Connect cost: 2,088 → 2,096 tokens.

## Day 8: Least-privilege agent tokens (2.10.0)

**Problem:** an agent token carries the user's whole role for 8 hours.

**Design (as built)**
- **Minting:** `POST /api/agent-clients { label, scope?, expiresIn? }` and a *Connect an
  agent with less access* card on the Agent tab (read only or read and write, all modules
  or some, a lifetime of 15 minutes, 1 hour or 8 hours, calls per hour, and for an admin
  the largest refund), with the user's restricted tokens listed and revocable there. The
  scope:
  - `permissions: ["read"]`
  - `modules: ["reservation.*"]` (`reservation` means the same: the module and everything
    under it)
  - `operations: [...]`; with `modules`, an operation in either list is allowed
  - `limits: { maxRefundAmount, maxCallsPerHour }`
  - `expiresIn`: 15 minutes to 8 hours. A scope only shortens a token, never extends it.
  A scope may only narrow the role: an unknown entry, or one the role can't call, is
  `INVALID_INPUT`. Admins mint for themselves through the same API; minting for another
  user is left to Day 8b's IdP flows.
- **Signed into the token** (`lib/auth-tokens.ts`): a 7th payload field (base64url JSON)
  and an exact expiry, so every instance enforces it without a lookup. Tokens without a
  scope keep the 6-field form, so every token issued before still verifies. The client
  record stores the scope and expiry for display and audit.
- **`execute()`** checks the scope right after RBAC (`lib/scope.ts`), at every depth:
  `ctx.scope` is inherited by nested calls, so `invoke` and composites are held to it.
  A refusal is `FORBIDDEN` with `details: [{ path: "scope.permissions" | "scope.modules" |
  "scope.operations" | "scope" }]`. The always-on tools stay callable.
- **Limits:** `issueRefund` refuses over `maxRefundAmount` in its preview and on the
  write. `maxCallsPerHour` is a clock-hour counter per agent client (`lib/call-limit`,
  Redis `INCR` when configured, the in-process count otherwise); one `invoke` batch is one
  call; past it, the new `RATE_LIMITED` (retryable). Roadmap said `FORBIDDEN` for every
  refusal; a rate limit clears by itself, so it gets its own retryable code.
- **Discovery** (`visibleOps`, `explore`, `search`, `describe_tool`, `load_tools`,
  `UNKNOWN_TOOL` suggestions, MCP `tools/list`) applies the scope, so `capabilityHash`
  follows; `getCapabilities` also returns the `scope`. A read-only token's OAuth scopes
  (MCP `AuthInfo`) drop `booking:write`.
- **Events** obey the scope at subscribe time and on every poll: an event type belongs to
  modules (`reservation`; `housekeeping` and `frontoffice`; `tasks`) and is offered when
  the token can use an operation in one of them.
- **Per-write `reason`** (optional, ≤ 200 chars) on every write that runs on the server,
  stored in the audit trail. Writes with their own `reason` input keep it as the audit
  reason; the writes a composite makes record the composite's. To make room for it, the
  `lastModifiedBy` schema no longer repeats `createdBy`'s field descriptions: `describe_tool`
  of a write returning a record got smaller (book 1,011 → 974 tokens).
- **Refresh tokens: moved to Day 8b.** Revoking an agent client already takes effect on
  its next request (checked on every call), and clients set up with a static header can't
  refresh. Refresh belongs with the OAuth authorization server and IdP of Day 8b.

**Tests:** `tests/unit/scope.test.ts`: the token round trip, an 8-hour cap, old tokens
unchanged, a tampered scope rejected; each scope dimension in `execute()`, a scope never
widening the role, `invoke` and a composite held to it; discovery (`getCapabilities` with
its own hash and `scope`, `explore`, `search`, `describe_tool`, `load_tools`); refund limit
in preview and write; `RATE_LIMITED` per client with batches counted once; events at list,
subscribe and poll; `reason` in the audit trail, an op's own reason, a composite's, the
200-character cap and idempotent retries; minting, validation and revocation through
`/api/agent-clients`; and `tools/list` over the SDK. e2e: scoped tokens over real MCP HTTP.

**Measure:** a token scoped to reading reservations gets a `getCapabilities` of 636 tokens
against 2,774 for the full admin manifest, and `explore("*")` of 2,448 against 6,067.
Connect cost unchanged (2,096 tokens); `AGENT_INSTRUCTIONS` +57 tokens.

## Day 8b: Organisation sign-in, SSO and an IdP (2.11.0)

**Split into three PRs** (agreed 2026-11-30):
- **8b-1, 2.11.0 (shipped, PR #37):** `AUTH_MODE`, OIDC and SAML sign-in, the principal resolver
  with roles *and* per-operation grants and denies, both permission sources,
  deprovisioning, option A (the card issues tokens for SSO users), `getContext`, audit.
  Tested with an in-process mock and a real Keycloak in Docker.
- **8b-2, 2.12.0 (shipped, PR #38):** option B, our own OAuth 2.1 authorization server, as built:
  - Metadata (RFC 8414, RFC 9728 also path-suffixed), Client ID Metadata Documents (SSRF
    guarded) and Dynamic Client Registration (deprecated, kept), PKCE S256 only, exact
    redirect URIs (loopback any port), RFC 8707 `resource`, RFC 9207 `iss`, RFC 7009
    revocation.
  - A consent screen with the restricted-token choices; the scope it produces goes into
    the access token, which is our usual agent token for 1 h (configurable). Each OAuth
    connection is an agent client of kind `oauth`, revocable on the Agent tab.
  - Refresh tokens optional (on by default), 30 days unused (configurable), hashed,
    rotated, reuse revokes the connection; revocation of the connection or its session,
    and an SSO user's lost access, end refresh.
  - Not built: `insufficient_scope` HTTP challenges (a scope refusal stays an in-band
    `FORBIDDEN` the model reads), DPoP (SEP-1932 still open, re-checked 2026-11-30;
    the MCP SDK client already has a `dpop()` hook), pinning the CIMD fetch to the
    resolved address (a DNS-rebinding gap between the check and the fetch).
  - Tested with the MCP SDK client's own OAuth flow in e2e.
- **8b-3, 2.13.0 (shipped, PR #39):** option C, Enterprise-Managed Authorization, as built:
  - The JWT bearer grant (RFC 7523) with an ID-JAG (draft-ietf-oauth-identity-assertion-authz-grant,
    revision 06 of 2026-10-31) at our token endpoint; advertised in AS metadata
    (`authorization_grant_profiles_supported`) and `server/discover`.
  - Trusted issuers: the sign-in IdP by default, more in `EMA_TRUSTED_ISSUERS`. Every
    §4.4.1 check; confidential clients only (decided: the draft's SHOULD); each ID-JAG
    once, at most 15 minutes of life; no refresh token (the draft's SHOULD NOT).
  - Account linking by subject, then email on first contact; role and grants from
    `lib/access` as for sign-in. One agent client per client and person, on the Agent tab.
  - Not built: DPoP-bound ID-JAGs (`jwt-dpop`, `cnf`; SEP-1932 still open, re-checked
    2026-11-30), `private_key_jwt` client authentication, SAML-NameID `sub_id`,
    multi-tenant resolution beyond one configured `tenant`. SEP-1933 (workload identity)
    also still open.
  - Tested: unit (a mock IdP), and `test:idp` against Keycloak with a token exchange
    service in the script (Keycloak 26.4 doesn't issue ID-JAGs; 26.7 only accepts them).
  - OAuth Client Credentials stays 3.x C (decided: not in PR #39).

**As built in 2.11.0** (where it differs from the design below):
- Groups map to the three roles **and** to per-operation `grant` / `deny` lists
  (`IDP_PERMISSION_MAP`); a deny always wins, and the always-on tools can't be denied.
  This is the `Principal` of `docs/authorization-implementation-guide.md` reduced to
  what an IdP sends: no per-user overrides or field restrictions, no Access page.
- `principalRefusal()` in `lib/scope.ts` replaced the role check at every RBAC point;
  the built-in users have no principal, so `local` is unchanged.
- SAML: the IdP's POST is cross-site, so the round trip rides in a signed RelayState;
  each assertion is used once (Redis `SET NX`); InResponseTo isn't stored.
- SCIM is not in: a person is deprovisioned when the permissions platform reports them
  gone (or, with the claims source, has no mapped group at their next sign-in).
- The in-page UI still shows tabs by role; an operation granted beyond the role is
  reachable by agents and `/api/call`, not yet by a tab.
- **Measured:** with a permissions platform on loopback, resolving a person costs p50
  0.7 ms / p95 1.6 ms uncached and 0.02 ms cached; a real platform adds its own round
  trip once per person per cache period. A permission removed in the platform stops an
  agent within `IDP_PERMISSIONS_CACHE_SECONDS` (60 s by default; 0 makes it immediate at
  one platform call per request). With the claims source it stops at the person's next
  sign-in. e2e against Keycloak: 21 checks, OIDC and SAML.

**Problem:** an organisation signs its people in through its own identity provider (OIDC
or SAML), and decides what each person may do in its own user-management platform.
Also carries Day 8's refresh tokens: short access tokens and a refresh token the
management layer can revoke, issued by the authorization server below, with DPoP
(SEP-1932) and workload identity (SEP-1933) re-checked at the start of the day. Today
the app only knows its own users and passwords, and one role per user. Agreed: after
Day 8, since it builds on Day 8's token scopes.

**Principle:** the protocol is identity-agnostic. Everything after sign-in (`execute()`,
RBAC, discovery, confirmation, credits, audit) runs on a resolved principal and never asks
how the user signed in. This day changes how that principal is built and how an agent
gets a token, not the tools, results or error codes.

**Two modes, one setting**
- `AUTH_MODE=local` (default): a "regular" platform without an IdP. Users, passwords and
  roles live in the app, exactly as today. Nothing changes for these deployments.
- `AUTH_MODE=idp`: people sign in with SSO. Settings: `IDP_ISSUER`, `IDP_CLIENT_ID`,
  `IDP_CLIENT_SECRET`, and where permissions come from:
  - `IDP_PERMISSIONS_SOURCE=claims` (default): roles or permissions are read from claims
    in the IdP token (`IDP_ROLES_CLAIM`, default `groups`), mapped to app roles by
    `IDP_ROLE_MAP` (e.g. `{"hotel-front-desk":"support","hotel-managers":"admin"}`). Simple,
    no extra dependency; only as fresh as the IdP token.
  - `IDP_PERMISSIONS_SOURCE=platform`: the server asks the organisation's user-management
    platform (`IDP_PERMISSIONS_URL`) for the person's roles and permissions, with a short
    cache (`IDP_PERMISSIONS_CACHE_SECONDS`, default 60). Fresh; adds a dependency and some
    latency. If the platform is down: refuse with `UNAUTHENTICATED` (retryable), never
    fall back to wider access.

**Design**
- **A pluggable principal resolver** (`lib/access/`, the `Principal` and `authorize()`
  design in `docs/authorization-implementation-guide.md`, built here if not before): `local`
  reads the app's user store; `idp` maps the IdP identity (issuer, subject, email, groups)
  through the chosen source. `authorize()` replaces `roleSatisfies` at its call sites.
- **Agent tokens carry identity, not permissions.** The principal is re-resolved per
  request (cached as above), so access removed in the organisation's platform takes
  effect within the cache time, not when the token expires. A user deprovisioned in the
  IdP (SCIM, or a failed IdP session check) has their agent tokens revoked.
- **What an agent can call** = the principal's permissions ∩ the token's scope (Day 8).
  Discovery shows exactly that, and `capabilityHash` is per permission set, not per role:
  two people with the same role can see different tools. Agents already refresh on a
  changed hash, so no client change.
- **How an agent gets a token**, all three supported:
  - **A. The "Connect an AI Agent" card:** the person signs in with SSO in the app; the
    card issues an app token for the resolved principal. Works in both modes.
  - **B. Standard MCP OAuth:** `.well-known/oauth-protected-resource` names the app's
    authorization server, which hands sign-in to the IdP (PKCE, consent screen).
  - **C. Enterprise-Managed Authorization** (stable MCP extension): the organisation's
    IdP issues an identity assertion for an approved MCP client, and the server exchanges
    it for an access token. No per-user consent; IT decides in the IdP which agents may
    connect. Re-read the extension and the IETF identity-assertion grant draft at the
    start of the day.
- **`getContext`** returns the effective roles or permissions and the sign-in mode
  (`local` / `idp`), not just one role name.
- **Audit:** every event records the IdP issuer, subject and the groups or permissions in
  force at the time, so a SOC 2 review ties each agent action to the organisation's
  identity. `local` events are unchanged.
- **Errors:** no new codes. An expired IdP session or an unreachable permissions platform
  is `UNAUTHENTICATED` (sign in again / retry); a missing permission is `FORBIDDEN`.
- **MINOR bump:** `local` is the default and behaves exactly as before.

**Tests:** both modes on the same suite (local stays green unchanged); claim mapping
(unknown group → no access, several groups → union); the platform source with a fake
platform (cache hit, permission removed takes effect after the cache, platform down →
`UNAUTHENTICATED`, never wider access); token scope ∩ permissions in `execute()` and in
discovery; `capabilityHash` differs for two users with different permissions; options A,
B and C against a mock IdP; deprovisioning revokes agent tokens; a refresh after the
client is revoked fails; audit carries the IdP identity.

**Measure:** the latency the platform source adds per call (cold and cached), and how long
a removed permission takes to stop an agent, against the cache setting.

## Days 9–10: Make it a protocol, not just this app

**Done (2026-11-30).** Shipped in three PRs: (a) 2.14.0, `SPEC.md`, the JSON Schemas and the
conformance kit; (b) the workspace pipeline and the first packages; (c) the bug reporter.
The rest of the original plan, (d) intros and UI components, and audit, credits and
telemetry as packages, is **dropped**: they stay app code. (e) `@navwebmcp/server` was built
(PR #43) and reverted (PR #44) while nothing outside this repo needed it; it is back now
that other apps will use it (see "As built in 9–10e" below). Packages don't bump the protocol. Publishing:
**workspace only** (decided 2026-11-30); the packages stay publish-ready, and are handed to
other developers as `npm pack` tarballs until a registry is chosen.

**What is a package now:** `@navwebmcp/server`, `@navwebmcp/webmcp-polyfill`,
`@navwebmcp/bug-reporter` and `@navwebmcp/bug-reporter-server`, under `packages/`. Everything
else is in `lib/`.

**As built in 2.14.0 (shipped, PR #40):**
- `spec/SPEC.md` with numbered rules; `spec/schemas/` generated from the Zod schemas
  (`npm run gen:spec`, a test fails on drift) and served at `/spec/`; `getCapabilities.spec`.
- `packages/conformance` (`navwebmcp-conformance`, unscoped so `npx navwebmcp-conformance`
  works; since moved to `lib/conformance/`, run with `npm run conformance`), 34 checks mapped to rules in the spec's Appendix B, Ajv for the schemas. The root
  `package.json` gained `workspaces: ["packages/*"]`.
- The kit is app-agnostic: write, idempotency and paging checks need the operation named
  (`--write-op`, `--list-op`), since a generic kit can't know which writes are safe.
- Not yet: checks for confirmation, scoped tokens, OAuth, events and skills; they need
  either a second token or app knowledge. The e2e scripts still cover them here.

**As built in 9–10b (shipped, PR #41):**
- `packages/webmcp-polyfill`, `packages/untrusted`, `packages/search` as `@navwebmcp/*` 0.1.0:
  TypeScript compiled by `tsc` to ESM with types (`dist/`, source maps, `src/` shipped for
  them), a README, `examples/run.mjs`, their own tests and vitest config, MIT. `zod` is a
  peer dependency of `untrusted`; the other two have no dependencies.
- The ranker's field weights are now the caller's (`buildIndex(docs, weights)`); the app
  passes NavWebMcp's (name 3, title 2.5, tags 2, description 1, module 0.75), so ranking is
  unchanged. The generic halves of the untrusted and tokenizer tests moved with the code.
- The root builds the packages before `build`, `test` and `type-check`
  (`npm run build:packages`); Vercel's `npm run build` does the same. The app imports them by
  name through the workspace.
- `npm run check:packages` (also a unit test) keeps the rules: no app imports, only the
  intended files in `npm pack`, ESM with types, README and example, and a gzip budget for
  browser code (polyfill 2.4 kB of 3.5, untrusted 2.2 of 3, search 1.9 of 2.5).
- Changesets (`.changeset/`, `npm run changeset`, `npm run version-packages`); no publish
  workflow.
- Checked: the three packed tarballs installed into an empty Next.js 15 app, server
  rendering (search, untrusted) and a client component (the polyfill) in a real browser.

**Moved back to `lib/` (decided 2026-11-30):** `untrusted`, `search` and the conformance kit
are app code again: `lib/untrusted.ts`, `lib/search/rank.ts` and `lib/conformance/`
(`npm run conformance -- <url> --token …`), with their tests in `tests/unit/`. The ranker keeps
the caller's field weights. Only `webmcp-polyfill` and the two bug-reporter packages stay in
`packages/`.

**As built in 9–10e (PR #56; PR #43's design, redone on 3.2.0):**
- In the package: the result and error types, the schema helpers, `defineOperation` and the
  operation types, the registry, `execute()` with paging, `$ref` and fan-out, roles and token
  scope, the capability manifest and hash, the module tree and its ranked search, the twelve
  always-on operations (`alwaysOnOperations()`), `UntrustedText`, and every port `execute()`
  reaches. Entry points: `.` (client-safe, since the registry also runs in the browser),
  `./mcp` (`registerMcpTools`, `withMcpAuthRole`, MCP Apps; Node) and `./webmcp` (`AgentBridge`).
- What used to come from the app is configuration or a hook, as in PR #43: `configure({ roles,
  platform, modules, guides, examples, locale, timezone, user })`; a role ladder (default
  customer < support < admin), narrowed through `NavWebMcpRegister`; `registerMcpTools(server,
  { afterCall, onClient })`; `installCallLog()` for the activity feed.
- New since PR #43:
  - `untrusted` and `search` are inside the package, not packages of their own (PR #45).
  - Zod 4 only (peer `^4.0.0`): the core relies on `z.toJSONSchema` and `_zod.def`.
  - MCP Apps: host detection, `_meta.ui`, `show_dashboard` and `review_action` are in
    `./mcp`; the views stay in the app, which passes them to `installApps({ views, viewOfOp,
    appActions, dashboardView, reviewView })` (`lib/apps/views.ts`). Without it, an Apps host
    gets the same tools as any client. `@modelcontextprotocol/ext-apps` is an optional peer.
  - Shared-state health: `execute()` refuses writes while the host's probe
    (`installDegradedProbe`) says the store is unreachable; no probe, nothing refused.
- Stays in the app: the hospitality operations, module list, guides and examples; the Redis
  stores behind the ports; credit policy and ledgers; the audit store; telemetry; sign-in and
  OAuth; `/api/call`; the Events and Skills extensions; the Apps views.
- The spec correction from PR #43 is back: the JSON Schemas accept any role name (§ 1.2), with
  no version bump (CHANGELOG, 2.14.0).
- Checked: every published schema byte for byte (`tools/list` per role, both untrusted modes,
  Apps hosts and others; `describe_tool` for every operation; `getCapabilities`;
  `events/list`; `explore`; the Apps resources; `/api/call`), and every role's
  `capabilityHash`, the same before and after; the home page's first-load JS unchanged
  (242 kB). Full suite, e2e on both MCP eras, conformance 34/34 on both, the Apps harness,
  Redis, IdP, credits stress and bench as on master. The packed tarball installed into an
  empty Next.js app with its own roles.

**As built in 9–10c (shipped, PR #42):**
- `@navwebmcp/bug-reporter` (browser): the capture, inspector, scenario recorder, rrweb
  replay, video, screenshot and the React UI. Entry points: `.` (capture and helpers),
  `./react` (`<BugReporter>` and the dialog), `./player` (the replay player, which imports
  rrweb-player's CSS) and `./schema` (the report format, the repro builder and provenance
  helpers, safe on the server). `react` and `zod` are peer dependencies; rrweb,
  rrweb-player and html-to-image are dependencies. Its code is 26.7 kB gzipped (budget 30);
  rrweb and the player load only when used.
- `@navwebmcp/bug-reporter-server`: `createBugReportHandler({ authorize, store, attachments,
  sinks, uploadTokens | secret })`, Web-standard `Request → Response` handlers, plus a
  `handle()` catch-all. `ReportStore` and `AttachmentStore` interfaces with in-memory
  defaults and `redisAttachmentStore({ client })`; `hmacUploadTokens`; `jiraSink(config?)`.
  The transport-free `submitBugReport` / `addAttachment` / `finalizeBugReport` take the
  same deps.
- What used to couple to the app is now passed in: `useBridge` became `<BugReporter
  enabled getContext>`; the session check, `lib/auth-tokens` and Redis became `authorize`,
  `uploadTokens` and the stores; the `/api/call` and `/api/audit` URLs became
  `installCapture({ operationUrl, ignoreUrls })`, with NavWebMcp's `/api/call` the default.
  The UI carries its own inline styles instead of the app's `.card` and `.badge` classes.
- The app's adapter is `lib/bugreport/server.ts` (shared-state report store, Redis keys,
  the app's token signing, sinks store, Jira, chat stub) and `lib/bugreport/handler.ts` (the
  session auth); the three routes call the handler. The capture and scenario tests moved
  into the browser package; the submit, Jira and ops tests stay in the app.
- Checked: both packed tarballs installed into an empty Next.js 15 app, with the server
  half mounted from its README; in a real browser, an element report and a recorded
  scenario reached the in-memory store with provenance, logs, screenshots and the replay.

## 3.x: MCP extensions we don't support yet

Four official extensions from the [client matrix](https://modelcontextprotocol.io/extensions/client-matrix)
that 2.x doesn't cover. Planned for the 3.x line, after Days 9–10, so they're built on the
spec. Each is additive and opt-in (the client declares the extension in
its per-request capabilities), so after 3.0.0 each can ship as a 3.x MINOR. The 3.0.0
release (PR #47) carried the breaking defaults parked in 2.x: wrapping people's free
text as `{ untrusted }` by default, and requiring confirmation tokens by default.

Re-read each extension's spec at the start of its day: they change faster than the core.

### 3.x A: MCP Apps (`io.modelcontextprotocol/ui`)

**Today:** our `ui_*` operations drive the app's own page in the user's browser tab.
Nothing renders inside the conversation; the agent describes results in text.

**Design**
- A few operations get a view: their tool description carries `_meta.ui.resourceUri`,
  pointing to a `ui://` resource, an HTML page served through `resources/read`.
  Candidates: availability (pick a slot), a booking confirmation card, a reservation list,
  and the confirmation preview of a destructive call (the user approves in the view).
- The view runs in the host's sandboxed iframe and talks to it over the Apps postMessage
  JSON-RPC dialect (`ui/initialize`, `tools/call`, …). Every tool call it makes goes
  through the host and then `execute()`, so RBAC, token scopes, credits, confirmation and
  audit apply as for any other call. The view gets no session cookie and no token.
- `_meta.ui.csp` lists no external origins: views are self-contained bundles.
- Hosts without Apps support get the same text and `structuredContent` as today.

**Decided (2026-11-30):**
- **Order:** 3.0.0 (the breaking defaults) ships first, as its own PR; MCP Apps follows as 3.1.0.
- **Discovery:** when the client declares `io.modelcontextprotocol/ui`, the operations with a
  view are listed as native tools with `_meta.ui.resourceUri`. Other clients keep exactly
  today's always-on set, so their connect cost doesn't change.
- **First views:** availability (pick a slot, then book it through `tools/call`), the booking
  confirmation, the reservation list, and a generic dashboard / report view that renders an
  operation's result (figures, a table or a chart) for the read operations that suit one.
- **No `@modelcontextprotocol/ext-apps` dependency on the server:** it needs Zod 4 and this
  app is on Zod 3. The `_meta.ui` fields and the `ui://` resources are plain MCP, and the views
  speak the postMessage dialect themselves. *Superseded by 3.x A2 (2026-11-30): move to
  Zod 4, then adopt the SDK.*

**As built in 3.1.0 (PR #48):**
- `lib/apps/`: host detection (`hosts.ts`; the 2026-07-28 envelope per request, a 2025
  `initialize` remembered per token in shared state), the tool `_meta` and `show_dashboard`
  (`register.ts`), and three views in plain JavaScript (`views/`, compiled by
  `npm run gen:apps`). No `@modelcontextprotocol/ext-apps` dependency on the server.
- Views: availability (book with a click, name from `getContext`, an `idempotencyKey` per
  attempt), reservations (cancel shows the server's preview, then sends the token), and a
  report view that renders any read result by its shape (figures, tables, single-series bar
  charts with a table each) plus `show_dashboard`'s panels.
- `book` and `cancelReservation` are app-only on Apps hosts; the model keeps `invoke`.
- Checked: unit tests over the SDK (listing, scope, resources, audit, confirmation,
  dashboard), and every view in a browser host built on the official `AppBridge`
  (ext-apps 2.0.4), over both MCP eras, light and dark. Not yet: Claude Desktop itself.

**Tests:** each view's resource is served and matches its tool; a call from a view is
audited like any other; a scoped token's view can't reach past the scope. Manual check in
Claude Desktop.

### 3.x A2: Zod 4 and the full MCP Apps SDK

**Today:** the app is on Zod 3 (`zod` 3.25, plus `zod-to-json-schema`), while
`@modelcontextprotocol/server` 2.4 and `mcp-handler` 2.4 already depend on Zod 4, so two
Zods ship side by side. `@modelcontextprotocol/ext-apps` (2.0.4) needs Zod 4 as a peer, so
3.1.0's views use a hand-written runtime (`lib/apps/views/runtime.js`), their own CSS, and
none of the site's components. They render inline only.

**Decided (2026-11-30):** move the app to Zod 4, then adopt the full Apps SDK on the server
and in the views. Two PRs, in this order: the migration changes no behaviour, so it's
reviewed on its own.

#### A2-1: Zod 4 (3.1.1, PATCH)

- **Dependency:** `zod` ^4 (matching the SDKs' range, so npm dedupes to one copy); drop
  `zod-to-json-schema`.
- **`lib/schema.ts`:** `toJsonSchema` uses Zod 4's built-in `z.toJSONSchema`, with options
  that keep today's output: draft-07, no `$ref` (repeated sub-schemas inlined), input-side
  schemas. `inputObject` becomes `z.strictObject`, `outputObject(open)` becomes
  `z.looseObject`.
- **Zod internals:** two files read Zod 3's private `_def`:
  - `lib/untrusted.ts` marks free-text fields on `_def` and walks schemas by `typeName`
    (`ZodEffects` and others). In Zod 4 the marker moves to schema metadata (a registry or
    `.meta()`), and the walk uses `_zod.def` / `def.type`. `ZodEffects` no longer exists:
    refinements stay on the schema, transforms become pipes.
  - `lib/operations/paging.ts` checks `instanceof z.ZodArray` / `ZodObject`; still works
    but gets re-checked.
- **API changes across the operations** (about 100 files import Zod): `z.record` needs a key
  schema, `message` becomes `error` in custom errors, `ZodError.errors` becomes `.issues`,
  and the default error messages change wording. `INVALID_INPUT` keeps `details[].path`;
  the messages are allowed to change, and the tests that match them are updated.
- **The wire must not change:** before the migration, snapshot every published schema
  (`tools/list`, `describe_tool`, `getCapabilities`, WebMCP) and the `capabilityHash` per
  role. After it, the snapshots must match. Any unavoidable difference is listed in the PR,
  the hash changes once, and `spec/schemas` and the conformance kit are updated with it.
- **Browser bundle:** `lib/agentbridge.ts` runs in the browser and imports the schemas;
  compare its size before and after (Zod 4 should be smaller).

**Tests:** the full suite, the schema snapshots, `npm run conformance`, e2e over both MCP
eras, `bench.mjs` (schema conversion runs on every `tools/list`).

**As built in 3.1.1 (PR #50):**
- One Zod (4.6) in the tree; `zod-to-json-schema` is gone. The bug-reporter packages accept
  Zod 3 or 4 (peer `^3.23.0 || ^4.0.0`).
- `toJsonSchema` (`lib/schema.ts`) keeps the Zod 3 form with a small `override`: closed
  objects (`additionalProperties: false`), loose ones `true`, no safe-integer bounds on
  `.int()`, `format` without its regex, records without `propertyNames`, keys of
  `z.unknown()` not required, discriminated unions as `anyOf`, nullables with checks as
  `anyOf`, and `default` / `description` last.
- The untrusted marker stays on the def (`_zod.def`), which Zod 4's checks and
  `.describe()` copy; `wrappedSchema` rebuilds with `z.core.clone(…, { parent: true })`, so
  descriptions survive.
- `issueDetails` (`lib/result.ts`) keeps "Required" for a missing field, and a union's real
  reason instead of Zod 4's bare "Invalid input". Other messages use Zod 4's wording, so the
  protocol is a PATCH (3.1.1), not "no change".
- Measured: every published schema identical (a field-by-field diff of `tools/list` for each
  role, both untrusted modes, Apps hosts and others; `describe_tool`; `getCapabilities`;
  `events/list`; the WebMCP tools and UI `stateSchema`s); `capabilityHash` unchanged for every
  role. Converting every operation's schemas takes ~19 ms (was ~5 ms), once per process
  since the results are cached; input validation is about twice as fast. The home page's
  first-load JS is 242 kB (was 231 kB): Zod 4's classic API is larger in the browser.
  `zod/mini` on the browser side could win that back; not done here.

#### A2-2: The full MCP Apps SDK (3.2.0)

- **Server:** register the views and the tools that open them with the SDK's server helpers
  (`@modelcontextprotocol/ext-apps/server`) instead of the hand-written `_meta` in
  `lib/apps/register.ts`. Keep our own host detection (`lib/apps/hosts.ts`) unless the SDK
  covers a 2025-era `initialize` remembered per token; keep `show_dashboard`.
- **Views:** rebuilt on the SDK's `App` (`@modelcontextprotocol/ext-apps`, or its React
  bindings) instead of `runtime.js`, in React with the site's own components (`components/ui`,
  Tailwind), so a view looks like the site. The host's theme variables map onto the site's
  CSS tokens, with the site's light and dark themes as the fallback.
- **Build:** `npm run gen:apps` becomes a Vite build that inlines each view into one HTML
  document (single-file), still served as a `ui://` resource with no `csp` domains and no
  external requests. The drift check stays. **Budget:** each view's document stays under
  an agreed size (measure it in the PR; React plus the components is the main cost).
- **New capabilities**, now that the SDK handles the protocol:
  - **Display modes:** the dashboard and reports can go fullscreen where the host allows it.
  - **Streaming input:** the view shows a skeleton from the partial tool input while the
    model is still writing it.
  - **Links:** "Open in NavWebMcp" opens the matching page of the site (the host asks the user).
  - **Follow-ups:** after a booking, the view can send a message into the conversation
    ("Booked res_… for Friday"), besides updating the model context as today.
  - **A generic confirmation view:** any operation's `CONFIRMATION_REQUIRED` preview shown
    as a card the user approves in the chat, beyond cancelling a reservation.
  - Re-read the SDK's API and the spec at the start of the day: names and the host features
    each one needs change between releases.
- **Security model unchanged:** every click is still a `tools/call` through the host and
  `execute()`. React escapes text; a lint rule bans `dangerouslySetInnerHTML` in views.
- **The test host:** move the AppBridge harness and its Playwright driver into the repo
  (`tests/apps-host/`), so the views are checked in CI over both MCP eras, light and dark.

**Tests:** the 3.1.0 apps tests unchanged (listing, scope, resources, audit, confirmation,
dashboard); the harness checks for each new capability; the size budget; a manual check in
Claude Desktop and claude.ai.

**Decided (2026-11-30):** React views, run on **Preact compat**. Measured on the
availability view: 426 kB (120 kB gzipped) with React, 252 kB (68 kB) with Preact compat,
against ~30 kB for 3.1.0's plain views. The SDK itself is ~230 kB of that (it bundles the
MCP client and Zod). Budget: 300 kB per view.

**As built in 3.2.0 (PR #51):**
- **The site's look:** its colours, radii and primitives moved into custom properties
  (`app/base.css`, imported by the app and the views; the site renders as before).
  `AvailabilityList` and `ReservationList` use them instead of inline colours, and the views
  use those components directly. `lib/apps/views/theme.css` maps the tokens onto the host's
  style variables, with dark values of its own.
- **Views** (`lib/apps/views/*.tsx`): availability, reservations, report (and the
  dashboard) and a new **confirm** view, on the SDK's `useApp`, `useHostStyles` and
  `applyDocumentTheme` (`shared.tsx`). Each has Open in NavWebMcp (`openLink`, to the origin
  the server writes into the view), Full screen (`requestDisplayMode`, where offered), and
  a placeholder from the partial tool input. After a booking, Ask Claude about it posts a
  message (`sendMessage`), on the user's click.
- **`review_action`** (new, Apps hosts only): a write that requires confirmation, run as a
  dry run (checks and preview, never the handler), shown in the confirm view. The token is
  in the result's `_meta` for the view, not in what the model reads; Approve runs the write
  through `invoke` with it.
- **Server:** `registerAppTool` and `registerAppResource` from the SDK for every tool with
  a view and every view (they add the legacy flat key), the SDK's constants and
  `getUiCapability`. Our per-token memory of a 2025 `initialize` stays: the SDK doesn't cover it.
- **Build:** `npm run gen:apps` runs Vite (React plugin, Preact compat aliases,
  single-file) per view. `lib/apps/views.manifest.json` records each view's sources (hashed),
  the bundled packages' versions, its size and the budget; `--check` re-hashes without
  building.
- **Test host in the repo** (`tests/apps-host/`, `npm run test:apps`): 30 checks in
  Chromium against a running server, over both MCP eras and both themes. There's no CI
  workflow in this repo, so it runs by hand, like `scripts/e2e.mjs`.
- **Not yet:** Claude Desktop or claude.ai itself.

### 3.x A3: The server asks for what's missing (3.3.0)

**Today:** a business operation such as `book` runs only with every field. A client that
doesn't know the free times has to find them first (`explore`, `describe_tool`,
`searchAvailability`) and the agent instructions tell it to do that dance.

**Decided (2026-12-17):**
- An operation names the fields the server may ask for (`asks`). Called without them, it
  answers `INPUT_REQUIRED` with everything it can ask now, all at once, and choices worked
  out from its own reads. A field whose choices depend on another answer (the time on the
  date and party size) comes in the next round.
- The user is asked directly where the client supports MCP elicitation (a form per round,
  the stateless `input_required` round trip confirmation already uses); otherwise the
  agent relays the questions.
- A generic mechanism in `@navwebmcp/server`, applied to `book` first.

**As built in 3.3.0 (PR #58):**
- `asks: { field: { prompt, dependsOn?, options?(known, ctx) } }` on `defineOperation`
  (`packages/server/src/asks.ts`). The asked fields are published as optional, with a
  note in their description; `describe_tool` lists them in `asks`.
- `execute()` checks after role, scope, rate and credit admission, and after the strict
  parse: a present-but-invalid field, or a missing field it doesn't ask for, is still
  `INVALID_INPUT`. An asking round runs no handler, claims no idempotency key, mints no
  token, is charged at read weight (`missingAsks` in the credits policy), and is audited
  as `INPUT_REQUIRED`.
- MCP (2026-07-28 clients that declare elicitation): one form per round, choices as a titled enum; `requestState` carries
  the known arguments (unsigned: they are only what the caller could send, and `execute()`
  validates them again); works through `invoke({ name, args })` and natively. Declining
  is `INPUT_DECLINED`. Batches, 2025-era clients and clients without elicitation get `INPUT_REQUIRED`.
- `book` asks for `date`, `partySize` and `name`, then offers the free times
  (`searchAvailability`). No free time that day stays `NO_AVAILABILITY`, with a hint to
  ask for another date. `name` has no choices: a choice list would rule out every other
  name.
- Spec § 9.4, 5.6.3 and 8.1; conformance check `input.gather` (`--gather-op`); the agent
  instructions and skill (§ 9a).

**Later:** `seatGuest` and `hostVipGuest`; a non-binding suggested value for a field
(the caller's own name for `name`), which forms can show as a default.

### 3.x B1: Events by webhook (3.4.0)

**Decided (2026-12-17):**
- Webhooks first (3.4.0), push next (3.5.0), as two PRs.
- No new vendor: the event log is the queue; the deployment is on Vercel Hobby, so retries
  are driven by requests, with a daily Cron as the sweep.
- Our own control handlers; the store and endpoint check follow `mcp-handler`'s
  experimental interfaces, and a switch runs its helper instead, on the same contract tests.

**As built in 3.4.0 (PR #59):**
- `lib/events/webhooks/`: `store.ts` (one record per subscription, Redis or memory,
  secrets sealed with AES-GCM, `prepare`/`upsert`/`remove` fenced like the helper's
  contract), `verify.ts` (the challenge, cached a day per user and URL), `sign.ts`
  (Standard Webhooks; the reference vector is a test), `deliver.ts` (the drain: read the log
  past the watermark, re-authorise, POST, back off, the safe watermark, a lease per
  subscription), `handlers.ts`, `experimental.ts`.
- `lib/net/guarded-fetch.ts`: the check runs in the connection's own DNS lookup, so the
  socket uses the address that was checked. OAuth client metadata uses it too now.
- Triggers: after an event is appended, on every MCP request (`drainDue(3)`), and the daily
  Cron. `listWebhookSubscriptions` for admins.
- The experimental helper, compared on the contract suite: works on our store, endpoint
  check and worker; differs in error codes and in its `events/list` (registered before
  ours, so ours wins).
- Not checked: ChatGPT itself (needs a public deployment).

### 3.x B2: Events push (`events/stream`, 3.5.0)

**As built (PR #60)**
- `events/stream` (`lib/events/stream.ts`): `active` first, then `event` notifications with
  the cursor after each, and `heartbeat` with a cursor after `heartbeatMs` of quiet (5–30 s,
  30 s by default). The same log, filters, RBAC and cursors as `events/poll`
  (`readFrom` and `startPoint` in `lib/events/poll.ts`), so the two modes resume each other.
- Checked with a spike first: the SDK's stateless handler streams `ctx.mcpReq.notify`
  messages live on the POST's SSE response on both eras, and a client abort fires
  `ctx.mcpReq.signal`.
- Vercel: the server ends a stream after 50 s (`maxDuration` stays 60) and the client
  resumes. Same-instance appends wake a stream at once (`lib/events/wake.ts`); other
  instances' events are found by reading Redis every 5 s (chosen over 2 s to keep Redis
  reads low).
- Re-authorised every 5 s with the webhook worker's check, now shared
  (`lib/events/access.ts`); `terminated` on revocation.
- The route sends `events/stream` past the response gate and the shared-state lock, with
  its own slots (5 per agent client per instance, 200 per instance). Charged once at open.
- `mcp-handler`'s experimental helper has no push, so there is one control path.
- Not checked: OpenCode itself.

### 3.x A4: Elicitation in both modes (3.6.0)

MCP elicitation has a form mode and a URL mode (2025-11-25; `client/elicitation` in
2026-07-28). Form mode was used for confirmations (2.6.0) and missing input (3.3.0). An
answer given through the client can be faked by the client or the model acting for it;
an approval the signed-in person gives on our own page can't.

**As built (PR #61)**
- `approval: "client" | "site"` on confirmed writes. Cancel and delete: `client`, an "Are
  you sure?" form. Money and access: `site`.
- `site` writes record an approval (`@navwebmcp/server` `installApprovals`; Redis in the
  app, `lib/approvals/store.ts`) and give its page, `/approve/<id>`. URL-mode clients are
  sent there by URL elicitation, and the retried call waits up to 20 s; others get
  `approvalUrl` in `CONFIRMATION_REQUIRED`. The token runs the write only once approved.
- The page (`app/approve/[id]`) and `POST /api/approvals/<id>`: the same user, once, in
  time, same origin; audited.
- Modes read from the client (`{}` = form only; a URL-only client never gets a form).
  Forms: `mode: "form"`, date pickers, `default` on asks (`book` offers the user's name),
  multi-select.
- Not checked: a real host's URL consent UI.

### 3.x A5: Offers, optional fields shown to the user (3.7.0)

**Decided (2026-12-22):** `asks` covers what an operation needs; a person on the site
also sees its optional boxes (a comment), an agent doesn't unless the user raises them.
- **Always offer once:** an agent's call that leaves out an offered field gets one round,
  even when it is otherwise complete; with missing asked fields, the same round.
- **Name:** `offers`, next to `asks` (`suggest` stays the pre-filled default).
- **First use:** a reservation `comment`, on `book`, `createReservation`, the record and the UI.

**As built (this PR)**
- `offers: { field: { prompt, suggest? } }` on `defineOperation` (`packages/server/src/asks.ts`,
  `installOffers`): the field must be optional and not asked; `offersShown` is published and
  stripped before the handler; `describe_tool` lists `offers`.
- `execute()`: after the strict parse, with the asks check; only for `actor.type === "agent"`,
  at the top level or under `invoke` (`meta.dispatches`), never under a composite, never for a
  `dryRun`. `input.offer` and `offersShown: true` in `known`. Credits: read weight
  (`missingOffers` in the policy).
- MCP: offered fields join the form, not required; an empty answer is left out.
- Reservation `comment` (`{ untrusted }` in results), the booking form, both reservation lists,
  and the availability view (sends `offersShown: true`).
- Cost: `describe_tool(book)` kept at 4,079 B (inside one 4 KB unit) by shortening the asks
  note and `book`'s descriptions. A complete agent `book` takes one more round.
- Not checked: a real host.

### 3.x C: OAuth Client Credentials (`io.modelcontextprotocol/oauth-client-credentials`)

**Shipped in 3.11.0.** Built on 3.9.0's service identity rather than a new principal: a
service client (`POST /api/admin/service-clients`) gets `svc.` tokens through
`grant_type=client_credentials`, authenticating by JWT assertion (`private_key_jwt`) or a
rotatable secret, and the MCP endpoint accepts them (the service's public operations only).
SEP-1933 (workload identity federation) is still to re-check.

**Today:** every token belongs to a person who signed in. A background service (a
scheduled job, a CI pipeline, another backend) has no way in without a person's token.

**Design**
- Builds on Day 8b's authorization server. An admin registers a service client with a
  Day 8 scope, and its public key for JWT assertions or a generated secret. The client
  calls `POST /token` with `grant_type=client_credentials` and `resource=<MCP URL>`, and
  gets a short-lived access token for that scope. JWT bearer assertions (RFC 7523) are
  the recommended method; a client secret is shown once and can be rotated.
- The principal is the service client, not a user: the audit trail records it as such,
  `getContext` says so, and operations that only make sense for a person (listing "my"
  reservations, say) are refused.
- Advertised in `server/discover`. Re-check SEP-1933 (workload identity federation),
  which covers the same "no person present" case with platform-issued identities.

**Tests:** both credential methods; a call outside the client's scope refused; a revoked
service client refused on its next call; the audit trail records the service identity.

### 3.x D: Tasks (`io.modelcontextprotocol/tasks`)

**Today:** every call must finish within 15 seconds (`OP_DEADLINE_MS`); a slow one gets
`HANDLER_TIMEOUT`. Confirmation waits for the user across two requests, through
elicitation or a confirmation token.

**Design**
- For a client that declares the extension, a call the server expects to be long returns
  a `CreateTaskResult` (`taskId`, status, `ttlMs`, `pollIntervalMs`) instead of blocking.
  `tasks/get` returns the status and, at the end, the result or error; `tasks/cancel` is
  cooperative. A client that didn't declare the extension gets today's behaviour.
- The task is stored before the answer is sent (Redis when configured), and runs after the
  response (`waitUntil`, or a queue on serverless), keyed like idempotency records so a
  retry finds the same task.
- Candidates: large `invoke` batches, `verifyAuditChain` over a long trail, exports, and
  confirmation itself: a destructive call becomes a task in `input_required`, and the
  user's answer arrives through `tasks/update`.
- Credits are reserved when the task is created and settled when it ends.

**Tests:** a long call returns a task and its result later; a client without the
extension blocks as before; cancel, TTL expiry, and a restarted instance still serving
`tasks/get`; confirmation through `input_required`.

## Later (not scheduled yet)

- **Code mode:** generate a typed TypeScript API from the registry, and let an agent send
  a short sandboxed script that calls several operations. Costed through credits.
- **A second implementation:** in another stack (Python or .NET), validated by the
  conformance kit.
- **Real-LLM benchmark:** task success, turns and tokens for real model agents with and
  without these features, alongside `bench.mjs`'s scripted lanes.

## Open questions for you

1. **Confirmation enforcement:** answered. Opt-in in 2.x (`REQUIRE_CONFIRMATION_TOKEN`),
   shipped in 2.6.0.
2. **`$ref` syntax:** plain paths only, or the small filter subset
   (`[?available==true]`)?
3. **Ranked search:** BM25 shipped in 2.8.0. Embeddings still open: on held-out queries
   BM25 finds the right operation in the top 3 67 % of the time; a re-rank would need a
   model call or a bundled model.
4. **Handshake clients:** keep serving the pre-2026-07-28 handshake after Day 6
   (planned), and if so, for how long?
5. **Second implementation:** which stack, if any?
6. **Order:** answered. Day 6 went before Day 3, so confirmation is built once, on the
   new SDK, with elicitation.
7. **Events retention:** answered. 3 days, so an agent that was off over a weekend can
   resume (`EVENTS_RETENTION_SECONDS`), capped at 10,000 events per type. Shipped in 2.9.0.
8. **Enterprise-Managed Authorization:** answered. Part of Day 8b (option C), after Day 8.
9. **Where an IdP user's permissions come from:** answered. A server setting
   (`IDP_PERMISSIONS_SOURCE`); the default is claims in the IdP token. Platforms without
   an IdP keep the built-in users (`AUTH_MODE=local`, the default).
10. **3.x order:** A (MCP Apps), A2 (Zod 4 and the full Apps SDK), A3 (asking for missing
    input), B1 and B2 (webhook and push events) and A4 (elicitation in both modes) have
    shipped, through 3.6.0; A5 (offers) is 3.7.0. C (OAuth Client Credentials) is 3.11.0.
    Left: D (Tasks). Change it?
11. **Webhook delivery queue (3.x B):** answered (2026-12-17). No queue product: the event
    log in Redis is the queue. The first attempt runs after the write (`after` /
    `waitUntil`), retries on later requests, and a daily Vercel Cron (Hobby) sweeps the rest.
12. **npm scope and registry:** for now, neither: workspace only, and other developers get
    `npm pack` tarballs. Still open for later: `@navwebmcp/*` on the public npm registry, or
    private (GitHub Packages)?
