// This app's MCP surface: @navwebmcp/server's, with the registry filled, the
// ports installed, and the shared state flushed after each call.
import type { McpServer } from "@modelcontextprotocol/server";
import { registerMcpTools as registerPackageTools } from "@navwebmcp/server/mcp";
// Fills the registry (lib/operations/index.ts runs registerOperations).
import "@/lib/operations/server";
import { flushCurrentSharedState } from "@/lib/shared-state";
import { noteAgentSoftware } from "@/lib/management/sessions";
// Installs the UI relay the ui_* ops reach through the ui-relay port.
import "@/lib/ui-relay/store";
// The SOC2 audit trail for every call execute() runs.
import "@/lib/audit";
// ...and usage metrics / OpenTelemetry export.
import "@/lib/telemetry";
// ...and the management service behind the admin.* operations.
import "@/lib/management/service";
// ...and credit metering for every top-level call.
import "@/lib/credits";
// ...and the shared idempotency store for keyed writes.
import "@/lib/idempotency";
// ...and the shared key and one-use store for confirmation tokens.
import "@/lib/confirmation";
// ...and the event log and the hooks that write to it.
import "@/lib/events";
// This app's MCP Apps views (3.1.0).
import "@/lib/apps/views";
// maxCallsPerHour counted across instances (2.10.0).
import "@/lib/call-limit";

export * from "@navwebmcp/server/mcp";

export function registerMcpTools(server: McpServer): void {
  registerPackageTools(server, {
    // The transport can answer before the tool call finishes; flush at the
    // moment the call is actually done (see withSharedState in the route).
    afterCall: flushCurrentSharedState,
    onClient: noteAgentSoftware,
  });
}
