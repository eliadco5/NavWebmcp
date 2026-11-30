// MCP Apps on the MCP surface (NavWebMcp 3.1.0): which tools carry a view, the
// tools a view calls, the dashboard tool, and the ui:// resources.
//
// A view is HTML the host renders in a sandboxed iframe next to the tool's
// result. Everything it does goes back through the host as an ordinary
// tools/call on this connection, so execute() applies the caller's role, token
// scope, credits, confirmation and audit exactly as for the model's own calls.
// The view holds no cookie and no token. It loads nothing from outside (no
// `csp` domains): each view is one self-contained document.
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { fromJsonSchema, type JsonSchemaValidator, type jsonSchemaValidator } from "@modelcontextprotocol/server";
import { getOpByName } from "@/lib/operations/execute";
import { canAccess, type Access } from "@/lib/scope";
import { toJsonSchema } from "@/lib/schema";
import { fail, type ProtocolError } from "@/lib/result";
import { APP_MIME_TYPE, LEGACY_RESOURCE_URI_META_KEY } from "./constants";
import { VIEW_HTML } from "./views.generated";

export type ViewName = keyof typeof VIEW_HTML;

export interface AppView {
  name: ViewName;
  uri: string;
  title: string;
  description: string;
}

export const VIEWS: Record<ViewName, AppView> = {
  availability: {
    name: "availability",
    uri: "ui://navwebmcp/availability",
    title: "Availability",
    description: "Open slots for a date and party size; pick one to book it.",
  },
  reservations: {
    name: "reservations",
    uri: "ui://navwebmcp/reservations",
    title: "Reservations",
    description: "Reservations as cards, with a cancel that shows the server's preview before anything happens.",
  },
  report: {
    name: "report",
    uri: "ui://navwebmcp/report",
    title: "Report",
    description: "Any read result as figures, tables and a bar chart; a dashboard of several.",
  },
};

/** The operations whose result a view renders. */
export const VIEW_OF_OP: Readonly<Record<string, ViewName>> = {
  searchAvailability: "availability",
  listReservations: "reservations",
  getReservation: "reservations",
  getDailyRevenueSummary: "report",
  getWeeklyRevenueSummary: "report",
  getOccupancy: "report",
};

/** Operations only a view calls (a click in it). Listed app-only, so the model
 *  doesn't see them in tools/list; it keeps reaching them through `invoke`. */
export const APP_ACTIONS: ReadonlySet<string> = new Set(["book", "cancelReservation"]);

export const DASHBOARD_TOOL = "show_dashboard";

/** The `_meta` additions for one operation's tool on an Apps host, or undefined
 *  when it has nothing to do with a view. */
export function appsToolMeta(opName: string, loadedForModel: boolean): Record<string, unknown> | undefined {
  const view = VIEW_OF_OP[opName];
  if (view) {
    const uri = VIEWS[view].uri;
    return { ui: { resourceUri: uri }, [LEGACY_RESOURCE_URI_META_KEY]: uri };
  }
  if (APP_ACTIONS.has(opName)) return loadedForModel ? {} : { ui: { visibility: ["app"] } };
  return undefined;
}

// ── The dashboard tool ───────────────────────────────────────────────────────

const MAX_PANELS = 6;

const DashboardInput = z.object({
  title: z.string().min(1).max(80).optional().describe("A heading for the dashboard"),
  panels: z.array(z.object({
    name: z.string().min(1).max(128).describe("A read operation, as for invoke"),
    args: z.record(z.unknown()).optional().describe("Its arguments"),
    title: z.string().min(1).max(80).optional().describe("The panel's heading (default: the operation's title)"),
  }).strict()).min(1).max(MAX_PANELS),
}).strict();

type DashboardInput = z.infer<typeof DashboardInput>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolResult = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolCallback = (input: Record<string, unknown>, sdkCtx: any) => Promise<ToolResult>;

interface AppsDeps {
  access: Access;
  /** The adapter's tool call for an operation (lib/adapters/mcp.ts). */
  callTool: (op: NonNullable<ReturnType<ReturnType<typeof getOpByName>["get"]>>) => ToolCallback;
}

function refusal(error: ProtocolError): ToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(error, null, 2) }] };
}

