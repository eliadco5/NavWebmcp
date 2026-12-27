// This app's MCP surface: @navwebmcp/server's, with the registry filled, the
// ports installed, and the shared state flushed after each call.
import type { McpServer } from "@modelcontextprotocol/server";
import { registerMcpTools as registerPackageTools } from "@navwebmcp/server/mcp";
// Fills the registry (lib/operations/index.ts runs registerOperations).
import "@/lib/operations/server";
import { flushCurrentSharedState, outsideStateLock, withSharedState } from "@/lib/shared-state";
import { isStateLockHeld, trackRun } from "@/lib/shared-state/mutex";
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
    afterCall: async () => { await flushCurrentSharedState(); },
    // 3.11.4: the route's lock ends when it returns its Response, which can be
    // before the tool runs. So a call that isn't already inside a held lock
    // takes it again, with its own reload and save: no other request on this
    // instance can replace the stores between its reads, its writes and their
    // save. A ui_* call waits on a browser tab and touches no shared store, so
    // it runs without the lock (a wait under it would stall the instance).
    // Scan 2026-12-27 (S1): the calls of one request (a JSON-RPC batch) run
    // one at a time under the route's lock, so a wait in one of them gives the
    // lock up with no sibling writing; a call whose turn comes after the route
    // answered takes a lock run of its own.
    // Each call after the first gives the slot up and takes a fresh one first
    // (outsideStateLock with nothing to wait for: save, release, retake, reload).
    runCall: (name, run) => (name.startsWith("ui_") ? run()
      : isStateLockHeld() ? trackRun(run, () => withSharedState(run)(), () => outsideStateLock(async () => undefined))
      : withSharedState(run)()),
    onClient: noteAgentSoftware,
  });
}
