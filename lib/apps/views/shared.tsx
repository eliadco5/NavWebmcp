// The views' shared runtime (NavWebMcp 3.2.0), on the official MCP Apps SDK
// (@modelcontextprotocol/ext-apps): the connection to the host, the tool's
// input and result, theming, and a few pieces every view uses.
//
// Everything a view does goes through the host as an ordinary tools/call on the
// user's MCP connection, so execute() applies the role, token scope, credits,
// confirmation and audit. The view holds no cookie and no token. React escapes
// all text; views never set HTML.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { applyDocumentTheme, useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import "@/app/base.css";
import "./theme.css";

export const VIEW_VERSION = "3.2.0";

export type CallResult<T = Record<string, unknown>> =
  | { success: true; data: T }
  | { success: false; error: { code: string; message: string; details?: { path: string; message: string }[]; confirmation?: Confirmation; [k: string]: unknown } };

export interface Confirmation {
  preview: { summary: string; data?: Record<string, unknown> };
  token: string;
  expiresAt: string;
}

type ToolResult = { isError?: boolean; structuredContent?: unknown; content?: { type: string; text?: string }[] };

/** Our tools' errors arrive as a CallToolResult with isError and the protocol
 *  error as JSON text (docs/protocol.md § Result). */
export function unpack<T>(result: ToolResult | undefined): CallResult<T> {
  if (result?.isError) {
    const text = (result.content ?? []).map((b) => b.text ?? "").join("\n");
    try { return { success: false, error: JSON.parse(text) }; } catch { return { success: false, error: { code: "ERROR", message: text || "The call failed." } }; }
  }
  return { success: true, data: (result?.structuredContent ?? {}) as T };
}

/** People's free text arrives wrapped as { untrusted } (3.0.0). The site's
 *  components take plain strings; React renders them as text either way. */
export function unwrap<T>(v: T): T {
  if (Array.isArray(v)) return v.map(unwrap) as T;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.untrusted === "string" && Object.keys(o).length === 1) return o.untrusted as T;
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, unwrap(x)])) as T;
  }
  return v;
}

export const text = (v: unknown): string =>
  v && typeof v === "object" && typeof (v as { untrusted?: unknown }).untrusted === "string" ? (v as { untrusted: string }).untrusted : v == null ? "" : String(v);

/** The site's address, written into the view when the server serves it. */
export const SITE_ORIGIN = typeof document !== "undefined" ? document.querySelector('meta[name="navwebmcp-origin"]')?.getAttribute("content") ?? "" : "";

/** The host's locale (host context), for dates and numbers; the browser's until it says. */
export let viewLocale: string | undefined;
export const formatNumber = (n: number, opts?: Intl.NumberFormatOptions) => { try { return n.toLocaleString(viewLocale, opts); } catch { return String(n); } };
export const formatDateTime = (iso: string) => { try { return new Date(iso).toLocaleString(viewLocale); } catch { return iso; } };
export const formatTime = (iso: string) => { try { return new Date(iso).toLocaleTimeString(viewLocale, { hour: "2-digit", minute: "2-digit" }); } catch { return iso; } };
export function formatDate(iso?: string): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return iso ?? "";
  try { return new Date(`${iso.slice(0, 10)}T12:00:00Z`).toLocaleDateString(viewLocale, { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }); } catch { return iso.slice(0, 10); }
}

export interface ViewState<In, Out> {
  app: App | null;
  /** The arguments the model sent (complete). */
  input: In | undefined;
  /** The arguments while the model is still writing them (streamed). */
  partial: Partial<In> | undefined;
  result: CallResult<Out> | undefined;
  /** The result's _meta: for the view, not the model. */
  resultMeta: Record<string, unknown> | undefined;
  /** Name of the tool that opened the view. */
  tool: { name: string; title?: string } | undefined;
  call: <T = Record<string, unknown>>(name: string, args?: Record<string, unknown>) => Promise<CallResult<T>>;
  /** Tell the model, silently, what happened in the view. */
  context: (text: string) => Promise<void>;
  /** Post a message into the conversation as the user (a button press). */
  say: (text: string) => Promise<void>;
  openSite: (path?: string) => void;
  fullscreen: { available: boolean; active: boolean; toggle: () => void };
}

