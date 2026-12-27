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
import { EVENT_TYPE_BY_NAME } from "../types";
import { argsHash, mintCursor, visible, type Viewer } from "../poll";
import { currentViewer, recheck, terminationError, type Revocation } from "../access";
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
/** 3.13.2 (Copilot review): one POST may take this long (postSigned's
 *  timeout), and saving the record afterwards a little more. A pass with a
 *  deadline starts no POST that couldn't finish, and be saved, before it. */
const POST_BUDGET_MS = 5_000 + 2_000;
const fitsBefore = (deadline: number | undefined) => deadline === undefined || Date.now() + POST_BUDGET_MS <= deadline;

interface PendingEvent extends PendingDelivery {
  event: { eventId: string; name: string; timestamp: string; data: Record<string, unknown> };
  done?: boolean;
  /** 3.13.2 (scan 2026-12-25): who the event is for, so it is checked again
   *  against the subscriber as they are when it is sent. */
  owner?: string;
  audience?: string;
}
type Record_ = Omit<WebhookRecord, "pending"> & { pending: PendingEvent[]; ackPos?: LogPosition };

export function viewerOf(rec: Pick<WebhookRecord, "subscriber">): Viewer {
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


/** End the subscription the pass read, at the revision it read (and found no
 *  longer authorised). PR 8 review: a record refreshed meanwhile was never
 *  checked here: it is left alone (false), never deleted at its new revision. */
async function terminate(rec: WebhookRecord, why: Revocation, now: number): Promise<boolean> {
  const b = await backend();
  // Deleted first, and only at the revision this pass read; the receiver is told
  // only once that held (PR 8 self-review), never about a subscription that goes on.
  if (!(await b.delIf(rec.id, rec.rev ?? 0))) return false;
  await postSigned({
    url: rec.url, secrets: secretsOf(rec, now), webhookId: newWebhookId("terminated"), subscriptionId: rec.id,
    body: JSON.stringify({ type: "terminated", error: terminationError(why) }),
  }).catch(() => undefined);
  return true;
}

/** 3.13.2 (scan 2026-12-25): save the pass's progress onto the stored record.
 *  Only if it is still the one the pass read; if it was refreshed meanwhile
 *  (new secret, subscriber, expiry), the pass's delivery progress is carried
 *  onto the new version; if it was removed, nothing is written. */
async function savePass(b: Awaited<ReturnType<typeof backend>>, rec: Record_): Promise<void> {
  let base = rec.rev ?? 0;
  let next: WebhookRecord = rec as WebhookRecord;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await b.putIf(next, base)) { rec.rev = base + 1; return; }
    const fresh = await b.get(rec.id);
    if (!fresh) {
      // Unsubscribed meanwhile: stays gone, and nothing of it stays due (PR 7 review).
      await b.setDue(rec.id, null);
      return;
    }
    // Scan 2026-12-27 (S2, W3; PR 9 #1): a new subscription under the same id
    // (unsubscribed and subscribed again meanwhile) keeps its own start and
    // queue: this pass's progress belongs to the one it read.
    if (fresh.createdAt !== rec.createdAt) return;
    next = {
      ...fresh,
      scanPos: rec.scanPos, scanT: rec.scanT, pending: rec.pending, status: rec.status,
      ...(rec.gapPending !== undefined && { gapPending: rec.gapPending }),
      ...((rec as Record_).ackPos !== undefined && { ackPos: (rec as Record_).ackPos }),
    } as WebhookRecord;
    base = fresh.rev ?? 0;
  }
}

export interface DrainResult {
  delivered: number;
  failed: number;
  abandoned: number;
  terminated?: boolean;
  expired?: boolean;
}

