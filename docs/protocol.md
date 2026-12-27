# NavWebMcp protocol guide

How an agent talks to a NavWebMcp server: connect, discover, call, recover from errors. This is the protocol at **3.6.0** (`packages/server/src/protocol.ts`). The normative rules are in [`spec/SPEC.md`](../spec/SPEC.md); this guide explains them. What changed in each version is in [`CHANGELOG.md`](../CHANGELOG.md), and the consumer-side rules an agent should follow are in the [agent skill](../skills/navwebmcp-agent/SKILL.md).

```
WebMCP          W3C Web Machine Learning CG draft standard (document.modelContext)
  └ NavWebMcp   this protocol: progressive tool disclosure, RBAC, composite operations,
                structured errors, idempotent writes, dependent batches, credits
      └ AgentBridge   this repo's reference implementation
```

Related guides: [credits](credits.md) (flow control), [UI components](ui-components-guide.md) (operating what the user sees), [operations reference](operations.md) (every operation), [WebMCP alignment](webmcp-alignment.md) (where we follow or depart from the draft).

- [1. The core idea](#1-the-core-idea)
- [2. One registry, two surfaces](#2-one-registry-two-surfaces)
- [3. Connect and preflight](#3-connect-and-preflight)
- [4. Discover](#4-discover)
- [5. Execute](#5-execute)
- [6. Compact text results (≥ 2.3.0)](#6-compact-text-results--230)
- [6a. Text people wrote: `{ untrusted }` (≥ 2.9.0)](#6a-text-people-wrote--untrusted---290)
- [6b. Events (≥ 2.9.0)](#6b-events--290)
- [6c. The agent skill over MCP (≥ 2.9.0)](#6c-the-agent-skill-over-mcp--290)
- [7. RBAC and confirmation gates](#7-rbac-and-confirmation-gates)
- [8. Errors](#8-errors)
- [9. Versioning](#9-versioning)
- [10. WebMCP standard and polyfill](#10-webmcp-standard-and-polyfill)
- [11. The agent skill](#11-the-agent-skill)

## 1. The core idea

Every existing approach makes the **agent** orchestrate multiple calls:

```
Agent → searchAvailability()   →  parse slot list, extract slotId
Agent → createReservation()    →  parse result, decide to validate
Agent → getReservation()       →  finally confirm success
```

Three round-trips. Three reasoning gaps. Growing context. The agent must understand your domain well enough to sequence the calls correctly — that knowledge lives in the prompt, re-processed on every call, and can hallucinate.

**AgentBridge flips this.** Business logic lives in the frontend as a composite function registered into `document.modelContext`. The agent calls one tool and gets a validated result:

```
Agent → book({ date, time, partySize, name })  →  { reservation, validated: true }
```

One call. Zero reasoning gaps. The orchestration runs invisibly — in the browser (session-cookie auth) or in-process on the server (bearer token auth).

### A composite call, step by step

```mermaid
sequenceDiagram
    participant Agent
    participant Surface as Browser page / MCP server
    participant API as Backend API

    Agent->>Surface: book({ date, time, partySize, name })
    Surface->>API: searchAvailability({ date, partySize })
    API-->>Surface: { slots: [...] }
    Note over Surface: pick slot matching time
    Surface->>API: createReservation({ slotId, name, partySize })
    API-->>Surface: { reservation }
    par Validate in parallel
        Surface->>API: getReservation({ reservationId })
        Surface->>API: searchAvailability({ date, partySize })
    end
    API-->>Surface: reservation exists, slot gone → consistent
    Surface-->>Agent: { reservation, validated: true }
```

The agent sees none of steps 1–3. Source: `lib/core/book.ts`. `seatGuest` (`lib/core/seatGuest.ts`) and `hostVipGuest` (`lib/core/hostVipGuest.ts`) follow the same pattern for front-desk seating and a 7-step CRM+front-desk chain, respectively.

**When the post-condition check disagrees.** The check runs right after a write that succeeded. On a multi-instance deploy it can land on a server instance that hasn't seen that write yet, so a failed check usually means a stale read, not a failed write. The composites therefore only act when the write itself is genuinely missing:

| Composite | Write not visible afterwards | Secondary check disagrees |
|---|---|---|
| `book` | Reservation missing → cancels it (harmless if absent) and returns `VALIDATION_FAILED` | Slot still shows open → success with `validated: false` |
| `seatGuest` | Status not `checked-in` → `VALIDATION_FAILED`, no rollback | Table not yet shown occupied → success with `validated: false` |
| `hostVipGuest` | Status not `checked-in` → `VALIDATION_FAILED` before any points are awarded, no rollback | — |

`seatGuest` and `hostVipGuest` never "undo" with `checkOutGuest`. Checking out bills the visit and frees the table, which is the wrong outcome for a guest who really was seated.

## 2. One registry, two surfaces

```mermaid
flowchart TD
    REG["lib/operations/\nOperation registry\n(61 business ops + 8 meta + 4 ui_*)"]

    REG -->|lib/adapters/mcp.ts| MCP["MCP Streamable HTTP\napp/api/[transport]/\nBearer token · 8h TTL"]
    REG -->|lib/adapters/webmcp.ts| WEB["In-page WebMCP\ndocument.modelContext\nSession cookie"]

    MCP --> EXT["External agents\nClaude Code · Claude Desktop\nMCP Inspector"]
    WEB --> BRW["Browser agents\nin-page JS · console"]

    subgraph book_surfaces["book() — same orchestration, different caller injection"]
        OP["lib/core/book.ts\nbookOrchestration(input, call)"]
        OP -->|makeDispatch(ctx)\nin-process handlers| MCP
        OP -->|serverCall → fetch('/api/call')\nbrowser HTTP| WEB
    end
```

Both surfaces expose `book()`, `seatGuest()`, and `hostVipGuest()` (the latter two gated to `support`/`admin`). The only difference is the `call` function injected into the `lib/core/*.ts` orchestration:

| Surface | `call` implementation | Auth |
|---|---|---|
| In-page WebMCP | `serverCall` → `fetch("/api/call")` | Session cookie |
| MCP Streamable HTTP | `makeDispatch(ctx)` → handler in-process | Bearer token |

The same 61 business operations are exposed over both surfaces simultaneously. Adding an operation to `lib/operations/` and registering it in `lib/operations/index.ts` makes it automatically available on both the MCP HTTP endpoint and `document.modelContext` — with full RBAC, audit logging, and progressive disclosure on both. Each operation's `inputSchema` and `outputSchema` are published on both surfaces too: as MCP `inputSchema`/`outputSchema` (with `structuredContent` on results), and as the WebMCP `ModelContextTool` members of the same names. Where we follow or depart from the WebMCP draft is tracked in [webmcp-alignment.md](webmcp-alignment.md).

## 3. Connect and preflight

**Two MCP generations, one endpoint (≥ 2.4.0).** `/api/mcp` speaks the 2026-07-28 revision (stateless: the protocol version and client info travel in each request's `_meta`, and `server/discover` returns the server's identity, capabilities and instructions) and serves 2025-era clients that open with `initialize` through the SDK's stateless fallback. Tools, schemas and results are the same on both. A version the server doesn't speak gets `UnsupportedProtocolVersionError`, listing the supported ones. `serverInfo.version` is the NavWebMcp semver either way.

When an agent connects to the MCP HTTP endpoint, `tools/list` returns **only the always-on tools**: the 8 below, plus the 4 `ui_*` tools for operating on-screen components (since 1.3.0; see the [UI components guide](ui-components-guide.md)):

| Tool | Role | What it returns |
|---|---|---|
| `getContext` | **Preflight** | Who the user is and what day it is: `{ user: { id, displayName }, role, now, today, timezone, locale, authenticated, page, credits? }` |
| `getCapabilities` | **Preflight** | What their role allows: `{ protocolVersion, capabilityHash, count, tools: [{ name, title, permission, roles, requiresConfirmation, idempotent?, credits }], spec }` (`spec: { version, path }`, the spec it conforms to, ≥ 2.14.0) |
| `explore` | Discovery | Module tree navigation by dot-path |
| `search` | Discovery | Find operations by Linux-style glob |
| `describe_tool` | Discovery | Full input and output JSON Schema for named operation(s) |
| `invoke` | Execution | Call any operation, single or batch (with `$ref` between calls), without loading |
| `load_tools` | Session | Promote operations to native MCP tools for this session; returns the promoted set (`loaded`, ≥ 2.9.0) |
| `unload_tools` | Session | Remove promoted tools from `tools/list`; returns what is still loaded (≥ 2.9.0) |

**The agent should call `getContext` and `getCapabilities` in parallel immediately after connecting.** This is the preflight:

- `getContext` answers *who is this user, and what day is it?* — identity, role, locale, and the platform's `now` / `today` / `timezone`. The agent resolves "tomorrow" against the platform clock rather than its own, and can skip domains the user won't need.
- `getCapabilities` answers *what is this role allowed to do?* — the full tool list scoped to the caller's role, including which operations require explicit confirmation. The agent can rule out unauthorised tools without fetching their schemas first.

With this information in hand before any `explore` call, the agent can identify every relevant operation, fetch only the schemas it needs, aggregate all required parameters in one pass, and ask the user a **single consolidated question** rather than sequential one-at-a-time prompts.

### Gather first, ask once

The protocol is designed so the agent does all its research before saying a word to the user. The user gets one question, provides all the information in one reply, and the operation executes.

```mermaid
sequenceDiagram
    participant User
    participant Agent
    participant Platform as Platform (MCP / WebMCP)

    User->>Agent: "I want to make a reservation"

    par Preflight — identity and permission scope
        Agent->>Platform: getContext()
        Platform-->>Agent: { user: { id, displayName }, role, today: "2026-07-22", timezone: "UTC" }
    and
        Agent->>Platform: getCapabilities()
        Platform-->>Agent: { protocolVersion: "2.14.0", capabilityHash: "3f2a1b4c", tools: [{ name, permission, requiresConfirmation, credits }] }
    end

    Note over Agent: Knows who the user is and what<br/>their role allows — before asking anything

    Agent->>Platform: search({ pattern: "reservation" })
    Platform-->>Agent: { functions: [book, createReservation, ...] }

    Agent->>Platform: describe_tool({ name: "book" })
    Platform-->>Agent: inputSchema — required: date, time, partySize, name

    Note over Agent: All required fields identified.<br/>User has provided: none of them yet.

    Agent->>User: "To book a table I need:<br/>• Date  • Time  • Party size  • Name on reservation"

    User->>Agent: "Tomorrow 7pm, 3 people, Alice"

    Agent->>Platform: book({ date, time, partySize, name })
    Platform-->>Agent: { reservation, validated: true }

    Agent->>User: "Done — reservation confirmed for Alice, 3 guests, tomorrow at 19:00"
```

`getContext` tells the agent who the user is and what the platform's date is. `getCapabilities` gives the role-scoped tool catalogue (name, permission, roles, whether confirmation is required, whether it's idempotent, and its credit cost) without full input schemas, plus `protocolVersion` (the semver of the protocol contract, identical for every role) and `capabilityHash` (an 8-hex content hash of that role's tool set, used to cache-bust when the registry drifts). Together they answer: *who is this person and what are they allowed to do?* The agent has this before the first `explore` call, so it can skip irrelevant domains, identify every required parameter by inspecting schemas, and surface a single consolidated question rather than a sequential Q&A.

**Agent instructions**: delivered at connect time via `server/discover` on the 2026-07-28 MCP revision, `initialize.instructions` on 2025-era MCP clients, and `document.modelContext.instructions` (WebMCP), both sourced from `lib/agent-instructions.ts`. The instructions contract:
1. Call `explore()` (and `describe_tool()`) to discover every required parameter before asking the user anything.
2. Identify **all** missing information in one pass.
3. Ask for all missing values in a **single message** — never a sequential Q&A.
4. Only after every required value is confirmed, execute write operations.

The combined effect: a user types *"I want to make a reservation"* and the agent responds with exactly one question listing every field it needs. The user fills them in. The operation executes. No back-and-forth.

## 4. Discover

```mermaid
sequenceDiagram
    participant Agent
    participant MCP as MCP HTTP endpoint

    Agent->>MCP: tools/list (connect)
    MCP-->>Agent: 12 always-on tools (~2,000 tokens)
    Note over Agent: explore, search, describe_tool,\ninvoke, load_tools, unload_tools,\ngetContext, getCapabilities, ui_*

    Agent->>MCP: explore()
    MCP-->>Agent: platform manifest — the domains this role can see (~250–440 tokens)

    Agent->>MCP: explore({ path: "reservation.booking" })
    MCP-->>Agent: functions: createReservation, cancelReservation + metadata

    alt Path A — load and call natively
        Agent->>MCP: load_tools(["book", "createReservation"])
        Agent->>MCP: book({ date, time, partySize, name })
        MCP-->>Agent: { reservation, validated: true }
    else Path B — invoke once, no session state
        Agent->>MCP: invoke({ name: "book", args: { ... } })
        MCP-->>Agent: { reservation, validated: true }
    end
```

On connection only the 12 always-on tools appear (8 navigation, 4 `ui_*`): names, short descriptions and input schemas, about **2,000 tokens**. They publish no output schema in `tools/list` (≥ 2.5.0); `describe_tool` returns it if an agent needs it. With all 61 business operations loaded as well, `tools/list` is about **41,300 tokens** (measured as characters ÷ 4 on an admin token, 2.5.0). `tests/unit/mcp-connect-cost.test.ts` keeps the connect cost under 2,200 tokens. Progressive disclosure keeps the connect cost fixed however large the registry grows; the rest is fetched only when needed.

**`explore()` — tree navigation by path you already know:**

```json
// Step 1: understand the platform (no args)
// → { app: "AgentBridge Hospitality", modules: [reservation, crm, frontoffice, tasks, ...] }
// Role-scoped: a customer sees 4 domains (~250 tokens); an admin sees all 8, adding
// housekeeping, finance, support and admin (~440 tokens)

// Step 2: inspect a domain
explore({ "path": "reservation" })
// → { submodules: [reservation.availability, reservation.booking, reservation.search, reservation.admin] }

// Step 3: inspect a leaf module
explore({ "path": "reservation.booking" })
// → { functions: [{ name: "createReservation", permission: "write" }, { name: "cancelReservation", requiresConfirmation: true }] }

// Wildcard: entire subtree in one call
explore({ "path": "reservation.*" })

// Multi-path: two modules in one round-trip
explore({ "path": ["reservation.booking", "crm.guests"] })
```

**`search({ query })` — find an operation by what you want to do (≥ 2.8.0):**

```json
search({ "query": "refund a guest" })
// → { functions: [{ name: "issueRefund", path: "finance/adjustments/issueRefund", score: 5.65,
//                   matchedOn: ["name", "title", "tags", "description", "module"], … },
//                 { name: "getGuest", score: 2.48, … }, …],
//     modules: [{ path: "crm.guests", … }, { path: "finance.adjustments", … }, …] }
```

Operations are ranked with BM25 over each one's name (camelCase split), title, tags,
description and module, with light stemming ("refunded" matches "refund"). Best match
first, at most `limit` (default 10); `matchedOn` lists the fields the words matched.
Results are role-scoped like the rest of discovery; the ranking itself doesn't depend on
the role. Pass exactly one of `query` and `pattern`. On the committed query set
(`tests/fixtures/intent-queries.json`) ranked search finds the right operation first 97 %
of the time (glob: 32 %); on a held-out set that was never tuned on, 39 % first and 67 %
in the top 3 (glob: 22 % and 33 %). Word matching can't connect "what does the guest like
to eat" to preferences, so check the top few results, not only the first.

**`search({ pattern })` — glob over paths:**

Patterns are Linux-style globs matched against `module/path/functionName` strings. A bare keyword with no metacharacters is auto-expanded to `**/*keyword*`.

```json
search({ "pattern": "**/*reservation*" })
// → { functions: [createReservation, cancelReservation, ...], modules: [...] }

search({ "pattern": "reservation" })
// identical — bare keyword auto-expanded

search({ "pattern": "*refund*" })
// → { functions: [{ name: "issueRefund", module: "finance.adjustments" }] }
```

Search is **role-scoped**: a `customer` token running `search({ pattern: "finance/**" })` returns nothing — finance is admin-only and results are filtered by role.

**`describe_tool()` — get the full input and output schema before calling:**

```json
describe_tool({ "name": ["searchAvailability", "createReservation"] })
// → { tools: [{ name, description, permission, inputSchema: { ... }, outputSchema: { ... } }, ...] }
```

`outputSchema` describes the success `data`, e.g. `searchAvailability` → `{ slots: Slot[], count, message }`, so an agent can plan the next call (here: pass a slot's `id` to `createReservation`) without a trial run. `describe_tool` also reports `credits` (the call's base cost), `parallelSafe`, `requiresConfirmation` and, on writes, `idempotent: true`.

Since 2.8.0 it also says how to use the operation, one short line each (`lib/operations/guides.ts`):

- `sideEffects`: what a write changes (every write has one; reads have none).
- `preconditions`: what must be true first.
- `nextSteps`: likely next calls, as `"operation: what to pass"`, e.g. `searchAvailability` → `"createReservation: slots[].id as slotId"`.
- `compensatedBy`: the operation that undoes it, where one exists.
- `examples` (with `examples: true`): one valid call and its data, recorded from a real call against the seed data, with arrays cut to one item. Off by default, since it roughly doubles the reply.

The schemas no longer carry the `$schema` key (all are JSON Schema draft-07, as in `tools/list`).

## 5. Execute

**Path A — load tools for the session** (best when calling the same ops 3+ times):

```
explore()                                 → platform manifest
explore({ path: "reservation.booking" })  → see booking functions
load_tools(["book", "searchAvailability"])→ promote to native tools
book({ date, time, partySize, name })     → call as a native MCP tool
```

Loaded tools persist per-token for the 8-hour session lifetime. Different agents get independent load states.

**Path B — invoke once without loading** (best for one-off calls):

```json
// Single:
invoke({ "name": "searchAvailability", "args": { "date": "2026-07-23", "partySize": 2 } })

// Batch — reads run in parallel, writes run in order (a call with a $ref also waits for the call it refers to):
invoke({
  "calls": [
    { "name": "searchAvailability", "args": { "date": "2026-07-23", "partySize": 2 } },
    { "name": "listReservations",   "args": {} }
  ]
})
// → { "results": [ <availability>, <reservations> ] }  — one round-trip, two results
```

**Dependent batches (protocol ≥ 2.2.0).** A call can use an earlier call's result: any
argument value may be `{ "$ref": "<i>.data.<path>" }`, with keys and `[n]` indexes only.
The call waits for call `i`; if that call failed or the path isn't there, it isn't run and
gets `DEPENDENCY_FAILED`. Selection happens in the operation's own inputs, so `[0]` is the
right item (`searchAvailability` takes an optional `time` for exactly this):

```js
invoke({ calls: [
  { name: "searchAvailability", args: { date: "2026-12-01", partySize: 2, time: "18:00" } },
  { name: "createReservation",  args: { slotId: { "$ref": "0.data.slots[0].id" }, name: "Dana", partySize: 2 } },
  { name: "getReservation",     args: { reservationId: { "$ref": "1.data.reservation.id" } } }
] })
// → the whole booking flow in one round trip
```

A ref that doesn't parse, or points at the same or a later call, fails the whole batch with `INVALID_INPUT` before anything runs. Refs inside a nested `invoke` belong to that inner batch.

**Results.** A single `invoke` returns exactly the operation's own result, `{ success: true, data }` or `{ success: false, error }`, with no second envelope (≥ 2.0.0). A batch returns `{ results }`, one such result per call, in request order. Errors are described in [§ 8](#8-errors).

**Safe retries (protocol ≥ 2.1.0).** Every server-side write accepts an optional
`idempotencyKey` (1–128 chars), and says so with `idempotent: true` in `describe_tool` and
`getCapabilities` (`idempotentHint` on MCP). Resending the same key with the same arguments
returns the first result with `idempotency: { key, replayed: true }` and writes nothing
again, for 24 hours (`IDEMPOTENCY_TTL_SECONDS`), at a cost of 1 credit. The same key with other arguments is
`IDEMPOTENCY_CONFLICT`; a call still running under it is `IDEMPOTENCY_IN_PROGRESS`
(retryable). A failed call frees its key. With a key, a `HANDLER_TIMEOUT` becomes
retryable: the server keeps the key until the write really finishes. Keys live in Redis
when it is configured, so two instances never both run the same key
(`lib/idempotency/`). A keyed composite passes derived keys to the writes it runs, so a
retried `book` is idempotent end to end.

```js
invoke({ name: "book", args: { date: "2026-12-01", time: "18:00", partySize: 2, name: "Dana",
                               idempotencyKey: "b7e0c6e4-…" } })
// retry after a timeout or a dropped connection → same reservation, { idempotency: { replayed: true } }
```

| Situation | Use |
|---|---|
| Calling the same ops 3+ times in a session | Path A — load once, call cheaply |
| One-off call | Path B — invoke directly |
| Don't know what the platform offers yet | `explore()` first |
| Know the function name but not the schema | `describe_tool()` then Path B |
| Two read results needed simultaneously | Path B batch — parallel dispatch |
| Steps that only pass ids along | Path B batch with `$ref` — one round trip |
| A write you might retry | Pass an `idempotencyKey` |
| A long list, or only a few properties of each item | `limit` and `fields`, then `cursor` |

**The server asks for what's missing (≥ 3.3.0).** An operation whose
`describe_tool` lists `asks` may be called without those fields. `book` asks for
`date`, `partySize` and `name`, then offers the free times for them:

```
invoke({ name: "book", args: {} })
→ INPUT_REQUIRED  input: { known: {}, ask: [date, partySize, name], later: ["time"] }
invoke({ name: "book", args: { date, partySize: 2, name: "Alice" } })
→ INPUT_REQUIRED  input: { known: {…}, ask: [{ field: "time", options: [{ value: "18:00", label: "18:00 (8 seats)" }, …] }], later: [] }
invoke({ name: "book", args: { date, partySize: 2, name: "Alice", time: "18:00" } })
→ { reservation, validated }
```

Nothing runs until every field is there: no idempotency key is claimed, and the asking
rounds cost as a read. A field that is there but wrong is still `INVALID_INPUT`. A
2026-07-28 client that declares MCP elicitation is shown a form per round instead (the times as a
choice list); declining is `INPUT_DECLINED`. Spec § 9.4.

**Paging and field selection (≥ 2.7.0).** The 17 list operations (the
[Paged list](operations.md#paged-list-operations--270) in the operations reference) take
three optional fields. **Without them nothing changes:** the full list comes back, as it
always did.

- `limit` (1–200): answer one page. When there is more, the data carries `nextCursor`.
- `cursor`: the previous `nextCursor`, with the same filters as the first page. It
  remembers the page size, so `limit` may be left out. The next page starts right after
  the last item returned, so an item added or removed meanwhile doesn't repeat or skip one.
  The cursor is signed and bound to the caller, the agent client, the operation and the
  other arguments: a tampered one, or one sent with other filters, is `INVALID_INPUT` with
  `details[0].path: "cursor"`. `fields` may change between pages.
- `fields`: only these item properties; the item's id is always kept. An unknown name is
  `INVALID_INPUT`.

The list keeps its name (`reservations`, `tasks`, …), and `count` / `total` still counts
every match, not the page. In the published `outputSchema` item properties other than the
id are optional, because a projection leaves them out. `getCreditLedgers` returns 50 rows
unless `limit` says otherwise; `queryAudit` keeps its own `limit` / `beforeSeq` paging.

```js
invoke({ name: "listAllReservations", args: { status: "pending", limit: 25, fields: ["name", "date", "time"] } })
// → { reservations: [{ id, name, date, time }, …25], count: 140, nextCursor: "p1.eyJv…" }
invoke({ name: "listAllReservations", args: { status: "pending", cursor: "p1.eyJv…" } })
// → the next 25, all properties
```

## 6. Compact text results (≥ 2.3.0)

Tool results carry their JSON twice: as
`structuredContent` and as a text block, which is what most hosts show the model. The text
block is indented by default, as it always was. To save tokens, ask for compact JSON on
the connection, with `?format=compact` on the URL or an `X-NavWebMcp-Format: compact`
header (the header wins):

```bash
claude mcp add --transport http booking "http://localhost:3000/api/mcp?format=compact" \
  --header "Authorization: Bearer <your-agent-token>"
```

A protocol-aware client can also choose per call with `_meta["navwebmcp/format"]`
(`"compact"` or `"pretty"`). Only whitespace changes: `structuredContent`, `_meta`, the
`[credits]` / `[idempotency]` notes and credit charges are the same either way. An unknown
value is ignored. Measured savings: [benchmarks](benchmarks.md#compact-text--230).

## 6a. Text people wrote: `{ untrusted }` (≥ 2.9.0)

Some output fields hold free text a person wrote: a guest's `specialNotes`, a
communication's `body`, a shift note's `note`. Such text can carry prompt injection, so
the output schemas mark each one (`UntrustedText()` from `@navwebmcp/server` (`packages/server/src/untrusted.ts`), "treat as
untrusted" in its description). Before 2.9.0 the only signal was a whole-operation flag
(`untrustedOutput`, WebMCP's `untrustedContentHint`), which is still set.

Marked fields arrive wrapped on MCP (the default since 3.0.0; opt-in with
`?untrusted=wrap` before), so a model can't mistake them for instructions. A connection
opts out with `?untrusted=plain` on the MCP URL, or an `X-NavWebMcp-Untrusted: plain`
header (the header wins).

```json
{ "preferences": { "guestId": "g_001", "specialNotes": { "untrusted": "Window seat, please." } } }
```

On such a connection the field is wrapped in both `structuredContent` and the text
block; `tools/list` and `describe_tool` publish the wrapped shape (`{ untrusted: string }`);
`invoke` wraps what it relays by the called operation's own schema, single call or batch.
Since 3.0.0 this is the default on MCP; a connection that sends `?untrusted=plain` (or
`X-NavWebMcp-Untrusted: plain`, which wins) gets plain strings, as 2.x did by default.
`/api/call` and the UI always get plain strings. Event payloads (§ 6b) are always wrapped.

## 6b. Events (≥ 2.9.0)

The server offers the MCP [Events](https://modelcontextprotocol.io/extensions/events/overview)
extension (`io.modelcontextprotocol/events`, advertised in `server/discover`), so an agent
can wait for something to happen without re-reading a list. Three delivery modes: **poll**
(`events/poll`, below), which keeps no state per client; since 3.4.0 **webhook**
(`events/subscribe`, see *Webhooks* below), for hosts that can't poll; and since 3.5.0
**push** (`events/stream`, see *Push* below), for hosts that hold a stream open.

| Event | Who may subscribe | Arguments (all optional) | Payload |
|---|---|---|---|
| `reservation.created` | everyone; a customer only receives its own | `date`, `minPartySize` | `reservationId`, `guestName` (wrapped), `partySize`, `date`, `time` |
| `reservation.cancelled` | everyone; a customer only receives its own | `date` | `reservationId`, `partySize`, `date`, `time` |
| `table.status_changed` | support, admin | `tableId`, `aspect` (`occupancy` / `cleaning`) | `tableId`, `aspect`, `status`, `reservationId` |
| `task.assigned` | support, admin | `assigneeId`, `department`, `priority` | `taskId`, `assigneeId`, `title` (wrapped), `department`, `priority` |

```js
events/poll { name: "table.status_changed", arguments: { aspect: "occupancy" }, cursor: null }
// → { events: [], cursor: "e1.…", truncated: false, hasMore: false, nextPollMs: 5000 }
events/poll { name: "table.status_changed", arguments: { aspect: "occupancy" }, cursor: "e1.…" }
// → { events: [{ eventId: "evt_…", name: "table.status_changed", timestamp: "…",
//                data: { tableId: "t_03", aspect: "occupancy", status: "available" } }],
//     cursor: "e1.…", truncated: false, hasMore: false, nextPollMs: 5000 }
```

- **Where events come from.** `execute()` emits them after a write succeeds, whichever
  surface it came through: a person's click, the in-page agent, MCP, or an operation a
  composite ran (`lib/events/sources.ts`). Dry runs, failed writes and idempotent replays
  emit nothing.
- **Payloads are minimal**: an id and the fields to triage. Fetch the rest with the normal
  operations, which apply their own RBAC; an event never authorises an action.
- **Cursors** are HMAC'd (the confirmation-token key) and bound to the caller, the event
  type and the arguments. `null` starts from now. A cursor carries the last position the
  client was shown and the time it had seen the whole log up to, so a client that keeps
  polling a quiet log never falls behind.
- **Retention** is 3 days (`EVENTS_RETENTION_SECONDS`) and at most 10,000 events per type.
  A cursor older than that, or than the request's `maxAgeMs`, gets `truncated: true` and
  resumes from the oldest event the server can serve. With `REDIS_URL` each type's log is a
  Redis stream shared by every instance; without it, a per-process log.
- **RBAC** at subscribe time and again on every poll: the role must still allow the event
  type, and a customer only receives reservations it owns. A revoked agent token is
  refused at the door, which ends every subscription made with it.
- **`eventId`** is stable, so a client can drop duplicates. `maxEvents` (default 50, at
  most 100) caps a batch; `hasMore: true` means poll again at once.
- **Credits:** a poll is charged like a read; `_meta["navwebmcp/credits"]` carries the
  state. Out of credits is `-32025` (`ResourceExhausted`) with `retryAfterMs`.
- **Errors** are the extension's JSON-RPC codes: `-32602` bad params, arguments or cursor;
  `-32023` unknown event type; `-32024` the role may not subscribe; `-32020` an `Mcp-Name`
  header that doesn't match `params.name` (checked when sent).

**Webhooks (≥ 3.4.0).** For a host that can't poll, the server POSTs events to a callback
URL instead (MCP Events webhook delivery, SEP-3415):

```js
events/subscribe { name: "reservation.created", arguments: {},
                   delivery: { mode: "webhook", url: "https://hooks.example.com/mcp", secret: "whsec_…" },
                   cursor: null, ttlMs: 3600000 }
// → { id: "sub_…", refreshBefore: "…", cursor: "e1.…", truncated: false }
// POST https://hooks.example.com/mcp
//   webhook-id, webhook-timestamp, webhook-signature (Standard Webhooks), X-MCP-Subscription-Id: sub_…
//   { eventId, name, timestamp, data, cursor }
events/unsubscribe { name: "reservation.created", arguments: {}, delivery: { url: "https://hooks.example.com/mcp" } }
```

- **Subscribing:** the URL must be `https` and public, and the secret is the client's own
  (`whsec_` + 24–64 random bytes); the server never makes one. Before the first delivery
  to a URL, the server POSTs a signed `{ "type": "verification", "challenge" }`, and the
  endpoint must echo `challenge` in a 2xx body. Otherwise the subscribe fails with
  `-32027` and `data.reason` (`challenge_failed`, `http_5xx`, `timeout`, …). The
  subscription key is (user, URL, event, arguments); subscribing again with the same key
  renews the TTL (1 minute to 24 hours, 1 hour by default) and may rotate the secret.
  At most 10 per user (`EVENTS_MAX_WEBHOOKS`).
- **Delivery:** at least once, best-effort order, retried per event (5 attempts within 15
  minutes; `410` and `413` stop it). Every body's `cursor` is safe to persist: subscribe
  again with it to replay. Drop duplicates by `webhook-id`, and by `eventId` within a
  subscription.
- **Who receives what:** the same RBAC as polling, checked again before every delivery. A
  revoked agent, or a role that no longer allows the type, gets a signed
  `{ "type": "terminated", "error": … }` and the subscription ends.
- **On Vercel:** deliveries run right after the write that caused them, retries on later
  requests, and a daily Cron (`/api/cron/webhooks`, `CRON_SECRET`) sweeps the rest; on Vercel Pro
  it can run every minute (`vercel.json`).
- **For admins:** `listWebhookSubscriptions` shows each subscription and its delivery
  health.

**Push (≥ 3.5.0).** The client holds one request open per subscription, and the events
arrive as notifications on its SSE response (MCP Events push delivery, SEP-3415):

```js
events/stream { name: "reservation.created", arguments: {}, cursor: null, heartbeatMs: 15000 }
// ← notifications/events/active    { cursor: "e1.…", truncated: false, heartbeatMs: 15000, _meta: { "io.modelcontextprotocol/subscriptionId": 7 } }
// ← notifications/events/event     { eventId, name, timestamp, data, cursor: "e1.…", _meta: { … : 7 } }
// ← notifications/events/heartbeat { cursor: "e1.…", _meta: { … : 7 } }   (after heartbeatMs of quiet)
// ← { resultType: "complete", _meta: { … : 7 } }                          (after ~50 s: resume with the last cursor)
```

- **Same as polling:** the log, the filters, the RBAC and the cursors. A poll cursor
  resumes a stream and the other way round; `maxAgeMs` and `truncated` work the same.
- **The server ends the stream** after 50 s (`EVENTS_STREAM_MAX_MS`; a Vercel function
  lives at most 60 s) with the empty final result. Every cursor it sent is safe to persist;
  reconnect with the last one, after a short random wait.
- **Latency:** an event written on the same instance arrives at once; from another
  instance within 5 s (`EVENTS_STREAM_POLL_MS`).
- **Heartbeat:** the granted `heartbeatMs` is 5–30 s (30 s by default). A heartbeat
  carries a cursor too, so a quiet stream still moves the client's position on.
- **Re-checked while open**, every 5 s: a revoked agent client or session, or a role that
  no longer allows the type, gets `notifications/events/terminated` and the stream ends.
- **Bounds:** at most 5 open streams per agent client per instance (`EVENTS_MAX_STREAMS`)
  and 200 per instance; `-32025` with `data.limit: "streams"` past that. A stream doesn't
  count against the request gate. It is charged once when it opens, like a poll. Send it
  on its own, never in a batch.
- **Cancelling:** abort the request. A 2025-era SDK client sends `notifications/cancelled`
  instead; that stops the stream when it reaches the same instance, and otherwise the
  stream runs to its 50 s close.

## 6c. The agent skill over MCP (≥ 2.9.0)

The server also offers [Skills over MCP](https://modelcontextprotocol.io/extensions/skills/overview)
(`io.modelcontextprotocol/skills`, with the `resources` capability), through the MCP SDK's
own implementation. `skills/list` and `skills/get` return
`skill://navwebmcp-agent/SKILL.md` with its frontmatter and a manifest (each file's
SHA-256 and size); `resources/read` returns the file. An unknown skill is `-32602`.

The served bytes are compiled into the server (`lib/skills/files.generated.ts`, written by
`npm run gen:skills` from `skills/`, line endings normalised), and a test fails when they
and the skill disagree. No Claude host loads skills over MCP yet, so `AGENT_INSTRUCTIONS`
keeps its full rules for now.

## 6d. MCP Apps: views in the conversation (≥ 3.1.0)

Hosts that render [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview)
(`io.modelcontextprotocol/ui`: Claude, Claude Desktop, VS Code Copilot, Goose and
others) show a view next to some tool results. A host is recognised by the extension in
its client capabilities, with `text/html;profile=mcp-app` among the MIME types: on every
request from a 2026-07-28 client, or in `initialize` from a 2025-era client, remembered
per bearer token (`packages/server/src/apps/hosts.ts`, in shared state). Every other client's tools are
exactly as before.

On an Apps host, `tools/list` also carries:

| Tool | View (`_meta.ui.resourceUri`) | What the view does |
|---|---|---|
| `searchAvailability` | `ui://navwebmcp/availability` | Open slots as buttons; pick one, check the name (from `getContext`), and **Book** calls `book` |
| `listReservations`, `getReservation` | `ui://navwebmcp/reservations` | One card per reservation; **Cancel…** asks the server and shows its preview, and only **Cancel reservation** sends the `confirmationToken` |
| `getDailyRevenueSummary`, `getWeeklyRevenueSummary`, `getOccupancy` | `ui://navwebmcp/report` | Figures, tables and a bar chart, built from the result's shape |
| `show_dashboard` | `ui://navwebmcp/report` | 1–6 read operations as panels, with **Refresh** |
| `review_action` (≥ 3.2.0) | `ui://navwebmcp/confirm` | Any write that requires confirmation: the server's preview, **Approve** runs it, **Keep it** declines |
| `book`, `cancelReservation` | (none) | `_meta.ui.visibility: ["app"]`: called by a view, hidden from the model, which still reaches them through `invoke` |

Each tool is listed only when the caller's role and token scope allow it, as always: a
customer gets no revenue reports, a read-only token gets no `book`.

**`show_dashboard({ title?, panels: [{ name, args?, title? }] })`** runs its panels as one
`invoke` batch, so each panel passes the same checks and is audited as its own call. It
refuses anything but read operations (`INVALID_INPUT`, `details[0].path: "panels.<i>.name"`).
The result is `{ title, generatedAt, panels: [{ name, title, args, success, data | error }] }`,
in `structuredContent` for the view and as JSON text for the model.

**`review_action({ name, args? })`** (≥ 3.2.0) is for writes that require confirmation
(`INVALID_INPUT` for any other). It runs the write as a dry run through `invoke`, so the
role, scope and credit checks apply and nothing is changed, and returns
`{ name, title, args, preview, expiresAt, status }`. The `confirmationToken` goes in the
result's `_meta["io.navwebmcp/confirmationToken"]`, for the view, and not in the content
or `structuredContent` the model reads. So the write runs when the user clicks **Approve**
(the view calls `invoke` with the token), not when the model decides. (A host that did show
`_meta` to the model would leave the model where `CONFIRMATION_REQUIRED` already does:
holding a token it must only use with the user's approval.) After either button the view tells
the model what happened.

**What else the views do (≥ 3.2.0).** Each has **Open in NavWebMcp** (the host's
`ui/open-link`, to the site's address the server writes into the view), **Full screen**
where the host offers that display mode, and a placeholder while the model is still writing
the call (from `ui/notifications/tool-input-partial`; the dashboard shows its title and
panel names as they arrive). After a booking, **Ask Claude about it** posts a message into
the conversation (`ui/message`), on the user's click only.

**Security.** A view runs in the host's sandboxed iframe and talks only to the host
(postMessage JSON-RPC: `ui/initialize`, the tool input and result, `tools/call`,
`ui/update-model-context`). Its clicks reach the server as `tools/call` on the user's own
connection, through `execute()`: role, scope, credits, confirmation and audit apply, and
the view holds no token or cookie. Destructive actions use the confirmation flow (§ 7):
the view shows the server's preview, and the token goes only with the user's second
click. Views are self-contained documents (no external scripts, styles or requests; no
`csp` domains), and people's free text is rendered as text, never as HTML. After a
booking or a cancellation the view tells the model with `ui/update-model-context`.

The views (≥ 3.2.0) are React on the official SDK (`@modelcontextprotocol/ext-apps`),
reusing the site's components (`AvailabilityList`, `ReservationList`) and its tokens
(`app/base.css`), mapped onto the host's theme variables, with dark values of their own.
`npm run gen:apps` builds each with Vite into one self-contained document (Preact compat
in place of React, which keeps a view near 260 kB instead of 430 kB) and compiles them into
the server (`lib/apps/views.generated.ts`). `lib/apps/views.manifest.json` records each
view's sources, size and the 300 kB budget; a test fails when the views are stale or over it.
`npm run test:apps` drives every view in a browser, in a test host built on the SDK's
`AppBridge` (`tests/apps-host/`), against a running server.

## 7. RBAC and confirmation gates

Every operation carries a `roles` array checked on every call. Three roles exist: `customer` (own-data read/write), `support` (customer ops + cross-user read), and `admin` (all ops).

### Scoped agent tokens (≥ 2.10.0)

An agent token can do less than its user's role. The user narrows it when connecting the agent (the *Connect an agent with less access* card, or `POST /api/agent-clients`):

```json
{ "label": "Finance reader", "expiresIn": 3600,
  "scope": { "permissions": ["read"], "modules": ["finance.*"], "operations": ["getContext"],
             "limits": { "maxRefundAmount": 100, "maxCallsPerHour": 500 } } }
```

- **`permissions`**: `["read"]` makes a read-only token.
- **`modules`** and **`operations`**: an allow-list. `reservation` and `reservation.*` both cover the module and everything under it; with both lists, an operation in either is allowed. Every entry must exist and be callable by the role: a scope only narrows (`INVALID_INPUT` otherwise).
- **`limits.maxRefundAmount`**: the largest single `issueRefund`, checked in the preview too, so nobody is asked to approve a refund the token can't issue.
- **`limits.maxCallsPerHour`**: per agent client, per clock hour, shared by every instance with `REDIS_URL`. Only top-level calls count: one `invoke` batch is one call. Past it: `RATE_LIMITED` (retryable).
- **`expiresIn`**: seconds, 15 minutes to 8 hours. A scope can only shorten a token, never extend it past the default 8 hours.

The scope is signed into the token (a 7th field in its payload), so every instance enforces it without a lookup; tokens without one are unchanged. `execute()` checks it right after the role, for every call, nested ones included: `invoke` and composites can't reach past it. A refusal is `FORBIDDEN` with `details: [{ path: "scope.permissions" | "scope.modules" | "scope.operations" | "scope" | "scope.limits.maxRefundAmount" }]`.

Discovery shows only what the token can call: `tools/list`, `explore`, `search`, `describe_tool`, `load_tools` and `getCapabilities`, whose `capabilityHash` covers the scoped set and which returns the `scope` itself. The always-on tools are always callable. Events: `events/list` and `events/poll` offer an event type only when the token can use an operation in its modules, checked at subscribe time and on every poll. The OAuth `scopes` the MCP auth layer sees drop `booking:write` on a read-only token. Revoking the agent client rejects its token from the next call.

### Enterprise-managed authorization (≥ 2.13.0)

The `io.modelcontextprotocol/enterprise-managed-authorization` extension: the organisation's IdP decides which agents may connect, and the person never sees a consent screen here.

1. The MCP client signs the person in at the IdP (its own SSO), then exchanges the ID token there (RFC 8693, `requested_token_type=urn:ietf:params:oauth:token-type:id-jag`, `audience` = this app's issuer, `resource` = `/api/mcp`) for an **ID-JAG**. The IdP applies its policy at this step.
2. It sends the ID-JAG to `POST /api/oauth/token` with `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` and `assertion=<ID-JAG>`, authenticating with its client secret (public clients get `invalid_client`).
3. The app checks it (draft-ietf-oauth-identity-assertion-authz-grant §4.4.1): `typ` `oauth-id-jag+jwt`; `iss` a trusted IdP (the sign-in IdP, or `EMA_TRUSTED_ISSUERS`); the signature against that IdP's keys; `aud` this issuer; `client_id` the authenticated client; `exp`, with at most 15 minutes of life; `resource`, if present, this server; `tenant` if configured. Each ID-JAG is accepted once. A failed check is `invalid_grant`.
4. The person is found by issuer and subject. On first contact, an existing SSO account with the same email is linked only when (3.11.2) the issuer says the email is verified (`email_verified: true`), the operator lets that issuer link the email's domain (`link_email_domains` in `EMA_TRUSTED_ISSUERS`), and the account is another issuer's; otherwise it is a new person. Their role and grants come from their groups (in the ID-JAG, else from their last sign-in) or the permissions platform, as for sign-in; none gives `access_denied`. When the ID-JAG carries groups, the token never does more than they give, for a linked account too, on every request.
5. The response is an access token (the usual agent token, an hour by default) and no refresh token. A `scope` of `booking:read` in the ID-JAG makes it read only. Each client and person pair is one agent client of kind `oauth`, shown on the Agent tab as connected by the organisation, and revocable there.

The authorization server metadata lists the grant in `grant_types_supported`, `urn:ietf:params:oauth:grant-profile:id-jag` in `authorization_grant_profiles_supported`, and the extension; `server/discover` lists the extension too.

### Connecting with OAuth (≥ 2.12.0)

An MCP client no longer needs a pasted token. The app is its own OAuth 2.1 authorization server, as the MCP authorization spec (2026-07-28) describes:

1. Without a token, `/api/mcp` answers 401 with `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource"`. That document (also at `/.well-known/oauth-protected-resource/api/mcp`) names the authorization server: this app (`/.well-known/oauth-authorization-server`).
2. **Registration:** a Client ID Metadata Document (the `client_id` is an https URL serving `client_id`, `client_name`, `redirect_uris`; fetched without redirects, from public addresses only, cached), or Dynamic Client Registration (`POST /api/oauth/register`, deprecated in 2026-07-28 and kept for the clients that still use it). Redirect URIs are https, or http on localhost (any port).
3. **Authorization:** `/oauth/authorize` with PKCE S256 (required), `state`, and `resource` (must be this server's `/api/mcp`). The person signs in if needed (password or SSO), sees the client's name, where it will return (with a warning when that is only this computer), and approves, optionally narrowing it like a restricted token: read only, some modules, calls per hour. A client asking only `booking:read` can't be widened. The redirect carries `code`, `state` and `iss` (RFC 9207).
4. **Tokens:** `POST /api/oauth/token`. The code is used once, by its client, with its verifier and redirect URI. The access token is the usual agent token (audience-bound, scoped as approved), for an hour by default; it names a new agent client of kind `oauth`, listed and revocable on the Agent tab. A refresh token (optional, 30 days unused by default) rotates on every use; using one twice revokes the whole connection. Revoking the connection, or the session that approved it, ends refresh too; an SSO user is re-resolved on every refresh.
5. **Revocation:** `POST /api/oauth/revoke` (RFC 7009) ends the connection behind either token.

### Services with OAuth client credentials (≥ 3.11.0)

Another service (a scheduled job, CI, another backend) gets its own short-lived tokens, with no person signing in (`io.modelcontextprotocol/oauth-client-credentials`):

1. **Register once.** An admin calls `POST /api/admin/service-clients { id, operations, owner?, webhook?, jwks? | jwksUri? }`. That is the same service identity as a hand-minted `svc.` token (3.9.0): the operations its tokens may call, internal ones included, and the admin who approves its confirmed writes (3.10.0). With public keys (inline JWKS, or an https `jwksUri`) the client signs JWT assertions; without, the answer carries a `clientSecret`, shown once. The client id is `svcc_<id>`.
2. **Get a token.** `POST /api/oauth/token` with `grant_type=client_credentials` and either `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer` + `client_assertion` (recommended: a JWT with `iss` = `sub` = the client id, `aud` = the token endpoint, a fresh `jti`, at most 5 minutes, signed RS/PS/ES/EdDSA) or the secret (Basic or form). Optional `scope` narrows it to some of its operations by name; optional `resource` is `/api/mcp` or `/api/service/call`. The answer is a `svc.` token for 15 minutes (`OAUTH_SERVICE_TOKEN_TTL_SECONDS`, at most 1 hour) and no refresh token: ask again when it expires.
3. **Use it** on `POST /api/service/call` (every listed operation), or connect to `/api/mcp` with it. On MCP the service sees only the **public** operations on its list, runs as itself (its hourly limit, no credits, audited as `service:<id>` on channel `mcp`) and is never sent an elicitation: a confirmed write answers `CONFIRMATION_REQUIRED` with `actionId`, and its owner decides on the site.
4. **Rotate and remove.** `PATCH { id, rotateSecret: true }` or `PATCH { id, jwks | jwksUri }` replace the credentials at once. `DELETE { id }` deletes the client and revokes every token already issued for the service. A service client can use no other grant, and `OAUTH_CLIENT_CREDENTIALS=false` turns the grant off.

### Organisation sign-in: the IdP decides (≥ 2.11.0)

The protocol is identity-agnostic: nothing an agent sends or receives changes with how its user signed in. With `AUTH_MODE=idp` people sign in through the organisation's IdP (OIDC or SAML), and what they may do comes from their groups there:

- **The role** is the highest role any of their groups maps to (`IDP_ROLE_MAP`). Ownership rules (a customer sees its own reservations) follow it. No mapped group: no access at all.
- **Per-operation grants and denies** (`IDP_PERMISSION_MAP`) add operations beyond the role, or take some away; a deny always wins. The always-on tools can't be denied.
- **Re-resolved on every request.** Agent tokens and session cookies carry identity, not permissions. With `IDP_PERMISSIONS_SOURCE=claims` the groups are those of the person's last sign-in; with `platform`, the organisation's permissions service is asked (cached for `IDP_PERMISSIONS_CACHE_SECONDS`). A person the platform reports gone has every session and agent client revoked. If it can't be reached, calls are refused with `UNAUTHENTICATED` (`retryable: true`), never answered with wider access.
- **What an agent may call** is the person's access intersected with its token's scope. Discovery (`tools/list`, `explore`, `search`, `describe_tool`, `getCapabilities`) shows exactly that, so `capabilityHash` is per access set: two people with the same role can see different tools.
- **`getContext`** returns `signIn: { mode: "idp", protocol, issuer, groups, grants?, denies? }` for such a user. A refusal by the organisation's policy is `FORBIDDEN` ("denied by the organisation's access policy").
- **Audit:** every event of such a user carries `actor.idp` (protocol, issuer, subject, email, groups, grants, denies), the access in force at that call.

### Why a write was made: `reason` (≥ 2.10.0)

Every write that runs on the server accepts an optional `reason` (at most 200 characters), recorded in the audit trail as `reason`. It never reaches the handler, and doesn't count in the idempotency or confirmation binding. A write that already has its own `reason` input (`issueRefund`, `applyNoShowFee`, `logManualAdjustment`, …) keeps it, and that is the recorded reason. The writes a composite makes are recorded with the composite's reason.

### Confirmation: previews and tokens (≥ 2.6.0)

Destructive operations carry `requiresConfirmation: true`: `cancelReservation`, `cancelAnyReservation`, `checkOutGuest`, `deleteTask`, `issueRefund`, `applyNoShowFee`, and the admin `revokeSession`, `revokeAgentClient` and `setClientCreditPolicy`. The gate is in `execute()`, so it holds on every surface (MCP, in-page WebMCP, `/api/call`) and at every depth (inside `invoke` too).

A call without approval runs nothing and answers `CONFIRMATION_REQUIRED` with what it would do and a token that approves exactly that:

```json
{ "code": "CONFIRMATION_REQUIRED", "retryable": false,
  "message": "Nothing was done yet. Needs the user's approval: Refund 42 of 42 on payment pay_12 (in full): \"Cold food\".",
  "confirmation": {
    "preview": { "summary": "Refund 42 of 42 on payment pay_12 (in full): \"Cold food\".",
                 "data": { "paymentId": "pay_12", "paymentAmount": 42, "refundAmount": 42, "isPartial": false } },
    "token": "c1.eyJ1Ijoi….Qm9i…", "expiresAt": "2026-11-26T12:05:00.000Z" } }
```

- **The preview** comes from the operation's own `preview(input, ctx)`, which reads but never writes. If it fails (`NOT_FOUND`, `ALREADY_REFUNDED`, `FEE_ALREADY_APPLIED`, …), that failure is the answer: nobody is asked to approve an impossible action.
- **The token** is an HMAC (key `CONFIRMATION_SECRET`, else `AUTH_SECRET`) over the user, the agent client, the operation, a hash of the arguments (without `confirm`, `idempotencyKey` and the control fields), an expiry (5 minutes, `CONFIRMATION_TTL_SECONDS`) and a nonce. Re-calling with `confirmationToken` runs the call. The token works once: its nonce is recorded in shared state (Redis `SET NX` when configured), so two instances can't both accept it.
- **`CONFIRMATION_STALE`**: the arguments changed, the token expired, was used, or isn't valid for this caller or operation. It carries a new preview and token for the call as sent.
- **`confirm: true`** from an agent is refused (3.0.0) with `CONFIRMATION_REQUIRED`, preview and token; a person in the UI is not affected. A server that sets `REQUIRE_CONFIRMATION_TOKEN=false` accepts it, as 2.x did by default, and audits the approval as `asserted`.
- **MCP elicitation**: when the client declares the `elicitation` capability, the server asks the user itself. The tool call answers `input_required` with an `elicitation/create` form (the preview text and an *Approve* checkbox) and the tokens as `requestState`; the client re-sends the call with the answer. Nothing is held open between the two requests, so it works on serverless. Declining gives `CONFIRMATION_DENIED`. A batch with several destructive calls asks once, listing each; a batch that has already written something in the same round isn't re-run for this, and gets the tokens back instead.
- **WebMCP**: the in-page dialog (`app/providers.tsx`) shows the server's preview; approving re-sends the call with the token. An in-page agent that passes `confirm: true` gets the dialog too (3.0.0), unless the server sets `REQUIRE_CONFIRMATION_TOKEN=false`.
- **Audit**: each approved destructive call records `approvedBy`: `human` (a person in the UI), `asserted` (`confirm: true` from anyone else), `confirmation-token`, `user-elicitation` (the server asked the person through the client's form, so the answer is as trustworthy as that client), or `user-site` (≥ 3.6.0: the person approved on the server's own page, below).

**Who approves (≥ 3.6.0).** `describe_tool` says it for every confirmed write:
`approval: "client"` or `"site"`.

- **`client`** (cancel, delete): the user's answer through the client is enough. A client
  that declares form elicitation gets an "Are you sure?" form; otherwise the agent relays
  the preview and sends the `confirmationToken`, as before.
- **`site`** (refunds, fees, check-out, revoking access, credit policy): only an approval
  the signed-in user gives on the server's own page counts. A client that declares URL
  elicitation is sent there; every other client gets the link:

```js
invoke({ name: "issueRefund", args: { paymentId: "pay_001", reason: "Cold food", amount: 12 } })
// → CONFIRMATION_REQUIRED { confirmation: { preview, token, expiresAt,
//      approvalUrl: "https://<site>/approve/3f9c…" } }
// Give the user the link. Once they approved there:
invoke({ name: "issueRefund", args: { …same, confirmationToken: "c1.…" } })   // → runs
// Before they have: CONFIRMATION_REQUIRED again, same token and link. Declined: CONFIRMATION_DENIED.
```

  The page shows the preview to the person the agent acts for (signed in, the same
  account), takes one decision, and expires with the token (10 minutes). A retried call
  waits up to 20 s for the decision.

### `dryRun` (≥ 2.6.0)

Every write that runs on the server accepts `dryRun: true`. The call goes through the same gates (credits, role, strict input), then runs only the preview and returns `{ dryRun: true, preview, confirmation? }`; `confirmation` (a token) is there on destructive operations. Nothing is written, no idempotency key is claimed, it's charged as a read, and the audit trail records `dryRun: true`. Operations without their own `preview` get a generic one listing the arguments. A dry run's data is this shape, not the operation's `outputSchema` (the MCP adapter lets it through the SDK's output check).

## 8. Errors

Every error has the same shape on every surface (≥ 2.0.0), so an agent can act on it without parsing prose:

```json
{ "code": "UNKNOWN_TOOL", "message": "No operation named 'searchAvailabilty'.",
  "retryable": false, "suggestions": ["searchAvailability"],
  "hint": "No operation has this name. Try suggestions, else use search(); don't guess.",
  "requestId": "4f1c2a9e-…", "callId": "9b2e71d0-…" }
```

- `retryable`: whether re-sending the identical call can help.
- `details`: one `{ path, message }` per bad field (`INVALID_INPUT`, `DEPENDENCY_FAILED`, `IDEMPOTENCY_CONFLICT`).
- `confirmation`: the preview and token on `CONFIRMATION_REQUIRED` and `CONFIRMATION_STALE` (≥ 2.6.0).
- `hint`: the server's one-line next step.
- `suggestions`: did-you-mean names for `UNKNOWN_TOOL`, only from operations the caller's role and token scope allow.
- `requestId` / `callId`: find the call in the audit trail. When `invoke` relays a failure, `callId` is the inner call's.

The protocol-level codes (`PROTOCOL_ERROR_CODES` in `packages/server/src/result.ts`). Operations add their own domain codes (`NO_AVAILABILITY`, `SLOT_UNAVAILABLE`, `ALREADY_CHECKED_IN`, …), which default to not retryable.

| Code | Retryable | Meaning |
|---|---|---|
| `UNAUTHENTICATED` | no | Credentials missing or expired |
| `FORBIDDEN` | no | The caller's role, or its agent token's scope (`details[].path` starts with `scope`, ≥ 2.10.0), doesn't allow this |
| `INVALID_INPUT` | no | Arguments failed validation; fix the fields in `details` |
| `UNKNOWN_TOOL` | no | No operation has this name; try `suggestions` |
| `NOT_FOUND` | no | A referenced entity doesn't exist |
| `CONFIRMATION_REQUIRED` | no | Needs the user's approval; carries `confirmation.preview` and `.token` (≥ 2.6.0) |
| `CONFIRMATION_STALE` | no | The token doesn't match this call; carries a new preview and token (≥ 2.6.0) |
| `CONFIRMATION_DENIED` | no | The user refused |
| `CANCELLED` | no | The caller cancelled; nothing was done |
| `VALIDATION_FAILED` | no | A composite's write couldn't be confirmed afterwards |
| `INSUFFICIENT_CREDITS` | yes | Out of credits; wait `credits.retryAfterMs` ([credits](credits.md)) |
| `FANOUT_LIMIT` | no | Nested too deep (> 3), too many operations (> 200), or more than 4 MB of results (3.11.3) in one request |
| `HANDLER_TIMEOUT` | no (yes with an `idempotencyKey`) | Didn't finish within the deadline (15 s); may still take effect |
| `HANDLER_ERROR` | yes | Unexpected server failure; retry at most once |
| `IDEMPOTENCY_CONFLICT` | no | The key was used with other arguments (≥ 2.1.0) |
| `IDEMPOTENCY_IN_PROGRESS` | yes | The keyed call is still running (≥ 2.1.0) |
| `RATE_LIMITED` | yes | The agent token's `maxCallsPerHour` is reached; the message says when it resets (≥ 2.10.0) |
| `DEPENDENCY_FAILED` | no | A `$ref`'s earlier call failed or lacks that path (≥ 2.2.0) |

The `ui_*` operations have their own codes; see the [UI components guide](ui-components-guide.md#error-codes).

## 9. Versioning

The rules are [SPEC § 2](../spec/SPEC.md#2-versioning). `getCapabilities` also returns `spec: { version, path }` (≥ 2.14.0): the spec version the server conforms to, and where it serves it (`/spec/SPEC.md`, with the JSON Schemas under `/spec/schemas/`). Check a server against it with `npm run conformance -- <url> --token …` ([kit](../lib/conformance/README.md)).

`getCapabilities()` returns two distinct fields, deliberately not one:

| Field | Scope | Changes when | Maintained by |
|---|---|---|---|
| `protocolVersion` | Global — same for every role | The NavWebMcp contract itself changes: the manifest shape, a meta-op signature, the `Result` envelope, or an error code's meaning | Hand-bumped in `packages/server/src/protocol.ts`, following the rules in `CHANGELOG.md` |
| `capabilityHash` | Role-scoped — differs by caller | The visible operation registry drifts (an operation is added, removed, or reshaped) for that role | Computed automatically: DJB2 over each operation's full input and output JSON Schemas, flags and credit cost |

Cache the manifest keyed on both: a changed `capabilityHash` means refresh the tool list; a `protocolVersion` MAJOR change means re-read the contract. `serverInfo.version` on the MCP handshake is the same `protocolVersion` semver — not a hash.

This is deliberately independent of `package.json`'s version, which tracks the demo app build, not the wire protocol. The two will legitimately diverge.

**Version history** (details and migration notes in [`CHANGELOG.md`](../CHANGELOG.md)):

| Version | What it added |
|---|---|
| 1.0.0 | Progressive disclosure, RBAC, composites, `protocolVersion` + `capabilityHash` |
| 1.1.0 | Output schemas and MCP `structuredContent` |
| 1.2.0 | Cancellation (`AbortSignal`, `CANCELLED`); closes in-page gaps against the WebMCP draft |
| 1.3.0 | Agent-operable UI components (`ui_*`) |
| 1.4.0 | Credits (flow control), fan-out limits, handler deadline |
| 2.0.0 | Flat `invoke` results, one set of error codes, structured errors, platform clock (breaking) |
| 2.1.0 | Idempotency keys |
| 2.2.0 | Dependent batches (`$ref`) |
| 2.3.0 | Opt-in compact text in MCP results |
| 2.4.0 | MCP 2026-07-28 (`server/discover`, stateless) alongside 2025-era clients; native tools answer bad arguments with `INVALID_INPUT` |
| 2.5.0 | Smaller connect cost: no output schemas for the always-on tools in `tools/list`, shorter descriptions |
| 2.6.0 | Confirmation previews and one-use tokens (`CONFIRMATION_STALE`), MCP elicitation, `dryRun` on every write, opt-in `REQUIRE_CONFIRMATION_TOKEN` |
| 2.7.0 | Optional paging (`limit`, `cursor`, `nextCursor`) and field selection (`fields`) on the list operations |
| 2.8.0 | Ranked `search({ query })`; `describe_tool` side effects, preconditions, next steps, undo operation and opt-in examples |
| 2.9.0 | MCP Events (poll), the agent skill over MCP, opt-in `{ untrusted }` wrapping of people's free text, `load_tools` / `unload_tools` return the promoted set |
| 2.10.0 | Scoped agent tokens (permissions, modules, operations, `maxRefundAmount`, `maxCallsPerHour`, shorter expiry), discovery and events filtered by the scope, `RATE_LIMITED`, the per-write audit `reason` |
| 2.11.0 | Organisation sign-in: OIDC and SAML, roles and per-operation grants from IdP groups or a permissions platform, re-resolved per request |
| 2.12.0 | OAuth 2.1 authorization server for MCP clients: CIMD and DCR, consent with narrowing, PKCE, one-use codes, rotating refresh tokens, revocation |
| 2.13.0 | Enterprise-managed authorization: the JWT bearer grant with the organisation's ID-JAG, trusted issuers, account linking by subject then email, no refresh token |
| 2.14.0 | The normative spec (`spec/SPEC.md`, JSON Schemas, served at `/spec/`), `getCapabilities.spec`, and the `navwebmcp-conformance` kit |
| 3.0.0 | Safe by default (breaking): people's free text wrapped as `{ untrusted }` on MCP (`?untrusted=plain` opts out), and an agent's bare `confirm: true` refused (`REQUIRE_CONFIRMATION_TOKEN=false` opts out) |
| 3.1.0 | MCP Apps: views for availability and booking, reservations and reports, and `show_dashboard`, on hosts that declare `io.modelcontextprotocol/ui` |
| 3.1.1 | Zod 4 inside (no schema change); `INVALID_INPUT` messages use Zod 4's wording, "Required" for a missing field |
| 3.2.0 | MCP Apps on the official SDK: the views in React (Preact compat) with the site's components; `review_action` and its approval view; full screen, links to the site, follow-up messages and a placeholder while the call is written |
| 3.6.0 | Elicitation in both modes: `approval: "client" \| "site"` on confirmed writes, an "Are you sure?" form for cancel and delete, approval on the site's own page (URL elicitation, or `approvalUrl` in `CONFIRMATION_REQUIRED`) for money and access, modes read from the client, date pickers, defaults and multi-select in forms |
| 3.5.0 | Events by push: `events/stream` with `active`, `event`, `heartbeat` and `terminated` notifications, the server's own close at 50 s and resume from the cursor, same-instance wake-ups and a 5 s cross-instance check, stream slots outside the request gate |
| 3.4.0 | Events by webhook: `events/subscribe` and `events/unsubscribe`, endpoint verification, Standard Webhooks signing, retries from the event log, re-authorisation at every delivery, SSRF checks at connect time; `listWebhookSubscriptions` for admins |
| 3.3.0 | The server asks for what's missing: `asks` on an operation, `INPUT_REQUIRED` with the questions and choices, a form per round over MCP elicitation, `INPUT_DECLINED`; `book` asks and offers the free times |

## 10. WebMCP standard and polyfill

```
WebMCP        — W3C Web Machine Learning CG draft standard (document.modelContext)
  └ NavWebMcp — this protocol: progressive tool disclosure, RBAC, composite operations
      └ AgentBridge — this repo's reference implementation of NavWebMcp
```

This project implements the WebMCP draft standard incubated by the W3C Web Machine Learning Community Group, and layers **NavWebMcp** — progressive tool disclosure, RBAC, and composite operations — on top of it. The polyfill (`@navwebmcp/webmcp-polyfill`, in `packages/webmcp-polyfill`) installs a full `ModelContextImpl` on `document.modelContext` for browsers that don't yet support it natively, and is a no-op once the standard ships. AgentBridge adds on top: `permission` scopes, RBAC, `requiresConfirmation` gates, audit logging, progressive disclosure, protocol versioning, and `executeBatch`.

## 11. The agent skill

Anyone implementing NavWebMcp — in this repo's stack or any other — should ship [`skills/navwebmcp-agent/`](../skills/navwebmcp-agent/SKILL.md) to their own agent. It is the consumer-side half of the protocol: how to connect efficiently, discover operations, choose between sequential/parallel/bulk invocation, prefer composite operations, and handle errors — independent of any specific server implementation. It carries its own `version` and a `protocol` compatibility range in its frontmatter, so it can be revised without implying the protocol changed. Copy the directory into `<your-repo>/.claude/skills/` or `~/.claude/skills/`.
