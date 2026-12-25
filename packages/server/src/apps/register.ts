// MCP Apps on the MCP surface (NavWebMcp 3.1.0; on the official SDK's server
// helpers since 3.2.0): which tools carry a view, the tools a view calls, the
// dashboard and review tools, and the ui:// resources.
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
import { getOpByName } from "../registry.js";
import { canAccess, type Access, hiddenFrom } from "../scope.js";
import { toJsonSchema } from "../schema.js";
import { fail, issueDetails, type ProtocolError } from "../result.js";
import { registerAppResource, registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { APP_MIME_TYPE } from "./constants.js";

/** One view: an HTML document the host renders next to a tool's result. */
export interface AppView {
  /** `ui://…`, the resource the host reads. */
  uri: string;
  title: string;
  description: string;
  /** The whole document: self-contained, no external scripts, styles or requests. */
  html: string;
}

/** What the host's views are and which tools show them (installApps). */
export interface AppsConfig {
  /** Every view, by name. */
  views: Record<string, AppView>;
  /** The operations whose result a view renders: operation name → view name. */
  viewOfOp?: Record<string, string>;
  /** Operations only a view calls (a click in it). Listed app-only, so the model
   *  doesn't see them in tools/list; it keeps reaching them through `invoke`. */
  appActions?: string[];
  /** The view show_dashboard renders in. Without it, there's no show_dashboard. */
  dashboardView?: string;
  /** The view review_action renders in. Without it, there's no review_action. */
  reviewView?: string;
}

declare global {
  // eslint-disable-next-line no-var
  var __navwebmcpApps: AppsConfig | undefined;
}

/** Give Apps hosts views (3.1.0). Until this runs, an Apps host gets the same
 *  tools as any other client, and no ui:// resources are served. */
export function installApps(config: AppsConfig): void {
  for (const v of [...Object.values(config.viewOfOp ?? {}), config.dashboardView, config.reviewView]) {
    if (v !== undefined && !config.views[v]) throw new Error(`installApps: no view named "${v}"`);
  }
  globalThis.__navwebmcpApps = config;
}

/** The installed views, or undefined. */
export function appsConfig(): AppsConfig | undefined {
  return globalThis.__navwebmcpApps;
}

export const DASHBOARD_TOOL = "show_dashboard";
export const REVIEW_TOOL = "review_action";
/** Where review_action's result carries the confirmation token, for the view. */
export const CONFIRMATION_TOKEN_META_KEY = "io.navwebmcp/confirmationToken";

/** The `_meta` additions for one operation's tool on an Apps host, or undefined
 *  when it has nothing to do with a view. */
export function appsToolMeta(opName: string, loadedForModel: boolean): Record<string, unknown> | undefined {
  const cfg = appsConfig();
  if (!cfg) return undefined;
  const view = cfg.viewOfOp?.[opName];
  // registerAppTool (mcp.ts) adds the legacy flat key.
  if (view) return { ui: { resourceUri: cfg.views[view].uri } };
  if (cfg.appActions?.includes(opName)) return loadedForModel ? {} : { ui: { visibility: ["app"] } };
  return undefined;
}

// ── The dashboard tool ───────────────────────────────────────────────────────

const MAX_PANELS = 6;

const DashboardInput = z.object({
  title: z.string().min(1).max(80).optional().describe("A heading for the dashboard"),
  panels: z.array(z.object({
    name: z.string().min(1).max(128).describe("A read operation, as for invoke"),
    args: z.record(z.string(), z.unknown()).optional().describe("Its arguments"),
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

/** 3.11.4 (security P5): the op `name` names for this caller. One hidden from
 *  it (an internal op it can't reach) answers exactly like a name that doesn't
 *  exist, so these tools can't be used to learn which internal ops there are. */
function visibleTo(access: Access, name: string) {
  const op = getOpByName().get(name);
  return op && !hiddenFrom(access, op) ? op : undefined;
}

function refusal(error: ProtocolError): ToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(error, null, 2) }] };
}

/** Check a dashboard request: panels must be read operations the caller may call. */
export function checkDashboard(input: unknown, access: Access): { ok: true; value: DashboardInput } | { ok: false; error: ProtocolError } {
  const parsed = DashboardInput.safeParse(input);
  if (!parsed.success) {
    const details = issueDetails(parsed.error.issues);
    return { ok: false, error: fail("INVALID_INPUT", "show_dashboard needs 1–6 panels, each { name, args?, title? }.", { details }).error };
  }
  for (const [i, p] of parsed.data.panels.entries()) {
    const op = visibleTo(access, p.name);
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

// Validated in the callbacks (checkDashboard, checkReview), so a bad call gets
// INVALID_INPUT with details, like every other tool here (lib/adapters/mcp.ts, deferToExecute).
const deferToCallback: jsonSchemaValidator = {
  getValidator<T>(): JsonSchemaValidator<T> {
    return (input) => ({ valid: true, data: input as T, errorMessage: undefined });
  },
};

function sdkInput(schema: z.ZodType) {
  const { $schema: _d, ...json } = toJsonSchema(schema);
  return fromJsonSchema<Record<string, unknown>>(json as Parameters<typeof fromJsonSchema>[0], deferToCallback);
}
const dashboardInputSchema = sdkInput(DashboardInput);

// ── The review tool: a write that needs confirmation, approved in the chat ──

const ReviewInput = z.object({
  name: z.string().min(1).max(128).describe("The write to review, as for invoke (one that requires confirmation)"),
  args: z.record(z.string(), z.unknown()).optional().describe("Its arguments, exactly as it will run"),
}).strict();
type ReviewInput = z.infer<typeof ReviewInput>;
const reviewInputSchema = sdkInput(ReviewInput);

/** Check a review request: an operation that requires confirmation. Whether the
 *  caller may call it is invoke's to answer (FORBIDDEN, as for any call). */
export function checkReview(input: unknown, access: Access): { ok: true; value: ReviewInput } | { ok: false; error: ProtocolError } {
  const parsed = ReviewInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: fail("INVALID_INPUT", "review_action needs { name, args? }.", { details: issueDetails(parsed.error.issues) }).error };
  }
  const op = visibleTo(access, parsed.data.name);
  if (op && !op.requiresConfirmation) {
    return { ok: false, error: fail("INVALID_INPUT", `${op.name} doesn't need the user's approval: call it with invoke.`, {
      details: [{ path: "name", message: "must be an operation that requires confirmation" }],
    }).error };
  }
  return { ok: true, value: parsed.data };
}

/** Register what only Apps hosts get: the dashboard and review tools. */
export function registerAppsTools(server: McpServer, deps: AppsDeps): void {
  const cfg = appsConfig();
  if (!cfg) return;
  const invokeOp = getOpByName().get("invoke");
  if (!invokeOp || !canAccess(deps.access, invokeOp)) return;
  const runInvoke = deps.callTool(invokeOp);
  if (cfg.reviewView) registerAppTool(
    server,
    REVIEW_TOOL,
    {
      title: "Review an action with the user",
      description:
        "Show the user, in the chat, what a write that requires confirmation would do (the server's preview), " +
        "and let them approve or decline it there; approving runs it. Nothing runs until they approve. " +
        "Only for hosts that display MCP Apps views; use it instead of asking for approval in text.",
      inputSchema: reviewInputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: cfg.views[cfg.reviewView].uri } },
    } as never,
    (async (input: Record<string, unknown>, sdkCtx: unknown) => {
      const checked = checkReview(input, deps.access);
      if (!checked.ok) return refusal(checked.error);
      const { name } = checked.value;
      const args: Record<string, unknown> = { ...(checked.value.args ?? {}) };
      delete args.confirmationToken; delete args.confirm; delete args.dryRun;
      // A dry run: the gates (role, scope, credits) and the preview, never the
      // handler. It mints the token bound to exactly these arguments.
      const ran = await runInvoke({ name, args: { ...args, dryRun: true } }, sdkCtx);
      if (ran?.isError) return ran;
      const data = ran?.structuredContent as { preview?: { summary: string; data?: Record<string, unknown> }; confirmation?: { token: string; expiresAt: string; approvalUrl?: string } } | undefined;
      if (!data?.preview || !data.confirmation) return refusal(fail("INTERNAL_ERROR", `${name} returned no preview to approve.`).error);
      const review = {
        name,
        title: visibleTo(deps.access, name)?.title ?? name,
        args,
        preview: data.preview,
        expiresAt: data.confirmation.expiresAt,
        // 3.6.0: a write approved only on the site; the view sends the user there.
        ...(data.confirmation.approvalUrl && { approvalUrl: data.confirmation.approvalUrl }),
        status: data.confirmation.approvalUrl
          ? "awaiting the user's approval on the site (the view links to it); nothing has run yet"
          : "awaiting the user's approval in the view; nothing has run yet",
      };
      // The token goes to the view, in the result's _meta, and not in the
      // content or structuredContent the model reads: approving is the user's click.
      return {
        content: [{ type: "text" as const, text: JSON.stringify(review) }],
        structuredContent: review,
        _meta: { ...(ran._meta ?? {}), [CONFIRMATION_TOKEN_META_KEY]: data.confirmation.token },
      };
    }) as never,
  );

  if (cfg.dashboardView) registerAppTool(
    server,
    DASHBOARD_TOOL,
    {
      title: "Show a dashboard",
      description:
        "Show the user a dashboard in the chat: runs 1–6 read operations (as invoke would, with the same checks) " +
        "and renders each result as figures, a table or a bar chart. Only for hosts that display MCP Apps views. " +
        "Use it when the user asks to see figures, a report or an overview; you get the same data as text.",
      inputSchema: dashboardInputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: cfg.views[cfg.dashboardView].uri } },
    } as never,
    (async (input: Record<string, unknown>, sdkCtx: unknown) => {
      const checked = checkDashboard(input, deps.access);
      if (!checked.ok) return refusal(checked.error);
      const { title, panels } = checked.value;
      const ran = await runInvoke({ calls: panels.map((p) => ({ name: p.name, args: p.args ?? {} })) }, sdkCtx);
      const results = (ran?.structuredContent as { results?: Record<string, unknown>[] } | undefined)?.results;
      if (ran?.isError || !Array.isArray(results)) return ran;
      const dashboard = {
        title: title ?? "Dashboard",
        generatedAt: new Date().toISOString(),
        panels: panels.map((p, i) => ({
          name: p.name,
          title: p.title ?? visibleTo(deps.access, p.name)?.title ?? p.name,
          args: p.args ?? {},
          ...(results[i] ?? { success: false, error: { code: "INTERNAL_ERROR", message: "No result", retryable: true } }),
        })),
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(dashboard) }],
        structuredContent: dashboard,
        ...(ran._meta && { _meta: ran._meta }),
      };
    }) as never,
  );
}

