# @navwebmcp/server

The core of a [NavWebMcp](../../spec/SPEC.md) server. You write operations; it serves them to AI agents and to your own UI through one path. It provides:

- **One registry of operations.** Each has Zod input and output schemas, a `permission`, the `roles` that may call it, and optional confirmation, paging, a preview and an audit hint.
- **One `execute()`**, the same for every caller. It checks the role and the token's scope, validates input strictly, asks for confirmation, applies idempotency keys and credits, enforces the deadline, checks the output, and records the call.
- **The twelve always-on operations:**
  - `explore`, `search`, `describe_tool`, `invoke` (batches with `$ref`), `load_tools`, `unload_tools`, `getContext` and `getCapabilities`;
  - `ui_list`, `ui_get_state`, `ui_set_state` and `ui_action`.
- **Two surfaces:**
  - MCP tools for the official MCP SDK, with [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) views for hosts that render them (`@navwebmcp/server/mcp`);
  - the in-page WebMCP bridge on `document.modelContext` (`@navwebmcp/server/webmcp`).
- **The result and error types:** the `Result` envelope, `ProtocolError` with `retryable` and `hint`, and the protocol's error codes.
- **`UntrustedText()`**, for fields that hold text a person wrote: agents get it wrapped as `{ untrusted: "…" }`.

It implements NavWebMcp protocol **3.3.0** (`PROTOCOL_VERSION`). The package's own version is separate.

```bash
npm install @navwebmcp/server zod
```

`zod` 4 is a peer dependency. For the MCP surface (`/mcp`), add both `@modelcontextprotocol/server` 2.x and `@modelcontextprotocol/ext-apps` 2.x: the entry point imports the Apps SDK even when no view is enabled, so without it the import fails with `ERR_MODULE_NOT_FOUND`. Neither is needed for the root entry point. It needs Node 18 or later. The root entry point works in the browser too, because the WebMCP bridge carries the registry into the page; keep server-only code out of your operations' imports for the same reason.

## Use

```ts
// lib/operations.ts
import { z } from "zod";
import { alwaysOnOperations, configure, defineOperation, ok, registerOperations } from "@navwebmcp/server";

configure({
  roles: ["viewer", "owner"], // lowest first; a higher role may call what a lower one may
  platform: { name: "Notes", description: "A note-taking app. Use explore() to see what it can do." },
  modules: [{ path: "notes", title: "Notes", description: "Read and delete notes." }],
  guides: { deleteNote: { sideEffects: "Deletes the note." } },
  user: (ctx) => ({ id: ctx.userId, displayName: lookUpName(ctx.userId) }),
});

registerOperations(
  ...alwaysOnOperations(),
  defineOperation({
    name: "listNotes", title: "List notes", description: "Every note.", module: "notes",
    permission: "read", roles: ["viewer"],
    inputSchema: {},
    outputSchema: { notes: z.array(z.object({ id: z.string(), text: z.string() })) },
    handler: async (_input, ctx) => ok({ notes: await db.notes(ctx.userId) }),
  }),
);
```

Call `configure()` before `alwaysOnOperations()`, because the always-on operations take their roles from it. To make TypeScript check your role names, add them to the register:

```ts
declare module "@navwebmcp/server" {
  interface NavWebMcpRegister { role: "viewer" | "owner" }
}
```

Without that, `Role` is `string`. The default ladder is `customer`, `support`, `admin`.

The registry is module state, so your app must load exactly one copy of the package (`npm ls @navwebmcp/server` shows one). A dev server that re-evaluates your operations file should empty `registry` before registering again.

### Call it

```ts
import { execute, executeDetailed } from "@navwebmcp/server";

const result = await execute("listNotes", {}, { userId: "u_1", role: "viewer", token: "" });
// { success: true, data: { notes: [...] } }, or { success: false, error: { code, message, retryable, hint, ... } }
```

`executeDetailed` also returns the `stage` where a call stopped (`lookup`, `rbac`, `scope`, `rate`, `credits`, `input`, `idempotency`, `confirmation` or `handler`) and the credit state. A surface uses them to map failures to its own status codes. An HTTP endpoint such as `POST /api/call` is about twenty lines around it.

### Confirmation

An operation with `requiresConfirmation: true` doesn't run on the first call. It answers `CONFIRMATION_REQUIRED` with a preview and a `confirmationToken` bound to those exact arguments; the same call with the token runs it. An agent's bare `confirm: true` is no approval. `REQUIRE_CONFIRMATION_TOKEN=false` restores the older behaviour, where it was. On MCP, a client that supports elicitation is asked directly instead.

