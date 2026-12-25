# NavWebMcp specification

**Version 3.13.1.** This is the normative definition of the NavWebMcp protocol. Where it and any other document in this repository disagree, this one wins. The guides ([protocol](../docs/protocol.md), [credits](../docs/credits.md), [UI components](../docs/ui-components-guide.md)) explain and give examples; the [agent skill](../skills/navwebmcp-agent/SKILL.md) is the consumer's side; [`CHANGELOG.md`](../CHANGELOG.md) says what changed when.

Machine-readable parts are in [`schemas/`](schemas/): JSON Schemas (draft-07) for the twelve always-on operations, the `Result` envelope, the error object, and the error-code catalogue. They are generated from the reference implementation (`npm run gen:spec`), and a test fails when they drift.

[The conformance kit](../lib/conformance/README.md) checks a running server against this document: `npm run conformance -- <url> --token <bearer>` from a checkout of this repository. Each rule below that it checks names the check, as **Check:** `id`.

## 1. Conventions

- **1.1** The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are to be read as in RFC 2119 and RFC 8174, when in capitals.
- **1.2** A **server** exposes one registry of **operations**. An operation has a name, an input schema, an output schema, a `permission` (`read` or `write`) and the `roles` that may call it. Role names are the server's own: any non-empty string, and the schemas in `spec/schemas/` accept any. Roles are ranked, and a higher role may call what a lower one may.
- **1.3** The **always-on operations** are the twelve in § 4. Every other operation is a **business operation**.
- **1.4** A **surface** is a way to reach the registry: MCP Streamable HTTP (§ 3), and optionally the in-page WebMCP `document.modelContext` (§ 13).
- **1.5** **Conformance.** A server conforms to this version when it meets every MUST in §§ 2–10 for the features it implements. §§ 3–8 are required of every server; §§ 9–12 apply to the optional features each one names, and a server that implements one of them MUST implement it as written. The conformance kit fails a server on a broken MUST and warns on a broken SHOULD.
- **1.6** (≥ 3.9.0) An operation's **visibility** is `public` (the default) or `internal`. A public operation is reachable on every surface its roles allow. An internal one is for the platform's own modules and services (§ 11.5): to every other caller it doesn't exist. A host that bundles its registry into the browser (for the in-page surface) SHOULD keep internal operations' definitions, guides and examples out of that bundle.

## 2. Versioning

- **2.1** A server MUST report `protocolVersion`, the semver of the NavWebMcp version it implements, in `getCapabilities` (§ 5.1). For this document it is `3.x`. **Check:** `cap.protocol-version`
- **2.2** On MCP, `serverInfo.version` MUST equal `protocolVersion`. **Check:** `conn.server-version`
- **2.3** A MINOR bump MUST only add: new optional fields, new operations, new optional features. Removing or changing the meaning of a field, an error code or an always-on operation's signature MUST be a MAJOR bump.
- **2.4** `getCapabilities` SHOULD return `spec: { version, path }`, the version of this specification the server conforms to and where on its origin it serves it (≥ 2.14.0). **Check:** `cap.spec`
- **2.5** `protocolVersion` is independent of the server's own build version and of `capabilityHash` (§ 5.2).

## 3. Transport and authentication

- **3.1** The MCP surface MUST be MCP Streamable HTTP. A server SHOULD speak the 2026-07-28 MCP revision (stateless, `server/discover`) and MAY also serve 2025-era clients that open with `initialize`. **Check:** `conn.connect`
- **3.2** A request without credentials MUST be answered HTTP 401. It SHOULD carry `WWW-Authenticate: Bearer resource_metadata="<url>"` naming the RFC 9728 protected resource metadata. **Check:** `auth.no-token`
- **3.3** A request with a token the server doesn't accept (malformed, expired, revoked, or for another audience) MUST be answered HTTP 401. **Check:** `auth.bad-token`
- **3.4** Tokens SHOULD be audience-bound to the MCP endpoint (RFC 8707) and SHOULD expire.
- **3.5** The server's agent instructions (MCP `instructions`) SHOULD tell the agent to call `getContext` and `getCapabilities` first, to gather every missing parameter before asking the user, and to ask once.
- **3.6** (≥ 3.9.0) A server with internal operations (1.6) MAY offer another service a transport of its own, authenticated with a credential that is neither a user's nor an agent's (a service token). That credential MUST NOT be accepted by the MCP surface (before 3.11.0; see 3.8), nor a user or agent token by the service transport. The reference host: `POST /api/service/call` with `Authorization: Bearer svc.…` and `{ name, params }`, answering the Result with the same HTTP statuses as its UI route.
- **3.7** (≥ 3.10.0) A server that lets services ask for confirmed writes (11.5) SHOULD let the service read where each stands by its `actionId` (pending, approved, declined, expired, and the outcome once it ran) over its own transport, and MAY also POST the outcome to a webhook registered for the service, signed per Standard Webhooks. The reference host: `GET /api/service/actions/<actionId>`, and a webhook given when the token is minted.
- **3.8** (≥ 3.11.0) A server that implements OAuth client credentials for services (11.6) MAY also accept a service's credential on the MCP surface. There the service has its service identity (11.5) limited to the **public** operations on its list: an internal operation stays reachable only over the service transport (3.6), and to the service on MCP it doesn't exist (6.9). The server MUST NOT send a service an elicitation (it has no user): a confirmed write answers `CONFIRMATION_REQUIRED` for its owner, as in 11.5, and an operation with a secure field is refused. A service's calls on MCP are audited as the service, on the `mcp` channel.