// ── The views ────────────────────────────────────────────────────────────────

const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** A view's document, with the site's address for its "Open in …" link. */
export function viewHtml(name: string, origin?: string): string {
  const html = appsConfig()?.views[name]?.html ?? "";
  if (!origin || !/^https?:\/\/[^\s"<>]+$/.test(origin)) return html;
  // 3.11.3: built once per view and origin, not on every read.
  const key = `${name}\n${origin}`;
  const cached = viewCache.get(key);
  if (cached?.html === html) return cached.out;
  const out = html.replace("<head>", `<head>\n<meta name="navwebmcp-origin" content="${attr(origin)}">`);
  if (viewCache.size > 64) viewCache.clear();
  viewCache.set(key, { html, out });
  return out;
}
const viewCache = new Map<string, { html: string; out: string }>();

/** 3.11.3: called before each read of a view, with its size: throw to refuse it
 *  (the host charges it to the caller's credits, say). */
export type ResourceReadMeter = (read: { uri: string; bytes: number }, extra: unknown) => Promise<void>;

/** Serve every view as a ui:// resource. Registered on every connection (a
 *  host may read a view on a request that doesn't repeat its capabilities);
 *  only Apps hosts are pointed at them. `origin`: the site's, for links. */
export function registerAppsResources(server: McpServer, opts: { origin?: string; meter?: ResourceReadMeter } = {}): void {
  for (const [name, view] of Object.entries(appsConfig()?.views ?? {})) {
    const meta = { ui: { prefersBorder: true } };
    registerAppResource(
      server,
      `view-${name}`,
      view.uri,
      { title: view.title, description: view.description, mimeType: APP_MIME_TYPE, _meta: meta },
      async (_uri: unknown, extra: unknown) => {
        const text = viewHtml(name, opts.origin);
        await opts.meter?.({ uri: view.uri, bytes: text.length }, extra);
        return { contents: [{ uri: view.uri, mimeType: APP_MIME_TYPE, text, _meta: meta }] };
      },
    );
  }
}
