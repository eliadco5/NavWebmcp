// Webhook delivery (NavWebMcp 3.4.0). Server-only.
//
// The event log is the queue: a subscription reads the log past its `scanPos`,
// keeps what matches as `pending`, and POSTs each one, signed. Per the Events
// spec, each event is retried on its own with backoff, at most 5 attempts within
// 15 minutes, then abandoned (the client can replay it from its cursor). The
// cursor sent with every delivery is a safe watermark: everything at or before
// it has been acknowledged or abandoned, so persisting it never skips an event.
//
// Every attempt re-authorises the subscriber: the grant must be unexpired, the
// agent client and the session that authorised it not revoked, and the role and
// token scope must still allow the event type. Otherwise the subscription is
// terminated (a signed `terminated` envelope, best effort) and removed.
//
// Who runs it, on a host without a long-lived worker (Vercel):
// - right after a write emits an event (`after`, the first attempt within seconds);
// - on every MCP request, for a few subscriptions whose retry is due;
// - a daily Cron (/api/cron/webhooks) for the rest.
// A lease per subscription keeps two instances from delivering the same one at once.
import { z } from "zod";
import { eventLog, eventsRetentionMs, posMs, wrapUntrusted, comparePos, type LogPosition } from "@navwebmcp/server";
import { getUserById } from "@/lib/auth";
import { getEnd } from "@/lib/management/sessions";
import { EVENT_TYPE_BY_NAME } from "../types";
import { argsHash, checkSubscription, EventsError, EVENTS_ERRORS, mintCursor, visible, type Viewer } from "../poll";
import { backend, openSecret, type PendingDelivery, type WebhookRecord } from "./store";
import { newWebhookId, postSigned, MAX_BODY_BYTES } from "./sign";

/** Waits after the 1st, 2nd, 3rd and 4th failed attempt; the 5th is the last. */
const BACKOFF_MS = [30_000, 120_000, 300_000, 600_000];
const MAX_ATTEMPTS = 5;
const RETRY_WINDOW_MS = 15 * 60_000;
const LEASE_MS = 30_000;
/** Bounds per drain, so one request's background work stays small. */
const SCAN_BATCH = 200;
const MAX_POSTS_PER_DRAIN = 25;
/** More waiting than this and the oldest are dropped, with a gap envelope. */
const MAX_PENDING = 500;

interface PendingEvent extends PendingDelivery {
  event: { eventId: string; name: string; timestamp: string; data: Record<string, unknown> };
  done?: boolean;
}
type Record_ = Omit<WebhookRecord, "pending"> & { pending: PendingEvent[]; ackPos?: LogPosition };

export function viewerOf(rec: Pick<WebhookRecord, "subscriber">): Viewer {
  const s = rec.subscriber;
  // The role as it is now, where the user still exists; else as it was.
  const role = getUserById(s.userId)?.role ?? s.role;
  return { userId: s.userId, role, clientId: s.clientId, ...(s.scope && { scope: s.scope }) };
}

/** The webhook cursors are bound to the user, the type and the arguments (not
 *  the agent client: another of the user's agents may refresh the subscription). */
export const WEBHOOK_CURSOR_CLIENT = "webhook";

export async function watermarkCursor(rec: Pick<WebhookRecord, "name" | "arguments" | "subscriber" | "scanPos" | "scanT"> & { ackPos?: LogPosition; pending: PendingDelivery[] }): Promise<string> {
  const open = (rec.pending as PendingEvent[]).some((p) => !p.done);
  const p = open ? (rec.ackPos ?? "0-0") : rec.scanPos;
  const t = open ? posMs(p) : rec.scanT;
  return mintCursor({ n: rec.name, u: rec.subscriber.userId, c: WEBHOOK_CURSOR_CLIENT, h: await argsHash(rec.arguments), p, t });
}