export function useView<In = Record<string, unknown>, Out = Record<string, unknown>>(name: string): ViewState<In, Out> {
  const [input, setInput] = useState<In>();
  const [partial, setPartial] = useState<Partial<In>>();
  const [result, setResult] = useState<CallResult<Out>>();
  const [resultMeta, setResultMeta] = useState<Record<string, unknown>>();
  const [mode, setMode] = useState<string>("inline");
  const { app } = useApp({
    appInfo: { name: `navwebmcp-${name}`, version: VIEW_VERSION },
    capabilities: { availableDisplayModes: ["inline", "fullscreen"] },
    onAppCreated: (a) => {
      a.ontoolinputpartial = (p) => setPartial(p.arguments as Partial<In>);
      a.ontoolinput = (p) => { setInput(p.arguments as In); setPartial(undefined); };
      a.ontoolresult = (r) => { setResultMeta((r as { _meta?: Record<string, unknown> })._meta); setResult(unpack<Out>(r as ToolResult)); };
      a.ontoolcancelled = () => setResult({ success: false, error: { code: "CANCELLED", message: "The call was cancelled." } });
      a.onhostcontextchanged = (c) => {
        if (c.locale) viewLocale = c.locale;
        if (c.theme) applyDocumentTheme(c.theme);
        if (c.displayMode) setMode(c.displayMode);
      };
    },
  });
  const ctx = app?.getHostContext();
  useHostStyles(app, ctx);
  if (ctx?.locale) viewLocale = ctx.locale;
  useEffect(() => {
    if (ctx?.locale) document.documentElement.lang = ctx.locale;
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.displayMode) setMode(ctx.displayMode);
  }, [ctx]);

  const call = useCallback(async <T,>(tool: string, args: Record<string, unknown> = {}): Promise<CallResult<T>> => {
    if (!app) return { success: false, error: { code: "NOT_CONNECTED", message: "The view isn't connected to the chat yet." } };
    try { return unpack<T>(await app.callServerTool({ name: tool, arguments: args }) as ToolResult); }
    catch (e) { return { success: false, error: { code: "HOST_REFUSED", message: (e as Error)?.message || "The host refused the call." } }; }
  }, [app]);
  const context = useCallback(async (t: string) => { try { await app?.updateModelContext({ content: [{ type: "text", text: t }] }); } catch { /* optional */ } }, [app]);
  const say = useCallback(async (t: string) => { try { await app?.sendMessage({ role: "user", content: [{ type: "text", text: t }] }); } catch { /* optional */ } }, [app]);
  const openSite = useCallback((path = "/") => { if (SITE_ORIGIN) void app?.openLink({ url: new URL(path, SITE_ORIGIN).toString() }).catch(() => {}); }, [app]);
  const modes = ctx?.availableDisplayModes ?? [];
  const toggle = useCallback(() => {
    const next = mode === "fullscreen" ? "inline" : "fullscreen";
    void app?.requestDisplayMode({ mode: next }).then((r) => setMode(r.mode)).catch(() => {});
  }, [app, mode]);
  const info = ctx?.toolInfo?.tool as { name: string; title?: string } | undefined;
  return {
    app, input, partial, result, resultMeta, tool: info, call, context, say, openSite,
    fullscreen: { available: (modes as string[]).includes("fullscreen"), active: mode === "fullscreen", toggle },
  };
}

// ── Pieces ───────────────────────────────────────────────────────────────────

export function Header({ title, sub, children }: { title: ReactNode; sub?: ReactNode; children?: ReactNode }) {
  return (
    <div className="header">
      <div><h1>{title}</h1>{sub && <p className="sub">{sub}</p>}</div>
      {children && <div className="actions">{children}</div>}
    </div>
  );
}

export function SiteLink({ view, path }: { view: Pick<ViewState<unknown, unknown>, "openSite">; path?: string }) {
  if (!SITE_ORIGIN) return null;
  return <button type="button" className="btn-quiet" onClick={() => view.openSite(path)}>Open in NavWebMcp ↗</button>;
}

export function FullscreenButton({ view }: { view: Pick<ViewState<unknown, unknown>, "fullscreen"> }) {
  if (!view.fullscreen.available) return null;
  return <button type="button" className="btn-quiet" onClick={view.fullscreen.toggle}>{view.fullscreen.active ? "Exit full screen" : "Full screen"}</button>;
}

export function ErrorNote({ error }: { error?: { code?: string; message?: string } }) {
  return <div className="note error" role="alert"><strong>{error?.code ?? "Error"}</strong> {error?.message ?? "Something went wrong."}</div>;
}

export function Skeleton({ rows = 3, label = "Loading…" }: { rows?: number; label?: string }) {
  return (
    <div className="stack" aria-busy="true" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => <div key={i} className="skeleton" />)}
    </div>
  );
}

/** A write's preview from the server (CONFIRMATION_REQUIRED), approved in the
 *  view: only Approve sends the one-use token. */
export function ConfirmCard({ confirmation, onApprove, onDismiss, busy, approveLabel = "Approve" }: {
  confirmation: Confirmation; onApprove: () => void; onDismiss?: () => void; busy?: boolean; approveLabel?: string;
}) {
  const data = confirmation.preview.data ? unwrap(confirmation.preview.data) : undefined;
  return (
    <div className="view-card stack" role="group" aria-label="Approve this action">
      <strong>{confirmation.preview.summary}</strong>
      {data && <PreviewFields data={data} />}
      <p className="sub" style={{ margin: 0 }}>Nothing happens until you approve. The approval expires at {formatTime(confirmation.expiresAt)}.</p>
      <div className="inline">
        <button type="button" className="btn-danger" disabled={busy} onClick={onApprove}>{busy ? "Working…" : approveLabel}</button>
        {onDismiss && <button type="button" className="btn-quiet" disabled={busy} onClick={onDismiss}>Keep it</button>}
      </div>
    </div>
  );
}

/** Ids and bookkeeping a person doesn't need to approve an action. */
const PREVIEW_SKIP = /^(id|.*Id|createdBy|updatedBy|auditId|sessionId|at|createdAt|updatedAt)$/;

/** The preview's data as fields: plain values, one level into objects. */
function PreviewFields({ data }: { data: Record<string, unknown> }) {
  const rows: [string, string][] = [];
  const add = (k: string, v: unknown) => {
    if (PREVIEW_SKIP.test(k) || v === null || v === undefined || rows.length >= 10) return;
    if (typeof v === "object") { if (!Array.isArray(v)) for (const [k2, v2] of Object.entries(v as Record<string, unknown>)) if (typeof v2 !== "object") add(k2, v2); return; }
    rows.push([humanize(k), typeof v === "number" ? formatNumber(v) : String(v)]);
  };
  for (const [k, v] of Object.entries(data)) add(k, v);
  if (rows.length === 0) return null;
  return <dl className="kv">{rows.map(([k, v], i) => [<dt key={`k${i}`}>{k}</dt>, <dd key={`v${i}`} style={{ overflowWrap: "anywhere" }}>{v}</dd>])}</dl>;
}

export function humanize(key: string): string {
  return String(key).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());
}

export function mount(node: ReactNode): void {
  createRoot(document.getElementById("app")!).render(node);
}
