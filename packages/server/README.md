# @navwebmcp/server

The core of a [NavWebMcp](../../spec/SPEC.md) server. You write operations; it serves them to AI agents and to your own UI through one path. It provides:

- **One registry of operations.** Each has Zod input and output schemas, a `permission`, the `roles` that may call it, and optional confirmation, paging, a preview and an audit hint.
- **One `execute()`**, the same for every caller. It checks the role and the token's scope, validates input strictly, asks for confirmation, applies idempotency keys and credits, enforces the deadline, checks the output, and records the call.
- **The twelve always-on operations:**
  - `explore`, `search`, `describe_tool`, `invoke` (batches with `$ref`), `load_tools`, `unload_tools`, `getContext` and `getCapabilities`;
  - `ui_list`, `ui_get_state`, `ui_set_state` and `ui_action`.
- **Two surfaces:**
  - MCP tools for the official MCP SDK (`@navwebmcp/server/mcp`);
  - the in-page WebMCP bridge on `document.modelContext` (`@navwebmcp/server/webmcp`).
- **The result and error types:** the `Result` envelope, `ProtocolError` with `retryable` and `hint`, and the protocol's error codes.

```bash
npm install @navwebmcp/server zod
```

`zod` 3 is a peer dependency. For the MCP surface, add `@modelcontextprotocol/server` 2.x. It needs Node 18 or later. The root entry point works in the browser too, because the WebMCP bridge carries the registry into the page.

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

### Call it

```ts
import { execute, executeDetailed } from "@navwebmcp/server";

const result = await execute("listNotes", {}, { userId: "u_1", role: "viewer", token: "" });
// { success: true, data: { notes: [...] } }, or { success: false, error: { code, message, retryable, hint, ... } }
```

`executeDetailed` also returns the `stage` where a call stopped (`lookup`, `rbac`, `scope`, `rate`, `credits`, `input`, `idempotency`, `confirmation` or `handler`) and the credit state. A surface uses them to map failures to its own status codes. An HTTP endpoint such as `POST /api/call` is about twenty lines around it.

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
- For a connection whose client supports it, a destructive call asks the user through MCP elicitation.
- `registerMcpTools(server, options)` takes:
  - `afterCall`, which runs when each call is really done;
  - `onClient(clientId, name, version)`;
  - `anonymousRole`.

### WebMCP (in the page)

```ts
import { AgentBridge } from "@navwebmcp/server/webmcp";
import { registry } from "@navwebmcp/server";

const bridge = new AgentBridge({ getUserId, getUserRole, onConfirmation: askTheUser });
for (const op of registry) bridge.register({ ...op, handler: (input) => postToServer(op.name, input) });
```

Every operation the user's role may call is registered on `document.modelContext`. Calls go to your server, which runs `execute()`, so the in-page agent gets the same checks as everyone else.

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
| `load_tools` selections | `snapshotLoaded()`, `restoreLoaded()` | In memory |

## Not in this package

These are the host's job:
- sign-in and token minting;
- the stores behind the ports (Redis, a database);
- credit policy;
- the MCP Events and Skills extensions;
- your operations.

The [conformance kit](../conformance/README.md) checks a running server against the spec.

## Example

```bash
npm run example   # node examples/run.mjs
```

It runs two operations and the always-on ones in memory: discovery, a confirmation round trip, a batch, and a refusal by role.
