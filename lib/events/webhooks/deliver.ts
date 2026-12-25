// Webhook delivery (NavWebMcp 3.4.0). Server-only.
//
// The event log is the queue: a subscription reads the log past its `scanPos`,
// keeps what matches as `pending`, and POSTs each one, signed. Per the Events
// spec, each event is retried on its own with backoff, at most 5 attempts within
// 15 minutes, then abandoned (the client can replay it from its cursor). The
// cursor sent with every delivery is a safe watermark: everything at or before
// it has been acknowledged or abandoned, so persisting it never skips an event.
//
// Every attempt re-authorises the subscriber, just before its POST: the grant
// must be unexpired and unchanged, the agent client and the session that
// authorised it not revoked, the role (as it is now, lib/events/access.ts) and
// token scope must still allow the event type, and the event must still be
// visible to the subscriber as they are now (a customer token refreshed over a
// support one doesn't get the queue the support grant built). Otherwise the
// subscription is terminated (a signed `terminated` envelope, best effort) and
// removed; an access service that can't answer only pauses delivery.
//
// A pass is bounded in time: it stops starting POSTs when what is left of its
// lease (and of the caller's deadline) would not fit one more POST and the
// write of the result, and it writes only if the record is still the version it
// read (store.ts commitDrain): a pass that lost its lease, or raced a refresh or
// an unsubscribe, changes nothing. An event it already POSTed is then sent
// again by the next pass, under the same webhook-id.
//
// Who runs it, on a host without a long-lived worker (Vercel):
// - right after a write emits an event (`after`, the first attempt within seconds);
// - on every MCP request, for a few subscriptions whose retry is due;
// - a Cron every minute (/api/cron/webhooks) for the rest, so a retry is tried within
//   its 15-minute window even when nothing else happens.
// A lease per subscription keeps two instances from delivering the same one at once.
// An append that finds the lease taken signals a rescan, and the pass that holds
// it marks the subscription due again when it finishes: no event is left unread.
import { z } from "zod";
import { eventLog, eventsRetentionMs, posMs, wrapUntrusted, comparePos, type LogPosition } from "@navwebmcp/server";
import { EVENT_TYPE_BY_NAME } from "../types";
import { argsHash, mintCursor, visible, type Viewer } from "../poll";
import { currentViewer, recheck, terminationError, type Revocation } from "../access";
import { backend, openSecret, type PendingDelivery, type WebhookRecord } from "./store";
import { newWebhookId, postSigned, MAX_BODY_BYTES, POST_TIMEOUT_MS } from "./sign";

/** Waits after the 1st, 2nd, 3rd and 4th failed attempt; the 5th is the last. */
const BACKOFF_MS = [30_000, 120_000, 300_000, 600_000];
const MAX_ATTEMPTS = 5;
const RETRY_WINDOW_MS = 15 * 60_000;
const LEASE_MS = 30_000;
/** Kept free at the end of a pass for writing its result. */
const COMMIT_MARGIN_MS = 3_000;
/** The least time worth starting a pass in: one POST and the write. */
export const MIN_PASS_MS = POST_TIMEOUT_MS + COMMIT_MARGIN_MS;
/** Bounds per drain, so one request's background work stays small. */
const SCAN_BATCH = 200;
const MAX_POSTS_PER_DRAIN = 25;
/** More waiting than this and the oldest are dropped, with a gap envelope. */
const MAX_PENDING = 500;

interface PendingEvent extends PendingDelivery {
  /** The user the event belongs to: who may see it is decided again before every POST. */
  owner?: string;
  /** The agent client an owner-only event is for (3.8.0): checked again before every POST. */
  audience?: string;
  event: { eventId: string; name: string; timestamp: string; data: Record<string, unknown> };
  done?: boolean;
}
type Record_ = Omit<WebhookRecord, "pending"> & { pending: PendingEvent[]; ackPos?: LogPosition };