/** Check a dashboard request: panels must be read operations the caller may call. */
export function checkDashboard(input: unknown, access: Access): { ok: true; value: DashboardInput } | { ok: false; error: ProtocolError } {
  const parsed = DashboardInput.safeParse(input);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    return { ok: false, error: fail("INVALID_INPUT", "show_dashboard needs 1–6 panels, each { name, args?, title? }.", { details }).error };
  }
  const ops = getOpByName();
  for (const [i, p] of parsed.data.panels.entries()) {
    const op = ops.get(p.name);
    if (!op) continue; // invoke answers UNKNOWN_TOOL for this panel, with a suggestion
    if (op.permission !== "read" || op.dispatchesOps) {
      return { ok: false, error: fail("INVALID_INPUT", `A dashboard only reads: ${p.name} is not a read operation.`, {
        details: [{ path: `panels.${i}.name`, message: "must be a read operation" }],
      }).error };
    }
    if (!canAccess(access, op)) continue; // invoke answers FORBIDDEN for this panel
  }
  return { ok: true, value: parsed.data };
}

// Validated in the callback (checkDashboard), so a bad call gets INVALID_INPUT
// with details, like every other tool here (lib/adapters/mcp.ts, deferToExecute).
const deferToCallback: jsonSchemaValidator = {
  getValidator<T>(): JsonSchemaValidator<T> {
    return (input) => ({ valid: true, data: input as T, errorMessage: undefined });
  },
};

const dashboardInputSchema = (() => {
  const { $schema: _d, ...json } = toJsonSchema(DashboardInput);
  return fromJsonSchema<Record<string, unknown>>(json as Parameters<typeof fromJsonSchema>[0], deferToCallback);
})();

/** Register what only Apps hosts get: the dashboard tool. */
export function registerAppsTools(server: McpServer, deps: AppsDeps): void {
  const invokeOp = getOpByName().get("invoke");
  if (!invokeOp || !canAccess(deps.access, invokeOp)) return;
  const runInvoke = deps.callTool(invokeOp);
  const uri = VIEWS.report.uri;
  server.registerTool(
    DASHBOARD_TOOL,
    {
      title: "Show a dashboard",
      description:
        "Show the user a dashboard in the chat: runs 1–6 read operations (as invoke would, with the same checks) " +
        "and renders each result as figures, a table or a bar chart. Only for hosts that display MCP Apps views. " +
        "Use it when the user asks to see figures, a report or an overview; you get the same data as text.",
      inputSchema: dashboardInputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: uri }, [LEGACY_RESOURCE_URI_META_KEY]: uri },
    },
    async (input: Record<string, unknown>, sdkCtx: unknown) => {
      const checked = checkDashboard(input, deps.access);
      if (!checked.ok) return refusal(checked.error);
      const { title, panels } = checked.value;
      const ran = await runInvoke({ calls: panels.map((p) => ({ name: p.name, args: p.args ?? {} })) }, sdkCtx);
      const results = (ran?.structuredContent as { results?: Record<string, unknown>[] } | undefined)?.results;
      if (ran?.isError || !Array.isArray(results)) return ran;
      const ops = getOpByName();
      const dashboard = {
        title: title ?? "Dashboard",
        generatedAt: new Date().toISOString(),
        panels: panels.map((p, i) => ({
          name: p.name,
          title: p.title ?? ops.get(p.name)?.title ?? p.name,
          args: p.args ?? {},
          ...(results[i] ?? { success: false, error: { code: "INTERNAL_ERROR", message: "No result", retryable: true } }),
        })),
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(dashboard) }],
        structuredContent: dashboard,
        ...(ran._meta && { _meta: ran._meta }),
      };
    }
  );
}

// ── The views ────────────────────────────────────────────────────────────────

/** Serve every view as a ui:// resource. Registered on every connection (a
 *  host may read a view on a request that doesn't repeat its capabilities);
 *  only Apps hosts are pointed at them. */
export function registerAppsResources(server: McpServer): void {
  for (const view of Object.values(VIEWS)) {
    const meta = { ui: { prefersBorder: true } };
    server.registerResource(
      `view-${view.name}`,
      view.uri,
      { title: view.title, description: view.description, mimeType: APP_MIME_TYPE, _meta: meta },
      async () => ({ contents: [{ uri: view.uri, mimeType: APP_MIME_TYPE, text: VIEW_HTML[view.name], _meta: meta }] })
    );
  }
}