## 4. The always-on operations

- **4.1** These twelve operations MUST exist, MUST be callable by every authenticated caller, and MUST be listed in MCP `tools/list` on connect, before anything is loaded: **Check:** `list.always-on`

  | Operation | Group | Input / output schema |
  |---|---|---|
  | `getContext` | Preflight | [`operations/getContext.*`](schemas/operations/) |
  | `getCapabilities` | Preflight | [`operations/getCapabilities.*`](schemas/operations/) |
  | `explore` | Discovery | [`operations/explore.*`](schemas/operations/) |
  | `search` | Discovery | [`operations/search.*`](schemas/operations/) |
  | `describe_tool` | Discovery | [`operations/describe_tool.*`](schemas/operations/) |
  | `invoke` | Execution | [`operations/invoke.*`](schemas/operations/) |
  | `load_tools` | Session | [`operations/load_tools.*`](schemas/operations/) |
  | `unload_tools` | Session | [`operations/unload_tools.*`](schemas/operations/) |
  | `ui_list` | UI | [`operations/ui_list.*`](schemas/operations/) |
  | `ui_get_state` | UI | [`operations/ui_get_state.*`](schemas/operations/) |
  | `ui_set_state` | UI | [`operations/ui_set_state.*`](schemas/operations/) |
  | `ui_action` | UI | [`operations/ui_action.*`](schemas/operations/) |