/** The subscriber as they subscribed (the role their token carried); access.ts brings the role up to date. */
function subscriberViewer(rec: Pick<WebhookRecord, "subscriber">): Viewer {
  const s = rec.subscriber;
  // The role as it is now, where the user still exists; else as it was.
  return currentViewer({ userId: s.userId, role: s.role, clientId: s.clientId, ...(s.scope && { scope: s.scope }), ...(s.tokenExp !== undefined && { tokenExp: s.tokenExp }) });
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


/** Tell the endpoint (best effort) and remove the subscription, unless it was refreshed meanwhile. */
async function terminate(rec: WebhookRecord, why: Revocation, now: number): Promise<void> {
  await postSigned({
    url: rec.url, secrets: secretsOf(rec, now), webhookId: newWebhookId("terminated"), subscriptionId: rec.id,
    body: JSON.stringify({ type: "terminated", error: terminationError(why) }),
  }).catch(() => undefined);
  await (await backend()).delIf(rec.id, rec.version ?? 0, rec.gen);
}

export interface DrainResult {
  delivered: number;
  failed: number;
  abandoned: number;
  terminated?: boolean;
  expired?: boolean;
  /** Access couldn't be established: nothing was delivered, the subscription is kept and tried again. */
  paused?: boolean;
  /** The pass changed nothing: the record was refreshed or removed while it ran, or its lease ran out. */
  discarded?: boolean;
}

export interface DrainOptions {
  /** Wall-clock time (ms since epoch) by which the caller needs the pass finished. */
  deadline?: number;
}

/** One pass over one subscription. Safe to call from any instance at any time.
 *  `now` is the logical time (tests move it); `opts.deadline` is wall-clock. */
export async function drainSubscription(id: string, now = Date.now(), opts: DrainOptions = {}): Promise<DrainResult | null> {
  const b = await backend();
  // Say a scan is wanted before trying for the lease: a holder that is already past
  // reading the log finds the signal when it lets go, and marks the subscription due.
  await b.signalRescan(id);
  const lease = await b.lease(`sub:${id}`, LEASE_MS);
  if (!lease) return null;
  const leaseUntil = Date.now() + LEASE_MS;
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
    // 3.12.3 (security P8): the subscriber as they are now (../access.ts):
    // token unexpired, not a service, current grants and denies.
    const checked = await recheck(rec.name, rec.arguments, viewerOf(rec), rec.subscriber.sid, now);
    if ("why" in checked) {
      await terminate(rec, checked.why, now);
      return { ...result, terminated: true };
    }
    const type = EVENT_TYPE_BY_NAME.get(rec.name)!;
    const viewer = checked.viewer;

    // 1. Read the log past scanPos. A position older than the retention may have
    //    lost events: resume from the floor, and tell the client (a gap).
    const floor = now - eventsRetentionMs();
    if (rec.scanT < floor) {
      rec.gapPending = true;
      if (posMs(rec.scanPos) < floor) rec.scanPos = `${floor}-0`;
    }
    // 3.11.4: entries after scanPos removed by the count limit are a gap too.
    const trimmed = (await eventLog().trimmedUpTo?.(rec.name)) ?? "0-0";
    if (comparePos(rec.scanPos, trimmed) < 0) {
      rec.gapPending = true;
      rec.scanPos = trimmed;
    }
    // Where the watermark starts: nothing before here is owed to this subscription.
    if (rec.ackPos === undefined) rec.ackPos = rec.scanPos;
    const batch = await eventLog().read(rec.name, rec.scanPos, rec.scanT < floor ? floor : 0, SCAN_BATCH);
    for (const entry of batch) {
      rec.scanPos = entry.pos;
      const e = entry.event;
      if (!visible(type, viewer, e.owner, e.audience) || !type.matches(rec.arguments, e.data)) continue;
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
    // Someone appended while this pass held the lease and couldn't run: keep the signal.
    if ((await b.takeRescan(id)) && (await b.get(id))) await b.setDue(id, now);
  }
}

async function passLeased(b: Awaited<ReturnType<typeof backend>>, id: string, now: number, deadline: number, leaseUntil: number): Promise<DrainResult | null> {
  const started = Date.now();
  /** Logical time: `now`, moving with the wall clock as the pass goes on. */
  const clock = () => now + (Date.now() - started);
  /** Whether one more POST and the write of the result still fit. */
  const roomForPost = () => Date.now() + MIN_PASS_MS <= deadline;

  const stored = await b.get(id);
  if (!stored) {
    // Nothing behind this id any more (expired, unsubscribed): forget its due marker.
    await b.setDue(id, null);
    return null;
  }
  const rec = stored as Record_;
  let base = rec.version ?? 0;
  const result: DrainResult = { delivered: 0, failed: 0, abandoned: 0 };
  // An expired grant just ends: the client stopped refreshing.
  if (rec.refreshBefore <= now) {
    await b.delIf(id, base, rec.gen);
    return { ...result, expired: true };
  }
  const persisted = new Set(rec.pending.map((p) => p.webhookId));
  const first = await accessOf(rec);
  if (!first.ok) return deny(b, rec, first.why, now, result);
  let viewer = first.viewer;
  const type = EVENT_TYPE_BY_NAME.get(rec.name)!;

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
    if (!visible(type, viewer, e.owner, e.audience) || !type.matches(rec.arguments, e.data)) continue;
    rec.pending.push({
      pos: entry.pos, eventId: e.eventId, webhookId: newWebhookId(), attempts: 0, firstAt: now, nextAt: now,
      ...(e.owner !== undefined && { owner: e.owner }),
      ...(e.audience !== undefined && { audience: e.audience }),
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

  // Write down what was just read before the first POST: the events found, each with
  // its webhook-id. A pass that stops after a POST (a refresh wins the final write, the
  // process ends) then still retries it under the same id, which is what lets the
  // receiver deduplicate on `webhook-id`.
  if (rec.pending.some((p) => !persisted.has(p.webhookId))) {
    if (Date.now() > leaseUntil) return { ...result, discarded: true };
    rec.version = base + 1;
    // Due straight away: if the pass dies here, the next sweep delivers them.
    if (!(await b.commitDrain(rec as WebhookRecord, base, now))) return { ...result, discarded: true };
    base += 1;
  }

  const secrets = secretsOf(rec, now);
  // 2. A gap the client doesn't know about yet.
  if (rec.gapPending && roomForPost()) {
    const out = await postSigned({ url: rec.url, secrets, webhookId: newWebhookId("gap"), subscriptionId: rec.id, body: JSON.stringify({ type: "gap", cursor: await watermarkCursor(rec) }) });
    if (out.ok) rec.gapPending = false;
  }

  // 3. Attempt what is due, oldest first. Before each POST: still the same grant,
  //    still unexpired, still allowed, and the event still visible to the subscriber.
  let posts = 0;
  let paused = false;
  for (const p of rec.pending) {
    if (p.done || p.nextAt > now) continue;
    if (posts >= MAX_POSTS_PER_DRAIN || !roomForPost()) break; // the rest is still due: the next pass takes it
    // Past its retry window: never sent late, whether or not an earlier attempt failed.
    if (clock() - p.firstAt >= RETRY_WINDOW_MS) {
      p.done = true;
      result.abandoned++;
      continue;
    }
    const current = await b.get(id);
    if (!current || (current.version ?? 0) !== base) return { ...result, discarded: true }; // unsubscribed or refreshed meanwhile
    if (current.refreshBefore <= clock()) {
      await b.delIf(id, base, rec.gen);
      return { ...result, expired: true };
    }
    const access = await accessOf(rec);
    if (!access.ok) {
      if (access.why.transient) { paused = true; break; }
      await terminate(rec, access.why, now);
      return { ...result, terminated: true };
    }
    viewer = access.viewer;
    if (!visible(type, viewer, p.owner, p.audience)) { p.done = true; continue; } // not theirs (any more): never sent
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
    if (!out.retryable || p.attempts >= MAX_ATTEMPTS || clock() - p.firstAt >= RETRY_WINDOW_MS) {
      p.done = true;
      result.abandoned++;
    } else {
      p.nextAt = now + BACKOFF_MS[Math.min(p.attempts - 1, BACKOFF_MS.length - 1)];
    }
  }
  if (paused) result.paused = true;

  // 4. Advance the watermark past every finished event at the front.
  while (rec.pending.length && rec.pending[0].done) rec.ackPos = rec.pending.shift()!.pos;
  // Finished events behind an unfinished one stay as markers until it finishes.
  const next = rec.pending.filter((p) => !p.done).reduce<number | null>((m, p) => (m === null || p.nextAt < m ? p.nextAt : m), null);
  if (!rec.pending.length) rec.ackPos = rec.scanPos;
  // More of the log still to read: come back soon.
  const more = batch.length === SCAN_BATCH;
  const dueAt = more ? now : paused ? now + BACKOFF_MS[0] : next !== null ? next : rec.gapPending ? now + BACKOFF_MS[0] : null;

  // 5. Write it, if this pass still holds the lease and the record is still what it read.
  if (Date.now() > leaseUntil) return { ...result, discarded: true };
  rec.version = base + 1;
  if (!(await b.commitDrain(rec as WebhookRecord, base, dueAt))) return { ...result, discarded: true };
  return result;
}

/** Access is gone, or can't be established now. */
async function deny(b: Awaited<ReturnType<typeof backend>>, rec: WebhookRecord, why: Revocation, now: number, result: DrainResult): Promise<DrainResult> {
  if (why.transient) {
    // Deliver nothing, keep everything, look again shortly.
    await b.setDue(rec.id, now + BACKOFF_MS[0]);
    return { ...result, paused: true };
  }
  await terminate(rec, why, now);
  return { ...result, terminated: true };
}

/** What a request's background work may spend: Vercel stops the function at 60 s. */
const BACKGROUND_BUDGET_MS = 45_000;

/** After a write: the subscriptions to these event types, right away.
 *  Every one is marked due before any POST goes out, so a slow receiver can't
 *  leave the ones behind it unseen: whatever this pass doesn't reach within its
 *  budget (`opts.deadline`) is picked up by drainDue() on a later request or
 *  by the cron sweep. */
export async function drainForTypes(names: string[], now = Date.now(), opts: DrainOptions = {}): Promise<number> {
  const b = await backend();
  const deadline = opts.deadline ?? Date.now() + BACKGROUND_BUDGET_MS;
  const ids = new Set<string>();
  for (const name of new Set(names)) for (const id of await b.byType(name)) ids.add(id);
  await Promise.all([...ids].map((id) => b.setDue(id, now)));
  let n = 0;
  for (const id of ids) {
    if (Date.now() + MIN_PASS_MS > deadline) break;
    n++;
    await drainSubscription(id, now, { deadline }).catch((err) => console.warn("[webhooks] drain failed:", (err as Error)?.message ?? err));
  }
  return n;
}

/** Subscriptions whose next attempt is due, earliest first, at most `limit`, and
 *  only while a pass still fits before `opts.deadline` (each pass gets what is
 *  left of it). `opts.seen` holds the ids a sweep already tried, so one that is
 *  still due (its lease is taken elsewhere) isn't tried again and again. */
export async function drainDue(limit = 5, now = Date.now(), opts: DrainOptions & { seen?: Set<string> } = {}): Promise<number> {
  const b = await backend();
  const seen = opts.seen ?? new Set<string>();
  const ids = (await b.due(now, limit + seen.size)).filter((id) => !seen.has(id)).slice(0, limit);
  let n = 0;
  for (const id of ids) {
    if (opts.deadline !== undefined && Date.now() + MIN_PASS_MS > opts.deadline) break;
    seen.add(id);
    n++;
    await drainSubscription(id, now, opts).catch((err) => console.warn("[webhooks] drain failed:", (err as Error)?.message ?? err));
  }
  return n;
}

/** Positions compare as the log does. Exported for tests. */
export const comparePositions = comparePos;