function secretsOf(rec: WebhookRecord, now: number): string[] {
  const out = [openSecret(rec.secret)];
  if (rec.previous && (rec.previousUntil ?? 0) > now) out.push(openSecret(rec.previous));
  return out;
}

/** Why the subscriber may no longer receive this event type, or null. */
async function revocation(rec: WebhookRecord): Promise<{ code: number; message: string; reason: string } | null> {
  const s = rec.subscriber;
  const [clientEnd, sessionEnd] = await Promise.all([getEnd(s.clientId), s.sid ? getEnd(s.sid) : Promise.resolve(null)]);
  if (clientEnd || sessionEnd?.reason === "revoked") return { code: EVENTS_ERRORS.Forbidden, message: "Forbidden", reason: "Access revoked" };
  try {
    checkSubscription(rec.name, rec.arguments, viewerOf(rec));
  } catch (err) {
    if (err instanceof EventsError) {
      return err.code === EVENTS_ERRORS.NotFound
        ? { code: EVENTS_ERRORS.NotFound, message: "Event type removed", reason: "event" }
        : { code: EVENTS_ERRORS.Forbidden, message: "Forbidden", reason: "Access revoked" };
    }
    throw err;
  }
  return null;
}

async function terminate(rec: WebhookRecord, why: { code: number; message: string; reason: string }, now: number): Promise<void> {
  const data = why.code === EVENTS_ERRORS.NotFound ? { kind: "event" } : { reason: why.reason };
  await postSigned({
    url: rec.url, secrets: secretsOf(rec, now), webhookId: newWebhookId("terminated"), subscriptionId: rec.id,
    body: JSON.stringify({ type: "terminated", error: { code: why.code, message: why.message, data } }),
  }).catch(() => undefined);
  await (await backend()).del(rec.id);
}

export interface DrainResult {
  delivered: number;
  failed: number;
  abandoned: number;
  terminated?: boolean;
  expired?: boolean;
}

