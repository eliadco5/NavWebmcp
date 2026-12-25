import type { ConsoleEntry, NetworkEntry } from "./types.js";
import { scrubSecretText, scrubSecretValue } from "./secrets.js";

// Browser-side ring buffers that run from page load, so that when a user hits
// "Report a bug" the last few minutes of console output and network traffic
// are already there. Installed once per page (idempotent — React strict mode
// and HMR re-run module code).

export const MAX_CONSOLE = 200;
export const MAX_NETWORK = 100;
export const MAX_ARG_CHARS = 2_000;
export const MAX_BODY_CHARS = 20_000;

/** Requests that are never recorded: the report submit itself (huge, and
 *  recursive) and Next's dev-overlay requests. Add your own noise (a poll, say)
 *  with installCapture({ ignoreUrls }). */
export const DEFAULT_IGNORED_URLS: readonly RegExp[] = [/\/api\/bug-report/, /\/__nextjs/, /\/_next\/static\/webpack\//];
/** NavWebMcp's call endpoint: POST { name, params } → { success, data | error }. */
export const DEFAULT_OPERATION_URL = /\/api\/call(\?|$)/;

interface CaptureState {
  console: ConsoleEntry[];
  network: NetworkEntry[];
  /** Full, unclipped, parsed `data` of the latest response per op name — used
   *  for provenance lookups only, never sent in the bundle as-is. */
  lastData: Map<string, unknown>;
  /** Total network entries ever pushed — a cursor that survives ring-buffer trimming. */
  networkTotal: number;
  installed: boolean;
  ignore: readonly RegExp[];
  operationUrl: RegExp | null;
  /** 3.13.2 (Copilot review): bumped by resetCapture. A capture that started
   *  before a reset (a response still arriving) is dropped when it finishes. */
  generation: number;
}

function state(): CaptureState {
  const g = globalThis as unknown as { __bugCapture?: CaptureState };
  return (g.__bugCapture ??= { console: [], network: [], lastData: new Map(), networkTotal: 0, installed: false, ignore: DEFAULT_IGNORED_URLS, operationUrl: DEFAULT_OPERATION_URL, generation: 0 });
}

function push<T>(arr: T[], item: T, max: number) {
  arr.push(item);
  if (arr.length > max) arr.splice(0, arr.length - max);
}

function pushNetwork(entry: NetworkEntry) {
  const s = state();
  push(s.network, entry, MAX_NETWORK);
  s.networkTotal++;
}

export function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + `… [+${s.length - max} chars]` : s;
}

/** JSON.stringify that survives cycles, Errors, DOM nodes, and functions. */
export function safeStringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_k, v) => {
      if (typeof v === "function") return `[Function ${v.name || "anonymous"}]`;
      if (typeof v === "bigint") return v.toString();
      if (v instanceof Error) return { name: v.name, message: v.message };
      if (typeof Node !== "undefined" && v instanceof Node) return `[${v.nodeName}]`;
      if (v && typeof v === "object") {
        if (seen.has(v)) return "[Circular]";
        seen.add(v);
      }
      return v;
    }) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Replaces secret keys and credential-shaped text anywhere in a JSON string
 *  (3.13.0: the text too). Non-JSON has its credential-shaped text scrubbed. */
export function redactJson(text: string): string {
  try {
    return JSON.stringify(scrubSecretValue(JSON.parse(text)));
  } catch {
    return scrubSecretText(text);
  }
}


