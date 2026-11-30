# navwebmcp-conformance

Checks a running [NavWebMcp](../../spec/SPEC.md) server against the specification, over real MCP Streamable HTTP.

```bash
npx navwebmcp-conformance https://your-server.example --token "$TOKEN"
```

```
NavWebMcp conformance: https://your-server.example/api/mcp (modern era, 34 checks)
  ok   auth.no-token          §3.2
  ok   conn.connect           §3.1
  ok   list.always-on         §4.1
  …
  skip write.dry-run          §9.3.1       needs --write-op

31 passed, 0 failed, 0 warnings, 3 skipped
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
| `--json` | Print `{ url, summary, results }` as JSON |

## As a library

```js
import { runChecks, CHECKS } from "navwebmcp-conformance";
const results = await runChecks({ url: "https://host/api/mcp", token, era: "modern" });
// [{ id, rule, level: "MUST" | "SHOULD", status: "pass" | "fail" | "warn" | "skip", detail? }]
```

## What it doesn't check yet

Confirmation tokens and elicitation, scoped tokens, OAuth and enterprise-managed authorization, Events and Skills. They need a second token or knowledge of the server's operations.

The JSON Schemas it validates against come from the spec (`spec/schemas/`); they are copied into the package when it is packed.