/** One pass over one subscription. Safe to call from any instance at any time. */
export async function drainSubscription(id: string, now = Date.now(), deadline?: number): Promise<DrainResult | null> {
  const b = await backend();
  const lease = await b.lease(`sub:${id}`, LEASE_MS);
  if (!lease) return null;
  try {
    // Scan 2026-12-27 (S2, W2): the due marker as this pass found it.
    const seenDue = await b.dueAt(id);
    const stored = await b.get(id);
    if (!stored) {
      await b.setDue(id, null); // an orphan entry in the due set: never due again
      return null;
    }
    const rec = stored as Record_;
    const result: DrainResult = { delivered: 0, failed: 0, abandoned: 0 };
    // An expired grant just ends: the client stopped refreshing.
    if (rec.refreshBefore <= now) {
      await b.delIf(id, rec.rev ?? 0);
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
        ...(e.owner !== undefined && { owner: e.owner }),
        ...(e.audience !== undefined && { audience: e.audience }),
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
    if (rec.gapPending && fitsBefore(deadline)) {
      const out = await postSigned({ url: rec.url, secrets, webhookId: newWebhookId("gap"), subscriptionId: rec.id, body: JSON.stringify({ type: "gap", cursor: await watermarkCursor(rec) }) });
      if (out.ok) rec.gapPending = false;
    }

    // 3. Attempt what is due, oldest first.
    let posts = 0;
    let current = viewer;
    for (const p of rec.pending) {
      if (p.done || p.nextAt > now) continue;
      if (posts >= MAX_POSTS_PER_DRAIN || !fitsBefore(deadline)) break;
      // 3.13.2 (scan 2026-12-25): right before each POST, the subscriber as
      // they are now (grant, revocation, role, denies), and the event as they
      // may see it now; one they no longer may see is dropped unsent. PR 7
      // review: the first one too (log reads and a gap POST came before it).
      const again = await recheck(rec.name, rec.arguments, viewerOf(rec), rec.subscriber.sid, Date.now());
      if ("why" in again) {
        // At the revision this pass authorised; if it was refreshed meanwhile,
        // keep the pass's progress on the new version and stop (PR 8 review).
        if (await terminate(rec, again.why, now)) return { ...result, terminated: true };
        await savePass(b, rec);
        return result;
      }
      current = again.viewer;
      if (!visible(type, current, p.owner, p.audience)) {
        p.done = true;
        result.abandoned++;
        // Scan 2026-12-27 (S2, W4; PR 9 #6): queued by 3.13.1, which kept no
        // owner; it may well have been theirs, so the client is told of a gap.
        if (p.owner === undefined && (type.ownerOnly || type.ownerScoped)) rec.gapPending = true;
        continue;
      }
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
    await b.settleDue(id, more ? now : next !== null ? next : rec.gapPending ? now + BACKOFF_MS[0] : null, seenDue);
    await savePass(b, rec);
    return result;
  } finally {
    await b.release(`sub:${id}`, lease);
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __webhookPassFailures: Map<string, number> | undefined;
}

/** Scan 2026-12-27 (S2, W1): a pass that throws (an unreadable record, a store
 *  error) moves its subscription later, doubling from a minute up to an hour,
 *  so a few broken records never hold the front of the shared due queue. */
async function runPass(b: Awaited<ReturnType<typeof backend>>, id: string, now: number, deadline: number | undefined): Promise<void> {
  const failures = (globalThis.__webhookPassFailures ??= new Map());
  try {
    await drainSubscription(id, now, deadline);
    failures.delete(id);
  } catch (err) {
    console.warn("[webhooks] drain failed:", (err as Error)?.message ?? err);
    if (failures.size > 10_000) failures.clear();
    const n = (failures.get(id) ?? 0) + 1;
    failures.set(id, n);
    await b.setDue(id, Math.max(now, Date.now()) + Math.min(60_000 * 2 ** (n - 1), 3_600_000)).catch(() => undefined);
  }
}

/** 3.13.2: how long the delivery right after a write may run in the background. */
const AFTER_WRITE_BUDGET_MS = 20_000;

/** After a write: the subscriptions to these event types, right away.
 *  3.13.2 (scan 2026-12-25): every one of them is first marked due (durably),
 *  before any POST, so one a slow receiver keeps this pass from reaching is
 *  picked up by the next sweep (drainDue); and the pass stops within a budget. */
export async function drainForTypes(names: string[], now = Date.now()): Promise<number> {
  const b = await backend();
  const ids: string[] = [];
  for (const name of new Set(names)) for (const id of await b.byType(name)) ids.push(id);
  for (const id of ids) await b.setDue(id, now);
  const deadline = Date.now() + AFTER_WRITE_BUDGET_MS;
  let n = 0;
  for (const id of ids) {
    if (!fitsBefore(deadline)) break;
    await runPass(b, id, now, deadline);
    n++;
  }
  return n;
}

/** Subscriptions whose next attempt is due, earliest first, at most `limit`. */
/** 3.13.2: `deadline` (an absolute time) stops the pass in time to save. */
export async function drainDue(limit = 5, now = Date.now(), deadline?: number): Promise<number> {
  if (!fitsBefore(deadline)) return 0;
  const b = await backend();
  const ids = await b.due(now, limit);
  let n = 0;
  for (const id of ids) {
    if (!fitsBefore(deadline)) break;
    await runPass(b, id, now, deadline);
    n++;
  }
  return n;
}

/** Positions compare as the log does. Exported for tests. */
export const comparePositions = comparePos;
