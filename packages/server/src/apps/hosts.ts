// Which MCP clients render MCP Apps views (NavWebMcp 3.1.0).
//
// A host declares the Apps extension (io.modelcontextprotocol/ui) in its client
// capabilities, with the HTML MIME type among its `mimeTypes`. Where it says so
// depends on the MCP era:
//   - 2026-07-28: on every request, in params._meta["io.modelcontextprotocol/clientCapabilities"];
//   - 2025 clients: once, in `initialize`. The server is stateless (a new one per
//     request), so that answer is remembered per bearer token, in shared state,
//     for the tools/list that follows on a later request.
import { getUiCapability } from "@modelcontextprotocol/ext-apps/server";
import { tokenKey } from "../hash.js";
import { APP_MIME_TYPE } from "./constants.js";

/** 3.11.4: the most tokens whose Apps answer is remembered. */
const MAX_ENTRIES = 5000;

/** One JSON-RPC message, as far as detection reads it. */
export interface RpcLike {
  method?: unknown;
  params?: unknown;
}

const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";

function declaresApps(capabilities: unknown): boolean {
  const mimeTypes = (getUiCapability(capabilities as Parameters<typeof getUiCapability>[0]) as { mimeTypes?: unknown } | undefined)?.mimeTypes;
  return Array.isArray(mimeTypes) && mimeTypes.includes(APP_MIME_TYPE);
}

/** What the messages of one HTTP request say about Apps support:
 *  `initialize` (2025 era) gives a lasting answer for the token, a request's own
 *  envelope (2026-07-28) an answer for that request, and neither gives nothing. */
export function appsDeclared(messages: RpcLike[]): { initialize?: boolean; request?: boolean } {
  const out: { initialize?: boolean; request?: boolean } = {};
  for (const m of messages) {
    const params = (m.params ?? undefined) as { capabilities?: unknown; _meta?: Record<string, unknown> } | undefined;
    if (m.method === "initialize") out.initialize = declaresApps(params?.capabilities);
    const envelope = params?._meta?.[CLIENT_CAPABILITIES_META_KEY];
    if (envelope !== undefined) out.request = (out.request ?? false) || declaresApps(envelope);
  }
  return out;
}

// ── Per-token memory of a 2025-era initialize ────────────────────────────────
interface AppsHostEntry {
  apps: boolean;
  touchedAt: number;
}
interface AppsHostStore {
  entries: Map<string, AppsHostEntry>;
}
declare global {
  // eslint-disable-next-line no-var
  var __appsHostStore: AppsHostStore | undefined;
}
const store: AppsHostStore = globalThis.__appsHostStore ?? (globalThis.__appsHostStore = { entries: new Map() });

const TTL_MS = 24 * 60 * 60 * 1000;

function gc(now: number) {
  for (const [token, e] of store.entries) if (now - e.touchedAt > TTL_MS) store.entries.delete(token);
}

/** Remember what this token's client said in `initialize`. A later initialize
 *  without the extension (another client on the same token) clears it. */
export function noteInitialize(token: string, apps: boolean): void {
  if (!token) return;
  const now = Date.now();
  gc(now);
  // 3.11.4: under the token's hash, never the token; at most MAX_ENTRIES.
  const key = tokenKey(token);
  if (!apps) { store.entries.delete(key); return; }
  store.entries.delete(key);
  while (store.entries.size >= MAX_ENTRIES) store.entries.delete(store.entries.keys().next().value!);
  store.entries.set(key, { apps, touchedAt: now });
}

/** Whether this request's client renders Apps views: its own envelope when it
 *  has one (2026-07-28), else what the token's `initialize` said. */
export function isAppsHost(token: string, request: boolean | undefined): boolean {
  if (request !== undefined) return request;
  const e = token ? store.entries.get(tokenKey(token)) : undefined;
  if (!e || Date.now() - e.touchedAt > TTL_MS) return false;
  return e.apps;
}

export type AppsHostSnapshot = [string, AppsHostEntry][];

/** For lib/shared-state. */
export function snapshotAppsHosts(): AppsHostSnapshot {
  return [...store.entries];
}

export function restoreAppsHosts(data: AppsHostSnapshot): void {
  store.entries.clear();
  const cutoff = Date.now() - TTL_MS;
  // 3.11.4: an entry stored before keys were hashed is a raw token: dropped.
  for (const [key, e] of data ?? []) if (e.touchedAt > cutoff && /^t1:[0-9a-f]{32}$/.test(key) && store.entries.size < MAX_ENTRIES) store.entries.set(key, e);
}