/** One pass over one subscription. Safe to call from any instance at any time. */
export async function drainSubscription(id: string, now = Date.now()): Promise<DrainResult | null> {
  const b = await backend();
  const lease = await b.lease(`sub:${id}`, LEASE_MS);
  if (!lease) return null;
  try {
    const stored = await b.get(id);
    if (!stored) return null;
    const rec = stored as Record_;
    const result: DrainResult = { delivered: 0, failed: 0, abandoned: 0 };
    // An expired grant just ends: the client stopped refreshing.
    if (rec.refreshBefore <= now) {
      await b.del(id);
      return { ...result, expired: true };
    }
    const revoked = await revocation(rec);
    if (revoked) {
      await terminate(rec, revoked, now);
      return { ...result, terminated: true };
    }
    const type = EVENT_TYPE_BY_NAME.get(rec.name)!;
    const viewer = viewerOf(rec);

    // 1. Read the log past scanPos. A position older than the retention may have
    //    lost events: resume from the floor, and tell the client (a gap).
    const floor = now - eventsRetentionMs();
    if (rec.scanT < floor) {
      rec.gapPending = true;
      if (posMs(rec.scanPos) < floor) rec.scanPos = `${floor}-0`;
    }
    // Where the watermark starts: nothing before here is owed to this subscription.
    if (rec.ackPos === undefined) rec.ackPos = rec.scanPos;
    const batch = await eventLog().read(rec.name, rec.scanPos, rec.scanT < floor ? floor : 0, SCAN_BATCH);
    for (const entry of batch) {
      rec.scanPos = entry.pos;
      const e = entry.event;
      if (!visible(type, viewer, e.owner) || !type.matches(rec.arguments, e.data)) continue;
      rec.pending.push({
        pos: entry.pos, eventId: e.eventId, webhookId: newWebhookId(), attempts: 0, firstAt: now, nextAt: now,
        event: { eventId: e.eventId, name: e.name, timestamp: e.timestamp, data: wrapUntrusted(z.object(type.payload), e.data) as Record<string, unknown> },
      });
    }
    rec.scanT = batch.length < SCAN_BATCH ? now : posMs(rec.scanPos);
    if (rec.pending.length > MAX_PENDING) {
      const dropped = rec.pending.splice(0, rec.pending.length - MAX_PENDING);
      rec.ackPos = dropped[dropped.length - 1].pos;
      result.abandoned += dropped.length;
      rec.gapPending = true;
    }

    const secrets = secretsOf(rec, now);
    // 2. A gap the client doesn't know about yet.
    if (rec.gapPending) {
      const out = await postSigned({ url: rec.url, secrets, webhookId: newWebhookId("gap"), subscriptionId: rec.id, body: JSON.stringify({ type: "gap", cursor: await watermarkCursor(rec) }) });
      if (out.ok) rec.gapPending = false;
    }

    // 3. Attempt what is due, oldest first.
    let posts = 0;
    for (const p of rec.pending) {
      if (p.done || p.nextAt > now) continue;
      if (posts >= MAX_POSTS_PER_DRAIN) break;
      posts++;
      const body = JSON.stringify({ ...p.event, cursor: await watermarkCursor(rec) });
      const out = body.length > MAX_BODY_BYTES
        ? ({ ok: false, reason: "http_4xx", retryable: false } as const)
        : await postSigned({ url: rec.url, secrets, webhookId: p.webhookId, subscriptionId: rec.id, body });
      p.attempts++;
      if (out.ok) {
        p.done = true;
        result.delivered++;
        rec.status = { active: true, lastDeliveryAt: new Date(now).toISOString(), lastError: null };
        continue;
      }
      result.failed++;
      rec.status = { ...rec.status, lastError: out.reason, failedSince: rec.status.failedSince ?? new Date(now).toISOString() };
      if (!out.retryable || p.attempts >= MAX_ATTEMPTS || now - p.firstAt >= RETRY_WINDOW_MS) {
        p.done = true;
        result.abandoned++;
      } else {
        p.nextAt = now + BACKOFF_MS[Math.min(p.attempts - 1, BACKOFF_MS.length - 1)];
      }
    }

    // 4. Advance the watermark past every finished event at the front.
    while (rec.pending.length && rec.pending[0].done) rec.ackPos = rec.pending.shift()!.pos;
    // Finished events behind an unfinished one stay as markers until it finishes.
    const next = rec.pending.filter((p) => !p.done).reduce<number | null>((m, p) => (m === null || p.nextAt < m ? p.nextAt : m), null);
    if (!rec.pending.length) rec.ackPos = rec.scanPos;
    // More of the log still to read: come back soon.
    const more = batch.length === SCAN_BATCH;
    await b.setDue(id, more ? now : next !== null ? next : rec.gapPending ? now + BACKOFF_MS[0] : null);
    await b.put(rec as WebhookRecord);
    return result;
  } finally {
    await b.release(`sub:${id}`, lease);
  }
}

/** After a write: the subscriptions to these event types, right away. */
export async function drainForTypes(names: string[], now = Date.now()): Promise<number> {
  const b = await backend();
  let n = 0;
  for (const name of new Set(names)) {
    for (const id of await b.byType(name)) {
      await drainSubscription(id, now).catch((err) => console.warn("[webhooks] drain failed:", (err as Error)?.message ?? err));
      n++;
    }
  }
  return n;
}

/** Subscriptions whose next attempt is due, earliest first, at most `limit`. */
export async function drainDue(limit = 5, now = Date.now()): Promise<number> {
  const b = await backend();
  const ids = await b.due(now, limit);
  for (const id of ids) {
    await drainSubscription(id, now).catch((err) => console.warn("[webhooks] drain failed:", (err as Error)?.message ?? err));
  }
  return ids.length;
}

/** Positions compare as the log does. Exported for tests. */
export const comparePositions = comparePos;
