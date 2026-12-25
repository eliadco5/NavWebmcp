// @navwebmcp/server: the NavWebMcp protocol core. Client-safe: the registry
// and execute() also run in the browser (for WebMCP), so nothing here needs
// Node. The MCP surface is "@navwebmcp/server/mcp" (Node), the in-page
// WebMCP bridge "@navwebmcp/server/webmcp" (browser).

// Results, errors and schemas
export * from "./result.js";
export * from "./schema.js";
export * from "./protocol.js";

// Operations and the registry
export * from "./roles.js";
export * from "./types.js";
export * from "./registry.js";
export * from "./execute.js";
export * from "./bounded.js";
export * from "./hash.js";
export * from "./dispatch.js";
export * from "./paging.js";
export * from "./refs.js";
export * from "./reason.js";
export * from "./asks.js";

// Who may call what
export * from "./access.js";
export * from "./scope.js";

// Discovery
export * from "./config.js";
export * from "./modules.js";
export * from "./capabilities.js";
export * from "./credits-cost.js";
export * from "./loaded-tools.js";
export * from "./schemas.js";
export { alwaysOnOperations } from "./ops/index.js";

// Ports: what the host plugs in
export * from "./ports/call-log.js";
export * from "./ports/audit.js";
export * from "./ports/telemetry.js";
export * from "./ports/credits.js";
export * from "./ports/idempotency.js";
export * from "./ports/confirmation.js";
export * from "./ports/approvals.js";
export * from "./ports/secure-input.js";
export * from "./ports/deferred.js";
export * from "./ports/call-limit.js";
export * from "./ports/events.js";
export * from "./ports/ui-relay.js";
export * from "./ports/degraded.js";
export * from "./ports/waits.js";

// Free text from people, and ranked search (client-safe)
export * from "./untrusted.js";
export * from "./search/rank.js";

// UI components (ui_* operations)
export * from "./ui/contract.js";
