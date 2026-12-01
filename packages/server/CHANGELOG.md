# @navwebmcp/server

## 0.1.0

### Minor Changes

- First release as a package, extracted from NavWebMcp (protocol 3.2.0): the operation
  registry, the one `execute()` path (RBAC, token scope, strict input, confirmation,
  idempotency, credits, deadlines, output checks, audit hooks), the twelve always-on
  operations, `UntrustedText`, the MCP surface with MCP Apps support
  (`@navwebmcp/server/mcp`), the in-page WebMCP bridge (`@navwebmcp/server/webmcp`), and the
  Result and error types. Hosts plug in their stores through ports, and their views through
  `installApps()`. Zod 4.
