// MCP Events (NavWebMcp 2.9.0): the event log and the hook execute() calls.
// Client-safe: execute() is bundled into the browser. The host installs the
// per-operation sources and a shared log with installEvents(). With nothing
// installed (the browser, tests), nothing is emitted.
import type { OperationContext } from "../types.js";

/** One stored occurrence. `owner` is the user it belongs to, for delivery-time RBAC. */
export interface StoredEvent {
  eventId: string;
  name: string;
  /** ISO 8601, when it happened. */
  timestamp: string;
  data: Record<string, unknown>;
  owner?: string;
  /** 3.8.0: the one agent client it is for, when it is private to it (action.completed). */
  audience?: string;
}

/** A position in one event type's log: `<ms>-<seq>`, ordered (a Redis stream id). */
export type LogPosition = string;

export interface LogEntry {
  pos: LogPosition;
  event: StoredEvent;
}

export interface EventLog {
  append(event: StoredEvent): Promise<void>;
  /** The newest entry's position; "0-0" when the log is empty. */
  head(name: string): Promise<LogPosition>;
  /** Up to `count` entries after `after` (exclusive) and at or after `fromMs`, oldest first. */
  read(name: string, after: LogPosition, fromMs: number, count: number): Promise<LogEntry[]>;
  /** 3.11.4: the newest position the count limit removed ("0-0": none). A
   *  cursor before it may have missed events, whatever its age. */
  trimmedUpTo?(name: string): Promise<LogPosition>;
}

/** What a write operation emits, given its input, its output and what it saw first. */
export interface EventSource {
  /** Runs before the handler: capture what the write is about to remove. */
  before?(input: Record<string, unknown>, ctx: OperationContext): unknown;
  after(c: { input: Record<string, unknown>; output: unknown; before: unknown; ctx: OperationContext }): EventDraft[];
}

export interface EventDraft {
  name: string;
  data: Record<string, unknown>;
  owner?: string;
}

interface EventsPort {
  log: EventLog;
  sources: Record<string, EventSource>;
}

declare global {
  // eslint-disable-next-line no-var
  var __eventsPort: EventsPort | undefined;
  // eslint-disable-next-line no-var
  var __eventsMem: Map<string, LogEntry[]> | undefined;
  // eslint-disable-next-line no-var
  var __eventsLastPos: { ms: number; seq: number } | undefined;
}

export function installEvents(port: EventsPort): void {
  globalThis.__eventsPort = port;
}

export function eventLog(): EventLog {
  return globalThis.__eventsPort?.log ?? memoryEventLog;
}

/** Retention (EVENTS_RETENTION_SECONDS, default 3 days): how far back a cursor
 *  may resume. Older cursors get `truncated: true`. */
export function eventsRetentionMs(): number {
  const n = Number(typeof process !== "undefined" ? process.env?.EVENTS_RETENTION_SECONDS : undefined);
  return (Number.isFinite(n) && n > 0 ? n : 3 * 24 * 60 * 60) * 1000;
}

/** Most entries kept per event type (EVENTS_MAX_PER_TYPE, default 10,000). */
export function eventsMaxPerType(): number {
  const n = Number(typeof process !== "undefined" ? process.env?.EVENTS_MAX_PER_TYPE : undefined);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 10_000;
}

/**
 * Called by execute() just before a write's handler runs. Returns what to call
 * with the handler's output once it succeeded, or undefined when the operation
 * emits nothing (or nothing is installed). Dry runs and idempotent replays never
 * get this far, so they emit nothing. Never throws: an event that can't be
 * stored is logged, and the write still succeeds.
 */
export function captureEvents(
  opName: string,
  input: Record<string, unknown>,
  ctx: OperationContext
): ((output: unknown) => Promise<void>) | undefined {
  const port = globalThis.__eventsPort;
  const source = port?.sources[opName];
  if (!port || !source) return undefined;
  let before: unknown;
  try {
    before = source.before?.(input, ctx);
  } catch (err) {
    console.warn(`[events] ${opName}: could not capture state before the write:`, err);
  }
  return async (output) => {
    try {
      const drafts = source.after({ input, output, before, ctx });
      const at = new Date().toISOString();
      for (const d of drafts) {
        await port.log.append({ eventId: `evt_${globalThis.crypto.randomUUID()}`, name: d.name, timestamp: at, data: d.data, ...(d.owner && { owner: d.owner }) });
      }
    } catch (err) {
      console.warn(`[events] ${opName}: could not store an event:`, err);
    }
  };
}

// ── In-memory log (per process) ──────────────────────────────────────────────

export function posMs(pos: LogPosition): number {
  const ms = Number(pos.split("-")[0]);
  return Number.isFinite(ms) ? ms : 0;
}

/** -1, 0 or 1, comparing two positions in order. */
export function comparePos(a: LogPosition, b: LogPosition): number {
  const [am, as] = a.split("-").map(Number);
  const [bm, bs] = b.split("-").map(Number);
  return am !== bm ? (am < bm ? -1 : 1) : as === bs ? 0 : as < bs ? -1 : 1;
}

function nextPos(): LogPosition {
  const now = Date.now();
  const last = (globalThis.__eventsLastPos ??= { ms: 0, seq: 0 });
  if (now > last.ms) {
    last.ms = now;
    last.seq = 0;
  } else {
    last.seq += 1;
  }
  return `${last.ms}-${last.seq}`;
}

function memLog(name: string): LogEntry[] {
  const map = (globalThis.__eventsMem ??= new Map());
  let list = map.get(name);
  if (!list) map.set(name, (list = []));
  return list;
}

declare global {
  // eslint-disable-next-line no-var
  var __eventsTrimmed: Map<string, LogPosition> | undefined;
}

export const memoryEventLog: EventLog = {
  async append(event) {
    const list = memLog(event.name);
    list.push({ pos: nextPos(), event });
    const floor = Date.now() - eventsRetentionMs();
    let drop = 0;
    while (drop < list.length && posMs(list[drop].pos) < floor) drop++;
    const byCount = list.length - eventsMaxPerType();
    if (byCount > 0) {
      const trimmed = (globalThis.__eventsTrimmed ??= new Map<string, LogPosition>());
      const last = list[byCount - 1].pos;
      if (comparePos(last, trimmed.get(event.name) ?? "0-0") > 0) trimmed.set(event.name, last);
    }
    drop = Math.max(drop, byCount);
    if (drop > 0) list.splice(0, drop);
  },
  async trimmedUpTo(name) {
    return globalThis.__eventsTrimmed?.get(name) ?? "0-0";
  },
  async head(name) {
    const list = memLog(name);
    return list.length > 0 ? list[list.length - 1].pos : "0-0";
  },
  async read(name, after, fromMs, count) {
    const out: LogEntry[] = [];
    for (const e of memLog(name)) {
      if (comparePos(e.pos, after) <= 0 || posMs(e.pos) < fromMs) continue;
      out.push(e);
      if (out.length >= count) break;
    }
    return out;
  },
};

/** Tests only: forget every in-memory event. */
export function resetMemoryEvents(): void {
  globalThis.__eventsMem = new Map();
  globalThis.__eventsTrimmed = new Map();
}
