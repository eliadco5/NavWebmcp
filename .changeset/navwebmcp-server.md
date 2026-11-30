---
"@navwebmcp/server": minor
---

First release as a package, extracted from NavWebMcp: the operation registry, the one
execute() path (RBAC, token scope, strict input, confirmation, idempotency, credits,
deadlines, output checks, audit hooks), the twelve always-on operations, the MCP surface
(`@navwebmcp/server/mcp`), the in-page WebMCP bridge (`@navwebmcp/server/webmcp`), and the
Result and error types. Hosts plug in their stores through ports.
