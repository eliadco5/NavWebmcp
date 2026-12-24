# navwebmcp-conformance

Checks a running [NavWebMcp](../../spec/SPEC.md) server against the specification, over real MCP Streamable HTTP.

```bash
npm run conformance -- https://your-server.example --token "$TOKEN"
```

```
NavWebMcp conformance: https://your-server.example/api/mcp (modern era, 42 checks)
  ok   auth.no-token          §3.2
  ok   conn.connect           §3.1
  ok   list.always-on         §4.1
  …
  skip write.dry-run          §9.3.1       needs --write-op

31 passed, 0 failed, 0 warnings, 5 skipped
```

Each check names the spec rule it tests (Appendix B of the spec). A broken MUST fails the run (exit code 1); a broken SHOULD is a warning. Every error the server returns during the run is checked against the error schema and the `retryable` value in the error-code catalogue.

## Options

| Option | |
|---|---|
| `<url>` | The server's origin (`/api/mcp` is assumed) or its MCP endpoint |
| `--token <t>` | A bearer token; or set `NAVWEBMCP_TOKEN` |
| `--era modern\|legacy` | MCP generation: `modern` is 2026-07-28 (default), `legacy` the 2025 `initialize` handshake |
| `--write-op <name>` `--write-args <json>` | A write for the `dryRun` check. With `dryRun: true` nothing is written |
| `--allow-write` | Also run the idempotent-replay check, which really runs that write **once** (twice with one `idempotencyKey`) |
| `--list-op <name>` `--list-args <json>` | A paged list operation for the paging check (`limit`, `cursor`, a tampered cursor) |
| `--webhook-event <name>` `--webhook-op <name>` `--webhook-op-args <json>` `--webhook-port <n>` | Events by webhook (≥ 3.4.0): the kit runs a receiver on 127.0.0.1, subscribes it, checks the signed verification challenge, runs the write once and checks the signed delivery, then unsubscribes. The server must be allowed to reach the receiver (a local server: `NAVWEBMCP_INSECURE_OUTBOUND_ORIGINS=http://127.0.0.1:<port>`, never honoured in production) |
| `--push-event <name>` `--push-op <name>` `--push-op-args <json>` | Events by push (≥ 3.5.0), run by default: the kit opens an `events/stream` with a 5 s heartbeat and checks that `notifications/events/active` comes first, that a heartbeat with a cursor follows in the quiet, and that every message carries the subscription id. With `--push-op` it also runs that write once and checks the event arrives on the stream. Without `--push-event` it uses the first event type that offers push |
| `--site-op <name>` `--site-args <json>` | Who approves (≥ 3.6.0), run by default: every tool with `requiresConfirmation` must say `approval: "client"` or `"site"`. With `--site-op` (a write with `approval: "site"`) the kit also checks that its `CONFIRMATION_REQUIRED` carries an absolute `approvalUrl`, that its token alone gives the same link back instead of running it, and, on 2026-07-28, that a client declaring only URL elicitation is sent the page and never a form. The kit declines there, so the write never runs |
| `--service-client <id>:<secret>` | OAuth client credentials for services (≥ 3.11.0), run by default when the server's authorization server metadata advertises `client_credentials`: the extension and `private_key_jwt` (asymmetric algorithms only) must be advertised too. With `--service-client` (a service client with a secret, e.g. from `POST /api/admin/service-clients`) the kit also gets a token, checks no refresh token comes with it and that the client is refused another grant, and connects to MCP with it |
| `--gather-op <name>` `--gather-args <json>` | An operation that asks for missing input (≥ 3.3.0; `describe_tool` lists `asks`). The first field it asks for is left out of the arguments, and the answer must be `INPUT_REQUIRED` with a valid `input`. Nothing runs |
| `--offer-op <name>` `--offer-args <json>` | An operation that offers optional fields (≥ 3.7.0; `describe_tool` lists `offers`), with every other argument it needs. The offered fields are left out, and the answer must be `INPUT_REQUIRED` with `input.offer` and `offersShown: true` in `known`. Nothing runs |
| `--secure-op <name>` `--secure-args <json>` | An operation with a secure asked field, a payment, say (≥ 3.8.0). The field must be published as a ref only; left out, the answer must be `INPUT_REQUIRED` asking for it by URL with a `ref`; a card number in its place must be `SECURE_INPUT_INVALID` without the number in the answer; the ref before anyone used the page must be `SECURE_INPUT_PENDING`. Nothing runs |
| `--internal-op <name>` | An internal operation (≥ 3.9.0) the token must not reach, `getStoreStats` on the demo. It must be absent from `tools/list`, `getCapabilities` and `search`, and `describe_tool`, `load_tools` and `invoke` (single and batch) must answer `UNKNOWN_TOOL` with the same message as a name that doesn't exist, never suggesting it. Nothing runs |
| `--json` | Print `{ url, summary, results }` as JSON |

## As a library

```js
import { runChecks, CHECKS } from "@/lib/conformance/checks.mjs";
const results = await runChecks({ url: "https://host/api/mcp", token, era: "modern" });
// [{ id, rule, level: "MUST" | "SHOULD", status: "pass" | "fail" | "warn" | "skip", detail? }]
```

## What it doesn't check yet

Confirmation tokens and elicitation, scoped tokens, OAuth and enterprise-managed authorization, Events and Skills. They need a second token or knowledge of the server's operations.

The JSON Schemas it validates against are the spec's, read from `spec/schemas/`.