export function recordConsole(level: ConsoleEntry["level"], args: unknown[], stack?: string) {
  push(state().console, {
    level,
    ts: new Date().toISOString(),
    message: clip(scrubSecretText(args.map(safeStringify).join(" ")), MAX_ARG_CHARS),
    ...(stack ? { stack: clip(stack, MAX_ARG_CHARS) } : {}),
  }, MAX_CONSOLE);
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function parseOp(url: string, method: string, reqBody: string | undefined, resBody: string | undefined): NetworkEntry["op"] {
  const opUrl = state().operationUrl;
  if (method !== "POST" || !opUrl || !opUrl.test(url) || !reqBody) return undefined;
  try {
    const { name, params } = JSON.parse(reqBody) as { name?: string; params?: unknown };
    if (typeof name !== "string") return undefined;
    let success: boolean | null = null;
    let errorCode: string | undefined;
    if (resBody) {
      try {
        const r = JSON.parse(resBody) as { success?: boolean; error?: { code?: string } };
        success = typeof r.success === "boolean" ? r.success : null;
        errorCode = r.error?.code;
      } catch { /* truncated/non-JSON body */ }
    }
    // 3.13.0: the raw request's params go through the same secret filter.
    return { name, params: scrubSecretValue(params ?? {}), success, ...(errorCode ? { errorCode } : {}) };
  } catch {
    return undefined;
  }
}

export interface CaptureOptions {
  /** More URLs never to record, on top of DEFAULT_IGNORED_URLS. */
  ignoreUrls?: readonly RegExp[];
  /** POSTs to this URL are read as business operations ({ name, params } in,
   *  { success, data | error } out), which provenance, scenarios and the repro use.
   *  Default: NavWebMcp's /api/call. null turns it off. */
  operationUrl?: RegExp | null;
}

/** Starts the console and network ring buffers. Call once, as early as you can
 *  (they only see what happens after). Idempotent; does nothing on the server. */
export function installCapture(opts: CaptureOptions = {}): void {
  if (typeof window === "undefined") return;
  const s = state();
  if (s.installed) return;
  s.installed = true;
  s.ignore = [...DEFAULT_IGNORED_URLS, ...(opts.ignoreUrls ?? [])];
  if (opts.operationUrl !== undefined) s.operationUrl = opts.operationUrl;

  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      try { recordConsole(level, args); } catch { /* never break logging */ }
      original(...args);
    };
  }

  window.addEventListener("error", (e) => {
    recordConsole("error", [`Uncaught ${e.message}`, `${e.filename}:${e.lineno}:${e.colno}`], e.error?.stack);
  });
  window.addEventListener("unhandledrejection", (e) => {
    const reason = e.reason;
    recordConsole("error", ["Unhandled promise rejection:", reason], reason instanceof Error ? reason.stack : undefined);
  });

  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    if (s.ignore.some((re) => re.test(url))) return originalFetch(input, init);

    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const reqBody = typeof init?.body === "string" ? clip(redactJson(init.body), MAX_BODY_CHARS) : undefined;
    const started = performance.now();
    const ts = new Date().toISOString();
    const generation = s.generation;
    const current = () => state().generation === generation;
    try {
      const res = await originalFetch(input, init);
      // Read a clone so the caller still gets an unconsumed body.
      res.clone().text().then((text) => {
        // 3.13.2: started before a reset (sign-out, another user): not theirs to keep.
        if (!current()) return;
        const op = parseOp(url, method, init?.body as string | undefined, text);
        if (op?.success) {
          try { s.lastData.set(op.name, (JSON.parse(text) as { data?: unknown }).data); } catch { /* non-JSON */ }
        }
        pushNetwork({
          method, url, status: res.status, durationMs: Math.round(performance.now() - started), ts,
          ...(reqBody !== undefined ? { requestBody: reqBody } : {}),
          responseBody: clip(redactJson(text), MAX_BODY_CHARS),
          ...(op ? { op } : {}),
        });
      }).catch(() => {});
      return res;
    } catch (err) {
      if (!current()) throw err;
      pushNetwork({
        method, url, status: null, durationMs: Math.round(performance.now() - started), ts,
        ...(reqBody !== undefined ? { requestBody: reqBody } : {}),
        error: err instanceof Error ? err.message : String(err),
        ...(() => { const op = parseOp(url, method, init?.body as string | undefined, undefined); return op ? { op } : {}; })(),
      });
      throw err;
    }
  };
}

export function getConsoleLog(): ConsoleEntry[] {
  return [...state().console];
}

export function getNetworkLog(): NetworkEntry[] {
  return [...state().network];
}

/** Most recent operation call (successful or not) for `opName`. */
export function findLastCall(opName: string): NetworkEntry | undefined {
  const net = state().network;
  for (let i = net.length - 1; i >= 0; i--) if (net[i].op?.name === opName) return net[i];
  return undefined;
}

/** Opaque position in the network log; pass to networkSince() later. */
export function networkCursor(): number {
  return state().networkTotal;
}

/** Entries recorded after `cursor` (as many as the ring buffer still holds). */
export function networkSince(cursor: number): NetworkEntry[] {
  const s = state();
  const n = Math.min(s.networkTotal - cursor, s.network.length);
  return n > 0 ? s.network.slice(-n) : [];
}

/** Full `data` of the latest successful response of `opName`, if seen. */
export function lastDataFor(opName: string): { found: boolean; data?: unknown } {
  const m = state().lastData;
  return m.has(opName) ? { found: true, data: m.get(opName) } : { found: false };
}

/** Records a response without going through fetch — tests, and callers that
 *  already hold the parsed data. */
export function noteResponse(opName: string, data: unknown): void {
  state().lastData.set(opName, data);
}

/** Forget the captured console, network and last responses (3.13.0: also
 *  on sign-out and role changes; see resetDiagnostics). */
export function resetCapture(): void {
  const s = state();
  s.console.length = 0;
  s.network.length = 0;
  s.networkTotal = 0;
  s.lastData.clear();
  s.generation = (s.generation ?? 0) + 1;
}