### Asking for missing input (≥ 3.3.0)

An operation can name fields the server asks for, so a caller that doesn't know them yet still calls it:

```ts
defineOperation({
  name: "sendGift", /* … */
  inputSchema: { to: z.string(), item: z.string() },
  asks: {
    to: { prompt: "Who is the gift for?" },
    item: {
      prompt: "Which gift?",
      dependsOn: ["to"],   // asked once `to` is known
      options: async ({ to }, ctx) => ok((await wishesOf(to, ctx)).map((w) => ({ value: w, label: w }))),
    },
  },
  handler: async ({ to, item }) => /* runs only with both */,
});
```

- The asked fields are published as optional, and `describe_tool` lists them in `asks`.
- A call without them doesn't run. It answers `INPUT_REQUIRED` with `input: { known, ask, later }`: what it got, the questions to ask now (with `options` where you provide them), and the fields the next round asks for. The caller re-calls with `known` plus the answers.
- `options` runs with the caller's context, so other operations it calls through `makeDispatch(ctx)` get the same role, scope and audit. Return a `fail(...)` when there's nothing to offer.
- On MCP, a 2026-07-28 client that supports elicitation gets one form per round instead, and the call continues with the answers. Declining is `INPUT_DECLINED`.
- `missingAsks(op, args)` tells a credits policy that a call is an asking round, so it can charge it as a read.

#### Offering optional fields (3.7.0)

An agent asks only for what an operation needs, so an optional field a person would see on your own form (a comment, say) never reaches the user. Name it in `offers`:

```ts
defineOperation({
  name: "book", /* … */
  inputSchema: { /* … */ comment: z.string().max(500).optional() },
  offers: { comment: { prompt: "Any comment for the restaurant?" } },
});
```

- The field must be optional, and not in `asks`. `describe_tool` lists it in `offers`, and the operation accepts `offersShown`, a control field that never reaches the handler.
- An agent's call (`actor.type === "agent"`, at the top level or through `invoke`) that leaves it out answers `INPUT_REQUIRED` once, with `input.offer` and `offersShown: true` in `input.known`. With missing asked fields too, it is the same round. People's own calls, a composite's nested calls and `dryRun` are never offered.
- On MCP, offered fields join the elicitation form as not required; an empty answer leaves the field out.
- `missingOffers(op, args, actor)` tells a credits policy that a call is an offer round.

### MCP (Next.js with `mcp-handler`)

```ts
// app/api/[transport]/route.ts
import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { PROTOCOL_VERSION } from "@navwebmcp/server";
import { registerMcpTools, withMcpAuthRole } from "@navwebmcp/server/mcp";
import "@/lib/operations"; // registers the operations

const mcp = createMcpHandler((server) => registerMcpTools(server, { afterCall: saveState }), {
  // The spec (2.2): serverInfo.version is the protocol version.
  serverInfo: { name: "notes", version: PROTOCOL_VERSION },
});
const withRole = withMcpAuthRole(mcp, (req) => req.auth?.extra?.role, (req) => req.auth?.token);
const handler = withMcpAuth(withRole, verifyBearer, { required: true });
export { handler as GET, handler as POST, handler as DELETE };
```

- `verifyBearer` returns the MCP `AuthInfo`, with `extra: { userId, role }`. It may also carry `scope`, a token scope that narrows what the role allows, and `principal`, the per-operation grants and denies.
- `tools/list` shows the always-on tools and whatever the caller loaded with `load_tools`, filtered by role and scope.
- People's free text (`UntrustedText()` fields) is wrapped as `{ untrusted }` by default; `?untrusted=plain` on the MCP URL, or the `X-NavWebMcp-Untrusted: plain` header, keeps plain strings.
- `registerMcpTools(server, options)` takes:
  - `afterCall`, which runs when each call is really done (the transport may answer first);
  - `onClient(clientId, name, version)`, the agent software behind each call;
  - `anonymousRole`.

### MCP Apps views

Hosts that render [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) can show a view next to a tool's result. You bring the views (self-contained HTML documents); the package lists them, serves them as `ui://` resources, and adds `show_dashboard` and `review_action`:

