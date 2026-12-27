// events/stream: MCP Events push delivery (NavWebMcp 3.5.0). Server-only.
//
// The client holds one request open per subscription and gets its events as
// notifications on the request's SSE response: `active` first (the start
// cursor, `truncated`, the granted heartbeat), then an `event` per match and a
// `heartbeat` whenever the stream has been quiet for `heartbeatMs`. Every
// message carries the request id as `_meta["io.modelcontextprotocol/subscriptionId"]`.
//
// The stream reads the same log, with the same filters, RBAC and cursors as
// events/poll (./poll.ts): a cursor from either mode resumes the other.
//
// A serverless function lives at most 60 s (Vercel), so the stream ends itself
// before that (EVENTS_STREAM_MAX_MS, default 50 s) with the empty final result;
// every cursor it sent is safe to resume from, and the client reconnects with
// the last one. Events written on this instance wake the stream at once
// (./wake.ts); events from other instances are found by reading the shared log
// every EVENTS_STREAM_POLL_MS (default 5 s).
//
// The subscriber is re-authorised as it goes (./access.ts): a revoked agent
// client or session, or a role or scope that no longer allows the type, ends the
// stream with `notifications/events/terminated`.
import { z } from "zod";
import { posMs, comparePos, type LogPosition } from "@navwebmcp/server";
import { issueDetails } from "@navwebmcp/server";
import {
  checkSubscription, EventsError, EVENTS_ERRORS, mintCursor, readFrom, startPoint,
  type StartPoint, type Viewer,
} from "./poll";
import type { EventType } from "./types";
import { currentViewer, frozenNow, recheck, terminationError } from "./access";
import { onNextAppend } from "./wake";
import { StoreUnavailable } from "@/lib/management/records";

export const SUBSCRIPTION_ID_KEY = "io.modelcontextprotocol/subscriptionId";