- **4.2** On connect, `tools/list` MUST NOT list business operations the caller hasn't loaded (§ 6.6). This is progressive disclosure: the connect cost stays fixed however large the registry is. **Check:** `list.no-business-ops`
- **4.3** Each always-on operation's input MUST accept what its input schema in `schemas/operations/` accepts, and its output data MUST validate against its output schema. Servers MAY add optional output fields. **Check:** `cap.schema`, `ctx.schema`, `explore.schema`, `search.schema`, `describe.schema`, `ui.list-schema`
- **4.4** Input objects MUST be strict: an unknown key is `INVALID_INPUT` (§ 8). **Check:** `invoke.invalid-input`
- **4.5** (≥ 3.12.0) A UI component MAY name the `operation` whose data it shows. A server MUST NOT list such a component in `ui_list` to a caller that may not call that operation (its role, grants and denies, or its token's scope), and MUST answer `ui_get_state`, `ui_set_state` and `ui_action` on it with `FORBIDDEN` (`details[].path` `scope`) without relaying anything to the page.

## 5. Preflight and discovery

### 5.1 `getCapabilities`
- **5.1.1** It MUST return `protocolVersion`, `capabilityHash`, `count` and `tools`, one entry per operation the caller may call, each with `name`, `title`, `permission`, `roles`, `requiresConfirmation` and `credits`. `count` MUST equal the number of entries. **Check:** `cap.schema`, `cap.count`
- **5.1.2** It MUST list only what the caller may call: by role, by per-operation grants and denies, and by the token's scope (§ 11), the always-on operations included.
- **5.1.3** A write that accepts `idempotencyKey` (§ 9.1) MUST be marked `idempotent: true`.
- **5.1.4** (≥ 3.9.0) An internal operation (1.6) MUST NOT be listed, nor counted in `capabilityHash` (5.2), for any caller but a service whose identity lists it (11.5): adding or changing one MUST NOT change a public caller's hash. **Check:** `internal.hidden`

### 5.2 `capabilityHash`
- **5.2.1** It MUST be 8 lowercase hex characters. **Check:** `cap.hash-format`
- **5.2.2** It MUST be a content hash of the caller's visible operations (their names, input and output schemas, flags and credit cost), so it changes when and only when that set changes. Two calls with the same token and an unchanged registry MUST return the same hash. **Check:** `cap.hash-stable`

### 5.3 `getContext`
- **5.3.1** It MUST return `authenticated`, `role`, `user`, `locale`, `page`, and the platform clock: `now` (ISO 8601), `today` (`YYYY-MM-DD`) and `timezone` (IANA). Agents resolve relative dates against these, not their own clock. **Check:** `ctx.schema`, `ctx.clock` For a service (11.5) it MUST also return `service: { id }` (≥ 3.9.0); `user` is then null.

### 5.4 `explore`
- **5.4.1** With no path it MUST return the platform overview: the modules the caller can see. With a module path it MUST return that module's sub-modules and the functions in it the caller may call. **Check:** `explore.schema`, `explore.module`
- **5.4.2** It SHOULD accept wildcards (`x.*`, `*`) and an array of paths.

### 5.5 `search`
- **5.5.1** It MUST accept exactly one of `query` (free text, ranked best first) and `pattern` (a glob over `module/path/functionName`; a bare word means `**/*word*`). Both or neither MUST be `INVALID_INPUT`. **Check:** `search.schema`, `search.exactly-one`
- **5.5.2** Results MUST be scoped like `getCapabilities` (5.1.2, 5.1.4); so MUST `explore`'s, and `UNKNOWN_TOOL` suggestions (8.5).

### 5.6 `describe_tool`
- **5.6.1** It MUST accept one name or an array of names (the array form answers `{ tools }`). For each name it MUST return the operation's `inputSchema` and `outputSchema` as JSON Schema, its `permission`, `requiresConfirmation` and `credits`, or, per name, an `error` (`UNKNOWN_TOOL` with `suggestions`, or `FORBIDDEN`). **Check:** `describe.schema`, `describe.unknown`
- **5.6.2** It SHOULD return `sideEffects` for every write, and MAY return `preconditions`, `nextSteps`, `compensatedBy` and, on request, `examples`.
- **5.6.3** For an operation that asks for missing input (§ 9.4, ≥ 3.3.0), it MUST return `asks`: the fields a caller may leave out. For an operation that offers optional fields (§ 9.4.8, ≥ 3.7.0), it MUST return `offers`.
- **5.6.4** (≥ 3.9.0) For an internal operation the caller can't reach, it MUST answer as for a name that doesn't exist: `UNKNOWN_TOOL`, the same message, never `FORBIDDEN`. **Check:** `internal.hidden`

## 6. Invocation

- **6.1** `invoke({ name, args })` MUST return exactly the called operation's Result (§ 7), with no second envelope. **Check:** `invoke.single`
- **6.2** `invoke({ calls: [...] })` MUST return `{ results }`, one Result per call, in request order. Calls whose operations are parallel-safe MAY run concurrently; the others MUST run in order. **Check:** `invoke.batch`
- **6.3** **Dependent calls** (≥ 2.2.0). Any argument value MAY be `{ "$ref": "<i>.data.<path>" }`, where `i` is an earlier call's index and `<path>` uses keys and `[n]` indexes only. The call MUST wait for call `i` and receive the referenced value. **Check:** `invoke.ref`
- **6.4** If call `i` failed or the path doesn't resolve, the dependent call MUST NOT run and MUST fail with `DEPENDENCY_FAILED`. **Check:** `invoke.ref-missing`
- **6.5** A `$ref` that doesn't parse, or points at the same or a later call, MUST fail the whole batch with `INVALID_INPUT` before anything runs. **Check:** `invoke.ref-forward`
- **6.6** `load_tools([names])` MUST make those operations native MCP tools for this caller and return the loaded set as `loaded`; `unload_tools([names])` MUST remove them and return what is still loaded. **Check:** `load.roundtrip`
- **6.7** Invoking an operation by any route (`invoke`, a loaded native tool, a composite) MUST apply the same checks: role (for a service, its list, 11.5), scope, input validation, confirmation, and credits where calls are metered.
- **6.8** A request MUST NOT nest more than 3 levels or run more than 200 operations; past either it MUST fail with `FANOUT_LIMIT`. (≥ 3.11.3) A server SHOULD also bound the results the calls under one request produce together, and refuse the rest with `FANOUT_LIMIT`; the reference server allows 4 MB.
- **6.9** (≥ 3.9.0) A call to an internal operation (1.6) the caller can't reach MUST fail with `UNKNOWN_TOOL`, as a missing name, on every surface: an MCP tool call, `invoke` (single or in a batch: `invoke` calls for its caller), `load_tools`, the in-page surface. A composite MAY call an internal operation for its caller; the operation's `roles` still apply to that caller. **Check:** `internal.hidden`
- **6.10** (≥ 3.9.0) A composite MUST declare the internal operations it calls (`uses`); a nested call MAY reach an internal operation the caller can't only when the operation running it declares it. Any other nested call, under `invoke` or under an operation that runs a name its caller gave, sees exactly the caller's view. A failure going back to a caller MUST NOT name an internal operation the caller can't reach, unless the caller named it itself: such a failure becomes `HANDLER_ERROR` (keeping `FORBIDDEN`, `HANDLER_TIMEOUT`, `IDEMPOTENCY_IN_PROGRESS`, `RATE_LIMITED` and `FANOUT_LIMIT`) without its details, hint or suggestions. Other records shown to such a caller (an activity feed, audit queries) MUST NOT name it either.

## 7. The Result envelope

- **7.1** Every operation MUST return a Result: `{ success: true, data }` or `{ success: false, error }`. Schema: [`result.schema.json`](schemas/result.schema.json); a batch: [`batch-result.schema.json`](schemas/batch-result.schema.json). **Check:** `invoke.single`, `invoke.batch`
- **7.2** A Result MAY carry `credits` (§ 12) and, on a replayed write, `idempotency: { key, replayed: true }` (§ 9.1).
- **7.3** On MCP, a Result maps onto the tool result. A success carries `data` as the text block (JSON) and as `structuredContent`; a failure sets `isError: true` and carries the error object as the text block. `credits` and `idempotency` travel in `_meta["navwebmcp/credits"]` and `_meta["navwebmcp/idempotency"]`; a credit hint or a replay MAY also add a short text block after the first. `invoke` follows the same mapping, so a single `invoke` is indistinguishable from calling the operation natively, and a batch's data is `{ results }` with full Results inside. **Check:** `invoke.single`

## 8. Errors

- **8.1** Every error MUST have `code`, `message` and `retryable`, on every surface. It MAY have `details` (`[{ path, message }]`), `hint`, `suggestions`, `requestId`, `callId`, `confirmation` and `input` (§ 9.4). Schema: [`error.schema.json`](schemas/error.schema.json). **Check:** `errors.shape`
- **8.2** The protocol codes and their `retryable` value are in [`error-codes.json`](schemas/error-codes.json). A server MUST use those codes for those meanings and MUST set `retryable` as listed, with one exception: `HANDLER_TIMEOUT` is retryable when the call carried an `idempotencyKey`. **Check:** `errors.retryable`
- **8.3** Operations MAY add domain codes (`NO_AVAILABILITY`, …). A domain code MUST NOT reuse a protocol code's name and SHOULD default to `retryable: false`.
- **8.4** `INVALID_INPUT` MUST list each bad field in `details`, `path` dot-joined (`""` for the root). **Check:** `invoke.invalid-input`
- **8.5** `UNKNOWN_TOOL` SHOULD carry did-you-mean `suggestions`, drawn only from operations the caller may call. **Check:** `invoke.unknown`
- **8.6** A refusal by role or by token scope MUST be `FORBIDDEN`; by scope, `details[0].path` MUST start with `scope`.

## 9. Writes

### 9.1 Idempotency keys (optional feature, ≥ 2.1.0)
- **9.1.1** A server that implements it MUST accept an optional `idempotencyKey` (1–128 characters) on every write it marks `idempotent: true`.
- **9.1.2** The same key with the same arguments within the retention period (24 hours by default) MUST return the first Result with `idempotency: { key, replayed: true }` and MUST NOT write again. **Check:** `write.idempotent` (needs `--write-op`)
- **9.1.3** The same key with other arguments MUST be `IDEMPOTENCY_CONFLICT`; a call still running under it MUST be `IDEMPOTENCY_IN_PROGRESS`. A failed call MUST free its key.
- **9.1.4** On a multi-instance deployment two instances MUST NOT both run the same key.

### 9.2 Confirmation (≥ 2.6.0)
- **9.2.1** An operation with `requiresConfirmation: true` MUST NOT run without approval. Without it, the call MUST fail with `CONFIRMATION_REQUIRED` carrying `confirmation: { preview: { summary, data? }, token, expiresAt }`.
- **9.2.1a** An agent's approval MUST be the `confirmationToken` from that answer, or the user's answer to an elicitation (9.2.4). A bare `confirm: true` from an agent MUST be refused with `CONFIRMATION_REQUIRED` (≥ 3.0.0), unless the server is configured to accept it; a server that accepts it MUST audit the approval as asserted by the agent. A person approving in the server's own UI is not affected.
- **9.2.2** The token MUST approve exactly one call: this caller, this operation, these arguments, once, before `expiresAt`. A token that doesn't match MUST be `CONFIRMATION_STALE`, with a new preview and token.
- **9.2.3** The preview MUST be computed without writing. If the action is impossible, that failure MUST be the answer instead of a confirmation.
- **9.2.4** Where the MCP client declares `elicitation`, the server MAY ask the user itself; a refusal MUST be `CONFIRMATION_DENIED`. It MUST use only the modes the client declared: `form` and `url`, where an empty `elicitation` object means form only (≥ 3.6.0). **Check:** `confirm.modes`
- **9.2.5** (≥ 3.6.0) A `requiresConfirmation` operation MUST say who approves an agent's call, as `approval` in `describe_tool` and `getCapabilities`: `"client"` (the default) or `"site"`. A `"site"` write MUST run for an agent only after the signed-in user approved it on the server's own page:
  - its `CONFIRMATION_REQUIRED` and dry-run `confirmation` MUST carry `approvalUrl`, a URL that names the approval by a random id and nothing about the user;
  - its token, and an answer to a form elicitation, MUST NOT run it until that approval is recorded; until then the answer MUST be `CONFIRMATION_REQUIRED` again, with the same token and `approvalUrl`; a decline on the page MUST be `CONFIRMATION_DENIED`; an agent's `confirm: true` MUST NOT run it, whatever the server's configuration;
  - the page MUST show the preview, MUST let only the user the approval was made for decide (MCP elicitation, "Phishing"), once, before it expires, and MUST take the decision only from its own origin;
  - where the client declares `url` mode, the server SHOULD send the page as a URL elicitation, and a retried call MAY wait a short time for the decision;
  - the approval MUST be audited as `approvedBy: "user-site"`. A person in the server's own UI approves as before (9.2.1a); (≥ 3.12.1) an agent running in the server's own page (WebMCP) is an agent, not that person: its call waits for the site's page like any other;
  - (≥ 3.8.0) the server MAY run the approved write itself and announce it (9.4.12).
  - (≥ 3.10.0) a service's call (11.5) MUST be handled as `"site"`, whatever the operation says, and its approval decided only by the person its identity names as owner, never by the service.

  **Check:** `confirm.modes` (needs `--site-op`)

### 9.3 `dryRun` (≥ 2.6.0)
- **9.3.1** Every server-side write MUST accept `dryRun: true`: the same checks as a real call, then only the preview, returning `{ dryRun: true, preview, confirmation? }`. Nothing is written and no idempotency key is claimed. **Check:** `write.dry-run` (needs `--write-op`)

### 9.4 Asking for missing input (optional feature, ≥ 3.3.0)
An operation can name fields the server asks for when a caller doesn't know them yet (the free times, say), instead of requiring the caller to find them out first.
- **9.4.1** Those fields MUST be optional in every published input schema (`tools/list`, `describe_tool`, WebMCP), and `describe_tool` MUST list them in `asks` (5.6.3).
- **9.4.2** A call that leaves out one or more of them, with every other field valid, MUST NOT run the operation, claim an idempotency key or mint a confirmation token. It MUST fail with `INPUT_REQUIRED` carrying `input: { known, ask, later }`:
  - `known`: the validated arguments the call carried;
  - `ask`: every missing asked field whose question doesn't depend on another missing field, each as `{ field, prompt, schema, options? }`, with `schema` the field's JSON Schema and `options` (`[{ value, label, description? }]`) where the server can work out the values;
  - `later`: the other missing asked fields.

  **Check:** `input.gather` (needs `--gather-op`)
- **9.4.3** A field that is present but invalid, and a missing field the operation doesn't ask for, MUST still be `INVALID_INPUT` (8.4).
- **9.4.4** Working out `options` MAY run other operations; they MUST run as the caller, with the same checks (6.7). When that fails (no free time that day), the failure MUST be the answer instead.
- **9.4.5** A call with `known` plus an answer for each field in `ask` MUST behave as any call with those arguments: it runs, or answers `INPUT_REQUIRED` for the next round.
- **9.4.6** Where the MCP client declares `elicitation` with form mode, the server MAY ask the user itself, one form per round, and continue the call with the answers; a refusal MUST be `INPUT_DECLINED`. Inside an `invoke` batch, an item's `INPUT_REQUIRED` MUST be returned as is.
- **9.4.7** (≥ 3.6.0) An `ask` item MAY carry `default`, a suggested answer to offer pre-filled; the caller may send another.
- **9.4.8** (≥ 3.7.0) An operation MAY name optional fields to **offer**: ones a person sees on the site's own form (a comment) but an agent would only ask about if the user raised them. They MUST stay optional, MUST NOT also be asked fields, and `describe_tool` MUST list them in `offers` (5.6.3). The operation MUST also accept the boolean control field `offersShown`, which never reaches the handler.
- **9.4.9** A call from an agent that leaves out an offered field, without `offersShown: true` and not a `dryRun`, MUST answer `INPUT_REQUIRED` as in 9.4.2 (and MUST NOT run, claim a key or mint a token), with `input.offer`: each missing offered field as `{ field, prompt, schema, default? }`. `ask` MAY be empty. `known` MUST include `offersShown: true`, so a re-call with `known` plus the answers is never offered again. When the call also leaves out asked fields, the offers MUST come in the same round. Calls a person makes in the site's own UI, and calls an operation makes for itself (not `invoke`), MUST NOT be offered.

  **Check:** `input.offer` (needs `--offer-op`)
- **9.4.10** With form-mode elicitation (9.4.6), offered fields MUST be in the same form but not required; a field left empty MUST be treated as left out.
- **9.4.11** (≥ 3.8.0) Secure input. A field whose value must never pass through the client or the model (a card, a wallet payment) MAY be asked as **secure**:
  - its published schema MUST accept only a reference string (`^sec_[0-9a-f]{32}$`), and its description SHOULD say not to ask the user for it in the chat;
  - it MUST be asked only once every other asked field is known; until then it is in `later`;
  - its `ask` item MUST carry `mode: "url"`, `url` (the server's own page, named by a random id and nothing about the user), `ref` and `expiresAt`, and MUST NOT carry `options` or `default`; the user enters the value on that page, which MUST let only the user it was made for submit, once, before it expires, and only from its own origin;
  - the caller re-calls with the field set to `ref`. The server MUST resolve the reference only for the same user, agent client, operation and other arguments, once, after the user finished on the page, and MUST hand the operation the resolved value in its place. Before the user finished, the answer MUST be `SECURE_INPUT_PENDING` (retryable) with the same `ask`; a reference that was cancelled or expired MUST be `SECURE_INPUT_EXPIRED`; a reference already used MUST answer with that run's outcome (9.4.12) and MUST NOT run the operation again; any other value MUST be `SECURE_INPUT_INVALID`, which MUST NOT echo the value;
  - the value, and a secret sent in its place by mistake, MUST NOT be recorded in the audit trail, the activity feed or telemetry;
  - it MUST NOT be asked as a form elicitation. Where the MCP client declares `url` mode, the server SHOULD send the page as a URL elicitation, fill in the reference itself on the retried call, and MAY wait a short time for the user; a refusal to open it MUST be `INPUT_DECLINED`. Every other client gets the `INPUT_REQUIRED`, for the agent to give the user the `url`.

  **Check:** `input.secure` (needs `--secure-op`)
- **9.4.12** (≥ 3.8.0) Actions the server finishes. A server MAY record the call that opened a secure page (9.4.11) or a site approval (9.2.5) — its operation, its arguments and its caller (role, scope, principal, agent client; never a bearer token) — and run it itself once the user finishes on the page. It then:
  - MUST say so with `actionId`, on the `ask` item or on `confirmation` (not on a dry run's, which records no call);
  - MUST run it as that caller, after checking again that the agent client and its session are not revoked and taking the user's role as it is now, with every other check of a normal call;
  - MUST run it at most once, whether from the page or from a retry with the `ref` or `confirmationToken`, and MUST answer every such retry with that run's outcome, audited as a replay;
  - MUST announce how it ended, and a decline or cancel on the page, as one `action.completed` event (MCP Events: poll, push or webhook, § 13) carrying `{ actionId, kind: "payment" | "approval", operation, status: "succeeded" | "failed" | "declined" | "cancelled", clientId, result? | error? }`, deliverable only to that user's agent client that made the call, whatever its role.

  An agent that receives `action.completed` needs neither the `ref` nor the `confirmationToken`.

## 10. Lists and output options

### 10.1 Paging and field selection (optional feature, ≥ 2.7.0)
- **10.1.1** A paged list operation MUST return the full list when called without `limit`, `cursor` and `fields`.
- **10.1.2** With `limit` (1–200) it MUST return at most that many items and, when there are more, `nextCursor`. A `cursor` MUST continue right after the last item returned, and MUST be refused with `INVALID_INPUT` (`details[0].path: "cursor"`) when tampered with or sent with other filters. **Check:** `list.paging` (needs `--list-op`)
- **10.1.3** `fields` MUST keep only those item properties plus the id; an unknown name MUST be `INVALID_INPUT`.

### 10.2 Compact text (optional feature, ≥ 2.3.0)
- **10.2.1** `?format=compact`, the `X-NavWebMcp-Format: compact` header (which wins), or `_meta["navwebmcp/format"]` MUST change only the text block's whitespace.

### 10.3 People's free text (≥ 2.9.0; wrapped by default on MCP since 3.0.0)
- **10.3.1** Output fields holding free text a person wrote SHOULD be marked untrusted in their schema. On MCP each such field MUST arrive as `{ untrusted: string }`, in `structuredContent`, the text block, and the published schemas, unless the connection opts out with `?untrusted=plain` or `X-NavWebMcp-Untrusted: plain` (the header wins); then it MUST be a plain string. `?untrusted=wrap` and `X-NavWebMcp-Untrusted: wrap` stay accepted.
- **10.3.2** (≥ 3.13.0) On a wrapping connection the server MUST also wrap: marked fields at every depth `invoke` allows (single and batch, in any mix); a confirmation's `preview.data` wherever it appears (`CONFIRMATION_REQUIRED`, `CONFIRMATION_STALE`, a dry run, inside `invoke`), read through the operation's declared preview schema; and every string of data it can't tie to an operation's schema, or of a preview with no declared schema. A field MAY be marked as untrusted at any depth (`UntrustedAny`): every string inside it is wrapped. The WebMCP `untrustedContentHint` MUST be true for every operation whose output schema has a marked field at any depth.

## 11. Access

- **11.1** Every operation call MUST be checked against the caller's role and, where present, per-operation grants and denies; a deny wins. The always-on operations can't be denied.
- **11.2** **Scoped agent tokens** (optional feature, ≥ 2.10.0): a token MAY carry a scope (`permissions`, `modules`, `operations`, `limits`) that only narrows. It MUST be enforced on every call, nested ones included, and discovery (§ 5) MUST show only what it allows. `limits.maxCallsPerHour`, once reached, MUST be `RATE_LIMITED`.
- **11.3** **OAuth** (optional feature, ≥ 2.12.0): a server that acts as its own authorization server MUST follow the MCP authorization specification (2026-07-28): RFC 8414 and RFC 9728 metadata, PKCE S256, RFC 8707 `resource`, RFC 9207 `iss`.
- **11.4** **Enterprise-managed authorization** (optional feature, ≥ 2.13.0): a server that implements `io.modelcontextprotocol/enterprise-managed-authorization` MUST validate ID-JAGs as draft-ietf-oauth-identity-assertion-authz-grant § 4.4.1 requires and MUST advertise `urn:ietf:params:oauth:grant-profile:id-jag` in `authorization_grant_profiles_supported`.
- **11.5** **Services** (optional feature, ≥ 3.9.0): a caller authenticated as another service (3.6) has a service identity naming the operations it may call, internal or public. It MUST be refused anything else (an unlisted internal operation as in 6.9, an unlisted public one with `FORBIDDEN`), except the always-on operations, which MUST show it exactly what it may call, and the steps a listed composite declares in `uses` (6.10). It MUST be refused, with `FORBIDDEN`, every operation with a secure field (9.4.11), listed or not, and no secure page is ever opened for it. (≥ 3.10.0) A confirmed operation (`requiresConfirmation`, § 9.2) it lists and calls itself MAY be asked for when its identity names an owner: the answer is `CONFIRMATION_REQUIRED` with `approvalUrl` and `actionId`, approved only on the site by that owner (9.2.5), and it MUST NOT run on anything the service itself sends (`confirm: true`, a `dryRun`'s token, the token before approval). Once approved it runs as the service, whose list is checked again, and is refused if the service's credentials were revoked since it asked. (≥ 3.12.1) A server SHOULD answer a service's request identical to one still waiting (same operation and arguments) with that same approval rather than a new one, SHOULD limit the requests one service has waiting (`RATE_LIMITED`), and a service's `dryRun` MUST NOT queue anything for its owner. Without an owner, or as a step nested in a composite, a confirmed operation MUST be refused with `FORBIDDEN`. (Before 3.10.0 every confirmed operation was refused to services.) Roles, grants, denies and token scopes don't apply to it. Its calls MUST be audited, as the service; they need not be metered (§ 12), and a server SHOULD limit them per service (calls per hour, `RATE_LIMITED`; requests in progress) and SHOULD let an administrator revoke a service's credentials.
- **11.6** **OAuth client credentials for services** (optional feature, ≥ 3.11.0; `io.modelcontextprotocol/oauth-client-credentials`): a server that acts as its own authorization server (11.3) MAY let a service registered by an administrator (a **service client**: its service identity, 11.5, and how it authenticates) get its own short-lived service credentials with `grant_type=client_credentials` (RFC 6749 § 4.4). Such a server MUST advertise `client_credentials` in `grant_types_supported` and the extension in `server/discover` and in its authorization server metadata `extensions`. It MUST accept, and SHOULD recommend, a JWT client assertion (RFC 7523 § 2.2, `private_key_jwt`): `iss` and `sub` the client_id, `aud` the token endpoint (or the issuer), signed with one of the client's registered public keys under an asymmetric algorithm (listed in `token_endpoint_auth_signing_alg_values_supported`), short-lived (minutes), and each `jti` accepted once. It MAY accept a client secret (`client_secret_basic`, `client_secret_post`), which it MUST store only hashed and SHOULD let an administrator rotate. A service client MUST be refused every other grant, and every other client this one (`unauthorized_client`). `scope`, when present, is a space-separated list of operation names that MUST only narrow the client's list (`invalid_scope` otherwise); `resource`, when present, MUST be this server's MCP endpoint or service transport (`invalid_target`). No refresh token is issued. The credential issued MUST be refused once an administrator deletes the client or revokes the service, on its next call. Each issuance and refusal SHOULD be audited as the service.

## 12. Credits (optional feature, ≥ 1.4.0)

- **12.1** A server that meters calls MUST refuse an over-budget call before running it, with `INSUFFICIENT_CREDITS` (retryable) and `credits.retryAfterMs`.
- **12.2** It SHOULD attach `credits` to a Result only when the caller should change what it's doing, so a steady-state call costs no tokens.
- **12.3** `getCapabilities` and `describe_tool` MUST report each operation's base cost as `credits`.

## 13. Extensions and the in-page surface

- **13.1** A server MAY offer the MCP Events extension (`io.modelcontextprotocol/events`), Skills over MCP (`io.modelcontextprotocol/skills`), MCP Apps (`io.modelcontextprotocol/ui`, ≥ 3.1.0), enterprise-managed authorization and OAuth client credentials (≥ 3.11.0); it MUST advertise each one it offers in `server/discover` capabilities.

### 13.4 Events by webhook (optional feature, ≥ 3.4.0)
A server that offers Events MAY offer webhook delivery, as in the Events extension (SEP-3415, `specification/beta/events`); these rules are the parts this protocol adds or pins down.
- **13.4.1** `events/list` MUST list `"webhook"` in an event type's `delivery` exactly when `events/subscribe` accepts it. **Check:** `events.webhook` (needs `--webhook-event`)
- **13.4.2** `events/subscribe` MUST require an authenticated principal, an `https` `delivery.url` and a `whsec_` `delivery.secret` (24–64 bytes), and MUST apply the same role, token scope and argument checks as `events/poll`.
- **13.4.3** Before the first delivery to a `(principal, url)`, the server MUST verify the endpoint with a signed `verification` challenge the endpoint echoes; a failure is `-32027` with `data.reason`. **Check:** `events.webhook`
- **13.4.4** Every POST MUST carry `webhook-id`, `webhook-timestamp`, `webhook-signature` (Standard Webhooks, HMAC-SHA256 with the client's secret) and `X-MCP-Subscription-Id`. An event's body MUST be an `EventOccurrence` whose `cursor` is a safe watermark. **Check:** `events.webhook`
- **13.4.5** The server MUST re-check the subscriber before every delivery (grant unexpired, agent client and authorising session not revoked, role and scope still allow the type, a customer only its own records), and MUST end a subscription that fails with a signed `terminated` envelope.
- **13.4.6** The server MUST validate the destination address at delivery time and connect to the address it validated, and MUST NOT follow redirects.
- **13.4.7** A grant is always finite: `refreshBefore` is never `null` (between 1 minute and 24 hours; 1 hour by default). (≥ 3.12.3) It MUST NOT be later than the expiry of the token that created or last refreshed it; refreshing with a newer token extends it.
- **13.4.9** (≥ 3.12.3) A service (11.5) MUST NOT hold an events subscription: `events/subscribe`, `events/unsubscribe`, `events/poll` and `events/stream` MUST refuse it with `-32024`, on every control path, before any slot, verification request or record, and delivery MUST end a subscription held under a service's identity. Every control path MUST admit `events/subscribe` and `events/unsubscribe` through credits (§ 12) first.
- **13.4.10** (≥ 3.12.3) An event type is listed, subscribable and delivered only while the caller, with their current grants, denies and token scope, may call one of the read operations that expose its data. The re-checks of 13.4.5 and 13.5.4 MUST use the person's access as it is then.
- **13.4.8** Each event is retried on its own with backoff, at most 5 attempts within 15 minutes; `410` and `413` are not retried. Delivery is at least once: receivers drop duplicates by `webhook-id`, and by `eventId` within a subscription.

### 13.5 Events by push (optional feature, ≥ 3.5.0)
A server that offers Events MAY offer push delivery (`events/stream`), as in the Events extension; these rules are the parts this protocol adds or pins down.
- **13.5.1** `events/list` MUST list `"push"` in an event type's `delivery` exactly when `events/stream` accepts it. A subscription `events/poll` would refuse (role, token scope, arguments, cursor) MUST be refused the same way, as a JSON-RPC error before any notification. **Check:** `events.push`
- **13.5.2** The first message on the stream MUST be `notifications/events/active` with `cursor`, `truncated` and the granted `heartbeatMs`; every `notifications/events/*` message MUST carry the request id in `_meta["io.modelcontextprotocol/subscriptionId"]`; the server MUST send `notifications/events/heartbeat` with a `cursor` whenever `heartbeatMs` passes without another message. **Check:** `events.push`
- **13.5.3** A server MAY end a stream itself (a serverless function's time limit); it then SHOULD send the empty final result, and every cursor it sent MUST be safe to resume from. Clients resume with their last cursor. Push and poll cursors are interchangeable.
- **13.5.4** The server MUST re-check the subscriber while the stream is open (agent client and authorising session not revoked, role and scope still allow the type, a customer only its own records), and MUST end a stream that fails with `notifications/events/terminated`.
- **13.5.5** `events/stream` MUST be exempt from general caps on concurrent requests; a server MAY bound open streams on their own, answering `-32025` with `data.limit: "streams"`. It MUST be sent on its own, not in a JSON-RPC batch.
- **13.5.6** The server MUST stop a stream when the client aborts the request. A server SHOULD also stop it on `notifications/cancelled` naming the request (2025-era clients cancel that way and leave the request open); a stateless server that receives it elsewhere MAY let the stream run to its own close.

### 13.3 MCP Apps (optional feature, ≥ 3.1.0)
- **13.3.1** A client is an Apps host when it declares `io.modelcontextprotocol/ui` with `text/html;profile=mcp-app` among its `mimeTypes`: in a request's client capabilities (2026-07-28), or in `initialize` (2025-era clients; a stateless server SHOULD remember that per bearer token). Only Apps hosts MAY be given the tools below; every other client's `tools/list` MUST be unchanged.
- **13.3.2** A tool whose result has a view MUST carry `_meta.ui.resourceUri`, a `ui://` URI the server serves through `resources/read` as `text/html;profile=mcp-app`. A tool only a view calls MUST carry `_meta.ui.visibility: ["app"]`.
- **13.3.3** A call from a view is an ordinary `tools/call` on the user's connection: it MUST pass the same checks as any other call (role, scope, input, confirmation, credits) and be audited the same way (§ 6.7). A view MUST NOT receive a token or a session of its own.
- **13.3.4** A view that changes something MUST use the server's confirmation flow (§ 9.2): the preview first, the `confirmationToken` only on the user's action in the view.
- **13.3.5** A server SHOULD serve views that load nothing from outside the host's sandbox (no `_meta.ui.csp` domains).
- **13.3.6** (≥ 3.2.0) A server MAY offer Apps hosts a review tool that shows a write's preview in a view for the user to approve. It MUST run the write's checks and preview without running the write (a dry run), and SHOULD give the `confirmationToken` to the view only, in the result's `_meta`, not in the content the model reads; the write then runs only when the user approves in the view.
- **13.2** A server MAY expose the registry in the page through WebMCP `document.modelContext`. If it does, the same operations, schemas, checks and Results (§§ 4–9) MUST apply there.

## Appendix A. Schemas

| File | What it describes |
|---|---|
| [`result.schema.json`](schemas/result.schema.json) | Any operation's Result, the data left open |
| [`batch-result.schema.json`](schemas/batch-result.schema.json) | `invoke({ calls })`'s `{ results }` |
| [`error.schema.json`](schemas/error.schema.json) | The error object |
| [`error-codes.json`](schemas/error-codes.json) | Protocol error codes: `retryable` and the default hint |
| `operations/<name>.input.schema.json`, `operations/<name>.output.schema.json` | Each always-on operation's input, and its success `data` |

## Appendix B. Conformance checks

| Check | Rule | Needs |
|---|---|---|
| `auth.no-token` | 3.2 | |
| `auth.bad-token` | 3.3 | |
| `conn.connect` | 3.1 | |
| `conn.server-version` | 2.2 | |
| `list.always-on` | 4.1 | |
| `list.no-business-ops` | 4.2 | |
| `cap.schema`, `cap.count` | 4.3, 5.1.1 | |
| `cap.protocol-version` | 2.1 | |
| `cap.spec` | 2.4 (SHOULD) | |
| `cap.hash-format`, `cap.hash-stable` | 5.2 | |
| `ctx.schema`, `ctx.clock` | 5.3.1 | |
| `explore.schema`, `explore.module` | 5.4.1 | |
| `search.schema`, `search.exactly-one` | 5.5.1 | |
| `describe.schema`, `describe.unknown` | 5.6.1 | |
| `invoke.single` | 6.1, 7.1 | |
| `invoke.batch` | 6.2, 7.1 | |
| `invoke.ref`, `invoke.ref-missing`, `invoke.ref-forward` | 6.3–6.5 | |
| `invoke.unknown` | 8.5 (SHOULD) | |
| `invoke.invalid-input` | 4.4, 8.4 | |
| `load.roundtrip` | 6.6 | |
| `ui.list-schema` | 4.3 | |
| `errors.shape`, `errors.retryable` | 8.1, 8.2 (every error seen during the run) | |
| `write.dry-run` | 9.3.1 | `--write-op` |
| `write.idempotent` | 9.1.2 | `--write-op`, an operation marked `idempotent` |
| `list.paging` | 10.1.2 | `--list-op` |
| `input.gather` | 9.4.2 | `--gather-op`, an operation that lists `asks` |
| `input.offer` | 9.4.9 | `--offer-op`, an operation that lists `offers`, and its other arguments in `--offer-args` |
| `input.secure` | 9.4.11 | `--secure-op`, `--secure-args` (an operation with a secure asked field; it never runs) |
| `events.webhook` | 13.4.1, 13.4.3, 13.4.4 | `--webhook-event`, `--webhook-op` (a write that emits it); the kit runs a receiver on `--webhook-port`, which the server must be allowed to reach |
| `events.push` | 13.5.1, 13.5.2 | runs by default; `--push-op` (a write that emits the event) also checks a delivery |
| `internal.hidden` | 5.1.4, 5.6.4, 6.9 | `--internal-op` (the name of an internal operation, which the token must not reach) |
| `confirm.modes` | 9.2.4, 9.2.5 | runs by default (no form to a URL-only client); `--site-op`, `--site-args` (a write with `approval: "site"`) also check its token waits for the site |
| `oauth.client-credentials` | 11.6, 3.8 | runs when the server's authorization server metadata advertises `client_credentials`; `--service-client <id>:<secret>` (a service client) also gets a token and connects to MCP with it |