```ts
import { installApps } from "@navwebmcp/server/mcp";

installApps({
  views: {
    notes: { uri: "ui://notes/list", title: "Notes", description: "Notes as cards.", html: NOTES_HTML },
    confirm: { uri: "ui://notes/confirm", title: "Approve", description: "Approve a write.", html: CONFIRM_HTML },
  },
  viewOfOp: { listNotes: "notes" },   // these tools carry the view
  appActions: ["deleteNote"],         // only a view calls these: hidden from the model's tools/list
  reviewView: "confirm",              // review_action: the user approves a write in the chat
  // dashboardView: "report",         // show_dashboard: several reads as one view
});
```

The route tells the surface whether this request's client renders views, and serves the resources:

```ts
import { appsDeclared, isAppsHost, noteInitialize, registerAppsResources, setAppsHost } from "@navwebmcp/server/mcp";

// in createMcpHandler's callback, after registerMcpTools:
registerAppsResources(server, { origin: "https://notes.example" });
// in the route, once the request's JSON-RPC messages are read:
const said = appsDeclared(messages);
if (said.initialize !== undefined) noteInitialize(token, said.initialize); // 2025-era clients
setAppsHost(isAppsHost(token, said.request ?? said.initialize));
```

A view's clicks are ordinary `tools/call`s on the user's connection, so role, scope, credits, confirmation and audit apply. Without `installApps`, an Apps host gets the same tools as any other client. A 2025-era client's answer is remembered per token in memory; persist it across instances with `snapshotAppsHosts()` and `restoreAppsHosts()`.

### WebMCP (in the page)

```ts
import { AgentBridge } from "@navwebmcp/server/webmcp";
import { registry } from "@navwebmcp/server";

const bridge = new AgentBridge({ getUserId, getUserRole, onConfirmation: askTheUser });
for (const op of registry) bridge.register({ ...op, handler: (input) => postToServer(op.name, input) });
```

Every operation the user's role may call is registered on `document.modelContext`. Calls go to your server, which runs `execute()`, so the in-page agent gets the same checks as everyone else.

`onConfirmation` is required for any write that needs confirmation. When the server answers `CONFIRMATION_REQUIRED`, the bridge calls it with the server's preview, and only a `true` re-sends the call with the server's token. It is the only human check an in-page agent meets. Without it, every such write is refused with `CONFIRMATION_DENIED` (since 3.11.1; before, it was approved), and the bridge warns once in the console. A test or scripted page that means to approve everything passes `onConfirmation: "auto-approve"`.

## What you plug in

`execute()` reaches everything with state through ports. Each port has an in-memory default for one instance or for tests, and you install your own for production.

| Port | Install with | Default |
|---|---|---|
| Idempotency store (`idempotencyKey` on writes) | `installIdempotency(store)` | In memory |
| Confirmation tokens (signing key and one-use store) | `installConfirmation(port)` | In memory, with a random key per process |
| `maxCallsPerHour` counter for scoped tokens | `installCallCounter(counter)` | In memory |
| Credits: admission and settlement | `installCredits(port)` | None (calls aren't metered) |
| Audit trail, awaited per call | `installAuditRecorder(fn)` | None |
| Usage telemetry | `installTelemetry(fn)` | None |
| Activity feed, synchronous per call | `installCallLog(fn)` | None |
| Events emitted by writes | `installEvents({ log, sources })` | In-memory log, no sources |
| UI relay, for `ui_*` from MCP to an open tab | `installUiRelay(port)` | None (`ui_*` answer that no page is connected) |
| Store health: refuse writes while your shared store is unreachable | `installDegradedProbe(() => boolean)` | None (every write runs) |
| `load_tools` selections | `snapshotLoaded()`, `restoreLoaded()` | In memory |

**Settings** (environment variables): `OP_DEADLINE_MS` (per-call deadline, default 15 s), `REQUIRE_CONFIRMATION_TOKEN`, `IDEMPOTENCY_TTL_SECONDS`, `IDEMPOTENCY_PENDING_TTL_MS`, `EVENTS_RETENTION_SECONDS`, `EVENTS_MAX_PER_TYPE`.

## Not in this package

These are the host's job:
- sign-in and token minting;
- the stores behind the ports (Redis, a database);
- credit policy;
- the MCP Events and Skills extensions;
- the Apps views' documents;
- your operations.

The conformance kit (`npm run conformance` in the NavWebMcp repo) checks a running server against the spec.

## Example

```bash
npm run example   # node examples/run.mjs
```

It runs two operations and the always-on ones in memory: discovery, a confirmation round trip, a batch, and a refusal by role.
