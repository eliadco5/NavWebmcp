// events/list and events/poll (NavWebMcp 2.9.0, MCP Events poll delivery).
//
// Poll keeps no state per client on the server: the cursor carries everything.
// It is HMAC'd with the confirmation-token key and bound to the caller, the
// event type and the subscription's arguments, so it can't be forged, shared or
// replayed against another filter. It holds two things: the last log position
// the client was shown (`p`) and the time up to which it has seen the whole log
// (`t`). A cursor whose `t` is older than the retention (or than the client's
// own maxAgeMs) may have missed trimmed events: the poll then answers
// `truncated: true` and resumes from the oldest point it can serve.
import { z } from "zod";
import { roleSatisfies, type Role } from "@/lib/auth";
import { confirmationPort } from "@navwebmcp/server";
import { canonicalArgs, sha256Hex } from "@navwebmcp/server";
import { inputObject, toJsonSchema } from "@navwebmcp/server";
import { wrappedSchema, wrapUntrusted } from "@navwebmcp/server";
import { issueDetails } from "@navwebmcp/server";
import { comparePos, eventLog, eventsRetentionMs, posMs, type LogPosition } from "@navwebmcp/server";
import { EVENT_TYPES, EVENT_TYPE_BY_NAME, type EventType } from "./types";
import { canAccess, reachesModules, roleOf, type Access, type TokenScope } from "@navwebmcp/server";
import { registry } from "@navwebmcp/server";

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

/** JSON-RPC error codes from the Events extension (and the JSON-RPC base). */
export const EVENTS_ERRORS = {
  InvalidParams: -32602,
  HeaderMismatch: -32020,
  NotFound: -32023,
  Forbidden: -32024,
  ResourceExhausted: -32025,
  Unsupported: -32026,
  CallbackEndpointError: -32027,
} as const;

export class EventsError extends Error {
  constructor(readonly code: number, message: string, readonly data?: Record<string, unknown>) {
    super(message);
  }
}

export interface Viewer {
  userId: string;
  role: Role;
  /** The agent client the token identifies; "" when none. */
  clientId: string;
  /** The token's scope (2.10.0), checked at subscribe time and at delivery. */
  scope?: TokenScope;
  /** 3.12.3 (security P8): the person's per-operation grants and denies (IdP), as they are now. */
  grants?: readonly string[];
  denies?: readonly string[];
  /** 3.12.3: when the token that authorised it expires (ms); a webhook grant never outlives it. */
  tokenExp?: number;
}

/** Whether the caller reaches the event type: a scoped token one of its modules
 *  (2.10.0), and (3.12.3) one of its reader operations with the caller's
 *  current denies and scope applied, scoped token or not. */
function inScope(type: EventType, access: Access): boolean {
  if (!reachesModules(access, type.modules, registry)) return false;
  if (!type.readers) return true;
  return type.readers.some((name) => {
    const op = registry.find((o) => o.name === name);
    return op !== undefined && canAccess(access, op);
  });
}

/** Recommended wait between polls (EVENTS_POLL_MS, default 5 s). */
export function nextPollMs(): number {
  const n = Number(process.env.EVENTS_POLL_MS);
  return Number.isFinite(n) && n >= 1000 ? n : 5000;
}

const DEFAULT_MAX_EVENTS = 50;
const MAX_MAX_EVENTS = 100;
/** Log entries looked at per poll at most (filtered ones included), so one poll stays cheap. */
const SCAN_LIMIT = 1000;
const SCAN_BATCH = 200;

function jsonSchema(shape: z.ZodRawShape, strict: boolean): Record<string, unknown> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { $schema: _dialect, ...rest } = toJsonSchema(strict ? inputObject(shape) : wrappedSchema(z.object(shape)));
  return rest;
}

const descriptorCache = new Map<string, Record<string, unknown>>();

function descriptor(t: EventType): Record<string, unknown> {
  let d = descriptorCache.get(t.name);
  if (!d) {
    d = {
      name: t.name,
      description: t.description,
      // Push (3.5.0): events/stream, ./stream.ts. Webhook (3.4.0): events/subscribe, ./webhooks/.
      delivery: ["poll", "push", "webhook"],
      inputSchema: jsonSchema(t.args, true),
      payloadSchema: jsonSchema(t.payload, false),
    };
    descriptorCache.set(t.name, d);
  }
  return d;
}

/** events/list: the event types this caller's role and token scope may subscribe to. */
export function listEventTypes(access: Access): Record<string, unknown>[] {
  return EVENT_TYPES.filter((t) => roleSatisfies(roleOf(access), t.roles) && inScope(t, access)).map(descriptor);
}

// ── Cursors ──────────────────────────────────────────────────────────────────

const VERSION = "e1";

export interface CursorBody {
  n: string; // event type
  u: string; // user
  c: string; // agent client
  h: string; // hash of the subscription arguments
  p: LogPosition;
  t: number; // seen the whole log up to this time (ms)
}