function envMs(name: string, fallback: number, min: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

/** How long one stream is held before the server closes it (default 50 s, under Vercel's 60 s). */
export const streamMaxMs = () => envMs("EVENTS_STREAM_MAX_MS", 50_000, 100);
/** How often a held stream reads the shared log for other instances' events (default 5 s). */
export const streamPollMs = () => envMs("EVENTS_STREAM_POLL_MS", 5_000, 50);
/** How often the subscriber is re-authorised (default 5 s). */
const reauthMs = () => envMs("EVENTS_STREAM_REAUTH_MS", 5_000, 50);
/** The heartbeat granted without a suggestion; the spec recommends 30 s. */
const defaultHeartbeatMs = () => envMs("EVENTS_STREAM_HEARTBEAT_MS", 30_000, 50);
const MAX_HEARTBEAT_MS = 30_000;
const MIN_HEARTBEAT_MS = 5_000;
/** Events sent per log read, at most; the next read follows at once. */
const READ_MAX = 100;

/** The heartbeat interval granted for a client's suggestion. */
export function grantHeartbeat(suggested: number | undefined): number {
  const d = defaultHeartbeatMs();
  if (suggested === undefined) return Math.min(d, MAX_HEARTBEAT_MS);
  return Math.max(Math.min(MIN_HEARTBEAT_MS, d), Math.min(suggested, MAX_HEARTBEAT_MS));
}

// ── Slots ────────────────────────────────────────────────────────────────────
// events/stream is exempt from the request gate (the spec says so), so it has
// its own bound: a few open streams per agent client, and a ceiling per instance.

export const maxStreamsPerClient = () => envMs("EVENTS_MAX_STREAMS", 5, 1);
export const maxStreamsPerInstance = () => envMs("EVENTS_MAX_STREAMS_INSTANCE", 200, 1);

declare global {
  // eslint-disable-next-line no-var
  var __eventStreams: { total: number; byClient: Map<string, number> } | undefined;
}

function slots() {
  return (globalThis.__eventStreams ??= { total: 0, byClient: new Map() });
}

/** 3.11.4: open streams one person may hold across all their agent clients. */
export const maxStreamsPerUser = () => envMs("EVENTS_MAX_STREAMS_USER", 10, 1);

/** Take a stream slot for `clientKey` (and its person, `userKey`), or throw ResourceExhausted. Returns the release. */
export function acquireStreamSlot(clientKey: string, userKey?: string): () => void {
  const s = slots();
  const mine = s.byClient.get(clientKey) ?? 0;
  if (mine >= maxStreamsPerClient()) {
    throw new EventsError(EVENTS_ERRORS.ResourceExhausted, `This agent client already holds ${mine} open event streams; close one or poll instead.`, { limit: "streams", max: maxStreamsPerClient() });
  }
  const personKey = userKey ? `user:${userKey}` : undefined;
  const theirs = personKey ? s.byClient.get(personKey) ?? 0 : 0;
  if (personKey && theirs >= maxStreamsPerUser()) {
    throw new EventsError(EVENTS_ERRORS.ResourceExhausted, `This account's agents already hold ${theirs} open event streams; close one or poll instead.`, { limit: "streams", max: maxStreamsPerUser() });
  }
  if (s.total >= maxStreamsPerInstance()) {
    throw new EventsError(EVENTS_ERRORS.ResourceExhausted, "Too many open event streams on this server; retry shortly.", { limit: "streams", retryAfterMs: 5000 });
  }
  s.byClient.set(clientKey, mine + 1);
  if (personKey) s.byClient.set(personKey, theirs + 1);
  s.total++;
  let released = false;
  const drop = (k: string) => {
    const n = (s.byClient.get(k) ?? 1) - 1;
    if (n <= 0) s.byClient.delete(k);
    else s.byClient.set(k, n);
  };
  return () => {
    if (released) return;
    released = true;
    s.total--;
    drop(clientKey);
    if (personKey) drop(personKey);
  };
}

// ── Cancellation by notification ─────────────────────────────────────────────
// A 2025-era SDK client cancels a request by POSTing `notifications/cancelled`
// and keeps the stream's HTTP request open. On a stateless server that POST
// reaches a fresh server instance, so the route hands it here: a stream open on
// this instance for that agent client and request id stops at once. (On another
// instance it ends at its deadline.) A 2026-07-28 client aborts the request,
// which the stream sees as its signal.

declare global {
  // eslint-disable-next-line no-var
  var __eventStreamCancels: Map<string, (() => void)[]> | undefined;
}

function cancels(): Map<string, (() => void)[]> {
  return (globalThis.__eventStreamCancels ??= new Map());
}

const cancelKey = (clientKey: string, requestId: string | number) => `${clientKey}\u0000${String(requestId)}`;

/** Register `fn` to stop the stream `requestId` of `clientKey`. Returns the unregister. */
export function onCancel(clientKey: string, requestId: string | number, fn: () => void): () => void {
  const k = cancelKey(clientKey, requestId);
  const list = cancels().get(k) ?? [];
  list.push(fn);
  cancels().set(k, list);
  return () => {
    const now = cancels().get(k);
    if (!now) return;
    const rest = now.filter((f: () => void) => f !== fn);
    if (rest.length) cancels().set(k, rest);
    else cancels().delete(k);
  };
}

/** Stop the most recently opened stream `requestId` of `clientKey` on this instance, if any. */
export function cancelStream(clientKey: string, requestId: string | number): boolean {
  const list = cancels().get(cancelKey(clientKey, requestId));
  const fn = list?.at(-1);
  if (!fn) return false;
  fn();
  return true;
}

/** Open streams on this instance (for tests and the admin view). */
export function openStreams(clientKey?: string): number {
  return clientKey === undefined ? slots().total : (slots().byClient.get(clientKey) ?? 0);
}

// ── Opening ──────────────────────────────────────────────────────────────────

const StreamParams = z.object({
  name: z.string().min(1).max(128),
  arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: z.string().max(2048).nullable().optional(),
  maxAgeMs: z.number().int().min(0).optional(),
  heartbeatMs: z.number().int().min(1).optional(),
}).passthrough();

export interface PreparedStream {
  type: EventType;
  args: Record<string, unknown>;
  start: StartPoint;
  heartbeatMs: number;
}

/** Validate an events/stream request and find where it starts. Throws EventsError
 *  (sent as a plain JSON-RPC error, before any notification). */
export async function prepareStream(raw: unknown, viewer: Viewer, now = Date.now()): Promise<PreparedStream> {
  const p = StreamParams.safeParse(raw ?? {});
  if (!p.success) throw new EventsError(EVENTS_ERRORS.InvalidParams, "Invalid events/stream params.", { details: issueDetails(p.error.issues, []) });
  const { type, args } = checkSubscription(p.data.name, p.data.arguments, viewer);
  const start = await startPoint(type, args, viewer, p.data.cursor, p.data.maxAgeMs, now);
  return { type, args, start, heartbeatMs: grantHeartbeat(p.data.heartbeatMs) };
}

// ── Running ──────────────────────────────────────────────────────────────────

export interface StreamSink {
  /** Send one notification on the stream. Throws once the connection is gone. */
  notify(method: string, params: Record<string, unknown>): Promise<void>;
  /** Aborted when the client goes away. */
  signal: AbortSignal;
}

export interface StreamOutcome {
  ended: "deadline" | "aborted" | "terminated" | "disconnected";
  sent: number;
}

/** A write to the stream failed: the client has gone. */
class Disconnected extends Error {}

/** Resolve after `ms`, on the next same-instance append of `name`, or on abort. */
function wait(ms: number, name: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) return resolve();
    let cancel = () => {};
    const done = () => {
      clearTimeout(timer);
      cancel();
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    cancel = onNextAppend(name, done);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Deliver a prepared stream until its deadline, the client leaves, or access ends. */
export async function runStream(
  prepared: PreparedStream, viewer: Viewer, sink: StreamSink, opts: { subscriptionId: string | number; sid?: string }
): Promise<StreamOutcome> {
  const { type, args, start, heartbeatMs } = prepared;
  const meta = { [SUBSCRIPTION_ID_KEY]: opts.subscriptionId };
  const began = Date.now();
  const deadline = began + streamMaxMs();
  const pollMs = streamPollMs();
  let sent = 0;

  // A truncated start skips past the gap: the cursors sent say so.
  let pos: LogPosition = start.pos;
  const floorPos = (): LogPosition =>
    start.truncated && start.given && comparePos(pos, start.given) === 0 ? `${Math.max(posMs(start.given), start.floor)}-0` : pos;
  const cursorAt = (p: LogPosition, t: number) => mintCursor({ ...start.bind, p, t });

  const send = async (method: string, params: Record<string, unknown>) => {
    try {
      await sink.notify(method, { ...params, _meta: meta });
    } catch {
      throw new Disconnected();
    }
  };

  try {
    await send("notifications/events/active", { cursor: await cursorAt(floorPos(), start.t), truncated: start.truncated, heartbeatMs });
  } catch {
    return { ended: "disconnected", sent };
  }
  let lastSent = Date.now();
  let lastAuth = began;
  // 3.12.3 (security P8): the subscriber as last re-checked (current denies).
  let reader: Viewer = currentViewer(viewer);
  // Nothing to replay without a cursor: the log is read from the head on.
  let fromMs = start.fromMs;

  try {
    for (;;) {
      if (sink.signal.aborted) return { ended: "aborted", sent };
      const now = Date.now();
      if (now >= deadline) return { ended: "deadline", sent };

      if (now - lastAuth >= reauthMs()) {
        lastAuth = now;
        let checked;
        try {
          checked = await recheck(type.name, args, viewer, opts.sid, now);
        } catch (err) {
          // PR 8 self-review: access can't be worked out right now (the shared
          // store didn't answer): end the stream as at its deadline; the client
          // resumes from its cursor. Never keep streaming unchecked.
          if (err instanceof StoreUnavailable) return { ended: "deadline", sent };
          throw err;
        }
        if ("why" in checked) {
          await send("notifications/events/terminated", { error: terminationError(checked.why) }).catch(() => undefined);
          return { ended: "terminated", sent };
        }
        // 3.13.2 (scan 2026-12-25): an admin's freeze of the person or the client ends it.
        if (await frozenNow(viewer)) {
          await send("notifications/events/terminated", { error: terminationError({ code: -32024, message: "Forbidden", reason: "Paused by an admin" }) }).catch(() => undefined);
          return { ended: "terminated", sent };
        }
        reader = checked.viewer;
      }

      const read = await readFrom(type, args, reader, pos, fromMs, READ_MAX);
      for (let i = 0; i < read.events.length; i++) {
        if (sink.signal.aborted) return { ended: "aborted", sent };
        const p = read.positions[i];
        await send("notifications/events/event", { ...read.events[i], cursor: await cursorAt(p, posMs(p)) });
        sent++;
        lastSent = Date.now();
      }
      if (comparePos(read.pos, pos) !== 0) {
        pos = read.pos;
        fromMs = 0;
      }
      if (!read.exhausted) continue; // more waiting in the log: read on at once

      const quiet = Date.now() - lastSent;
      if (quiet >= heartbeatMs) {
        // Seen the whole log up to now: safe to persist even though nothing matched.
        await send("notifications/events/heartbeat", { cursor: await cursorAt(floorPos(), Date.now()) });
        lastSent = Date.now();
      }
      const until = Math.min(deadline, lastSent + heartbeatMs, Date.now() + pollMs, lastAuth + reauthMs());
      await wait(until - Date.now(), type.name, sink.signal);
    }
  } catch (err) {
    if (sink.signal.aborted) return { ended: "aborted", sent };
    if (err instanceof Disconnected) return { ended: "disconnected", sent };
    throw err;
  }
}