function b64url(s: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): string {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function equalStrings(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export const argsHash = async (args: Record<string, unknown>) => (await sha256Hex(canonicalArgs(args))).slice(0, 32);

export async function mintCursor(body: CursorBody): Promise<string> {
  const encoded = b64url(JSON.stringify(body));
  // The "e1." prefix is signed too, so a confirmation token or a list cursor
  // (same key) can never pass for an events cursor.
  return `${VERSION}.${encoded}.${await confirmationPort().sign(`${VERSION}.${encoded}`)}`;
}

function badCursor(message: string): EventsError {
  return new EventsError(EVENTS_ERRORS.InvalidParams, message, { field: "cursor", hint: "Poll with cursor: null to start from now." });
}

export async function openCursor(cursor: string, bind: Omit<CursorBody, "p" | "t">): Promise<CursorBody> {
  const parts = cursor.split(".");
  let body: CursorBody | undefined;
  if (parts.length === 3 && parts[0] === VERSION) {
    try {
      body = JSON.parse(fromB64url(parts[1])) as CursorBody;
    } catch {
      body = undefined;
    }
  }
  const sig = body && (await confirmationPort().sign(`${parts[0]}.${parts[1]}`));
  if (!body || !sig || !equalStrings(sig, parts[2]) || typeof body.p !== "string" || !/^\d+-\d+$/.test(body.p) || !Number.isFinite(body.t)) {
    throw badCursor("Not an events cursor this server issued.");
  }
  if (body.n !== bind.n) throw badCursor(`This cursor belongs to '${body.n}', not '${bind.n}'.`);
  if (body.u !== bind.u || body.c !== bind.c) throw badCursor("This cursor was issued to another caller.");
  if (body.h !== bind.h) throw badCursor("This cursor belongs to a subscription with other arguments; send the same arguments.");
  return body;
}

// ── Poll ─────────────────────────────────────────────────────────────────────

const PollParams = z.object({
  name: z.string().min(1).max(128),
  arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: z.string().max(2048).nullable().optional(),
  maxAgeMs: z.number().int().min(0).optional(),
  maxEvents: z.number().int().min(1).optional(),
}).passthrough();

export type PollParams = z.infer<typeof PollParams>;

export interface PollResult {
  resultType: "complete";
  events: { eventId: string; name: string; timestamp: string; data: Record<string, unknown> }[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}

function issues(error: z.ZodError, prefix: string) {
  return issueDetails(error.issues, prefix ? [prefix] : []);
}

/** The event type `name`, if this caller may subscribe to it with `args`. */
export function checkSubscription(name: string, args: unknown, viewer: Viewer): { type: EventType; args: Record<string, unknown> } {
  const type = EVENT_TYPE_BY_NAME.get(name);
  if (!type) throw new EventsError(EVENTS_ERRORS.NotFound, `No event type named '${name}'. Call events/list.`, { kind: "event" });
  if (!roleSatisfies(viewer.role, type.roles)) {
    throw new EventsError(EVENTS_ERRORS.Forbidden, `Role '${viewer.role}' may not subscribe to '${name}'.`, { reason: "role" });
  }
  if (!inScope(type, viewer)) {
    throw new EventsError(EVENTS_ERRORS.Forbidden, `'${name}' isn't available to this caller: its token's scope or the organisation's access policy leaves out every operation that reads it.`, { reason: "scope" });
  }
  const parsed = inputObject(type.args).safeParse(args ?? {});
  if (!parsed.success) {
    throw new EventsError(EVENTS_ERRORS.InvalidParams, `The arguments don't match ${name}'s inputSchema.`, { details: issues(parsed.error, "arguments") });
  }
  return { type, args: parsed.data as Record<string, unknown> };
}

/** Whether `viewer` may see this occurrence: role at delivery, then ownership. */
export function visible(type: EventType, viewer: Viewer, owner: string | undefined, audience?: string): boolean {
  if (!roleSatisfies(viewer.role, type.roles)) return false;
  if (!inScope(type, viewer)) return false;
  // 3.8.0: the owner's own agent client only, whatever the role.
  if (type.ownerOnly) return owner !== undefined && owner === viewer.userId && (audience === undefined || audience === viewer.clientId);
  if (type.ownerScoped && !roleSatisfies(viewer.role, ["support"])) return owner !== undefined && owner === viewer.userId;
  return true;
}

/** One delivered occurrence, as poll returns it and push sends it. */
export type DeliveredEvent = PollResult["events"][number];

/** Where a subscription starts: the log head for no cursor, else the cursor's
 *  position, moved up to the retention or `maxAgeMs` floor (`truncated`). */
export interface StartPoint {
  bind: Omit<CursorBody, "p" | "t">;
  pos: LogPosition;
  /** Read no entry older than this (ms); 0 for none. */
  fromMs: number;
  truncated: boolean;
  /** No cursor was given: nothing to replay. */
  fresh: boolean;
  /** The cursor's own position, when one was given. */
  given?: LogPosition;
  /** Seen the whole log up to this time: now when fresh, the floor when truncated. */
  t: number;
  floor: number;
}

/** The start point shared by events/poll and events/stream (3.5.0). */
export async function startPoint(
  type: EventType, args: Record<string, unknown>, viewer: Viewer,
  cursor: string | null | undefined, maxAgeMs: number | undefined, now: number
): Promise<StartPoint> {
  const bind = { n: type.name, u: viewer.userId, c: viewer.clientId, h: await argsHash(args) };
  let floor = now - eventsRetentionMs();
  if (cursor === null || cursor === undefined) {
    return { bind, pos: await eventLog().head(type.name), fromMs: 0, truncated: false, fresh: true, t: now, floor };
  }
  const opened = await openCursor(cursor, bind);
  // Replay starts at the later of the retention floor and the client's own maxAgeMs.
  if (maxAgeMs !== undefined) floor = Math.max(floor, now - maxAgeMs);
  // 3.11.4: or entries after the cursor were removed by the count limit.
  const trimmed = (await eventLog().trimmedUpTo?.(type.name)) ?? "0-0";
  const truncated = opened.t < floor || comparePos(opened.p, trimmed) < 0;
  return { bind, pos: opened.p, fromMs: truncated ? floor : 0, truncated, fresh: false, given: opened.p, t: truncated ? floor : opened.t, floor };
}

export interface ReadResult {
  events: DeliveredEvent[];
  /** The position after the last entry looked at, matched or not. */
  pos: LogPosition;
  /** Each event's own position, in step with `events`. */
  positions: LogPosition[];
  /** The log ran out: everything up to now has been seen. */
  exhausted: boolean;
}

/** Read entries after `pos` that this viewer may see and the arguments match,
 *  up to `max` events and SCAN_LIMIT entries. Shared by poll and push. */
export async function readFrom(
  type: EventType, args: Record<string, unknown>, viewer: Viewer, pos: LogPosition, fromMs: number, max: number
): Promise<ReadResult> {
  const log = eventLog();
  const events: DeliveredEvent[] = [];
  const positions: LogPosition[] = [];
  let scanned = 0;
  let exhausted = false;
  while (events.length < max && scanned < SCAN_LIMIT) {
    const batch = await log.read(type.name, pos, fromMs, Math.min(SCAN_BATCH, SCAN_LIMIT - scanned));
    if (batch.length === 0) {
      exhausted = true;
      break;
    }
    for (const entry of batch) {
      scanned++;
      pos = entry.pos;
      const e = entry.event;
      if (visible(type, viewer, e.owner, e.audience) && type.matches(args, e.data)) {
        events.push({ eventId: e.eventId, name: e.name, timestamp: e.timestamp, data: wrapUntrusted(z.object(type.payload), e.data) as Record<string, unknown> });
        positions.push(entry.pos);
        if (events.length >= max) break;
      }
    }
  }
  return { events, pos, positions, exhausted };
}

export async function pollEvents(raw: unknown, viewer: Viewer, now = Date.now()): Promise<PollResult> {
  const p = PollParams.safeParse(raw ?? {});
  if (!p.success) throw new EventsError(EVENTS_ERRORS.InvalidParams, "Invalid events/poll params.", { details: issues(p.error, "") });
  const params = p.data;
  const { type, args } = checkSubscription(params.name, params.arguments, viewer);
  const start = await startPoint(type, args, viewer, params.cursor, params.maxAgeMs, now);
  const { bind, fromMs, truncated } = start;
  const base = { resultType: "complete" as const, nextPollMs: nextPollMs() };

  // No cursor: start from now. No events, and a cursor at the log's end.
  if (start.fresh) {
    return { ...base, events: [], cursor: await mintCursor({ ...bind, p: start.pos, t: now }), truncated: false, hasMore: false };
  }

  const max = Math.min(params.maxEvents ?? DEFAULT_MAX_EVENTS, MAX_MAX_EVENTS);
  const read = await readFrom(type, args, viewer, start.pos, fromMs, max);
  const { events } = read;
  let pos = read.pos;
  // Stopped early (a full batch or the scan limit): there may be more. Check
  // cheaply, so a client isn't told to poll again for nothing.
  let hasMore = false;
  if (!read.exhausted) hasMore = (await eventLog().read(type.name, pos, fromMs, 1)).length > 0;
  // Seen everything up to now if the log ran out; otherwise up to the last entry read.
  const t = hasMore ? posMs(pos) : now;
  // A truncated poll that found nothing still moves the position past the gap.
  if (truncated && comparePos(pos, start.given!) === 0 && events.length === 0) pos = `${Math.max(posMs(start.given!), start.floor)}-0`;
  return { ...base, events, cursor: await mintCursor({ ...bind, p: pos, t }), truncated, hasMore };
}
