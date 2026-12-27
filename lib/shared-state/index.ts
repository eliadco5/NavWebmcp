import { AsyncLocalStorage } from "async_hooks";
import { getRedis } from "./redis";
import { isStateLockHeld, releaseStateLockDuring, withStateLock } from "./mutex";
import { installDegradedProbe, installWaitOutsideLock } from "@navwebmcp/server";
import { BookingNotSaved, installBookingGuard } from "@/lib/operations/booking-guard";
import { withSharedLock } from "@/lib/shared-lock";
export { sharedStateDegraded } from "@navwebmcp/server";
import { ALL_DESCRIPTORS, type StoreDescriptor } from "./registry";
import { merge3 } from "./merge";
import { auditLog, type AuditEntry } from "@/lib/auditlog";

// Bump whenever a descriptor's snapshot shape changes incompatibly with what
// might already be sitting in Redis (e.g. lib/store.ts's BookingStoreSnapshot
// gaining tables/bills) — this changes every key's prefix, so old data is
// simply never read instead of crashing restore() on a shape it doesn't
// recognise. Cheap: it's all disposable, TTL'd demo data.
const SCHEMA_VERSION = "3"; // 3: bug reports gained attachments/finalized

// Vercel injects VERCEL_ENV ("production" | "preview" | "development") with zero
// setup. Namespacing by it means a preview deployment and production never share
// a key, even if they're ever pointed at the same Redis instance.
const NAMESPACE = process.env.VERCEL_ENV ?? "dev";

/** Exported for stores that live beside shared-state rather than in it
 *  (lib/bugreport/attachments.ts), so they share the version/env namespace. */
export function keyFor(suffix: string): string {
  return `webmcp:${SCHEMA_VERSION}:${NAMESPACE}:${suffix}`;
}

// Seed data embeds dates relative to "now" (today()/daysAgo()/isoAt() in
// lib/seed/store.ts) so it keeps looking current — but only if it keeps getting
// re-seeded. Once persisted to Redis it stops moving, so a deployment read weeks
// later would show stale dates. A day-long TTL means an idle deployment
// self-heals back to fresh seed data instead of freezing "today" forever.
const TTL_SECONDS = 24 * 60 * 60;

interface HydrationBaseline {
  descriptors: StoreDescriptor[];
  /** descriptor key -> JSON of its snapshot as of the last hydrate/flush. Flush
   *  re-snapshots and skips writing anything that still matches — a read-only
   *  request performs zero Redis writes. Updated in place after each
   *  successful write so a second flush() call in the same request (see
   *  baselineContext below) doesn't re-write what the first one already sent. */
  snapshots: Map<string, string>;
  /** descriptor key -> the version that snapshot was at in Redis (0: none yet).
   *  A save is a compare-and-set against it; see casSave(). */
  versions: Map<string, number>;
  /** descriptor key -> what Redis holds at that version, when it isn't this
   *  instance's own snapshot (after a merge brought in another instance's
   *  changes). A later save applies this instance's new change on top of it. */
  stored: Map<string, string>;
}

/** The version key beside each section's value. */
const versionKey = (key: string) => keyFor(`${key}:v`);

/** The activity feed: a Redis list (newest first), not a section. Only GET
 *  /api/audit reads it, so no other request downloads it. */
const FEED_KEY = "feed";
const FEED_MAX = 100;

// Compare-and-set one section: write only if nobody saved since we read
// `expected`. Atomic (one script), so it needs no WATCH and no dedicated
// connection. Returns {1, false, newVersion} or {0, currentValue, currentVersion}.
const CAS_SCRIPT = `
local v = tonumber(redis.call('GET', KEYS[2]) or '0')
if v ~= tonumber(ARGV[1]) then
  return {0, redis.call('GET', KEYS[1]) or false, v}
end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
redis.call('SET', KEYS[2], tostring(v + 1), 'EX', ARGV[3])
return {1, false, v + 1}
`;

// mcp-handler's Streamable HTTP transport resolves the route's Response before
// the tool call that produced it has actually finished running — the body is a
// stream, and the tool executes as part of writing to it, not before headers
// are sent. That means `await mcpHandler(req)` in withSharedState's wrapper can
// resolve (and its `finally` fire) BEFORE registerMcpTools' tool callback (in
// lib/adapters/mcp.ts) has mutated anything, so the wrapper's own flush sees a
// snapshot from before the write and skips it.
//
// The fix mirrors mcpContext in lib/adapters/mcp.ts, which relies on the exact
// same guarantee (role/token ARE correctly visible inside a tool callback
// invoked later in the stream): AsyncLocalStorage context follows the request's
// causal async chain, not Promise resolution order. Storing the baseline here
// lets flushCurrentSharedState() be called from inside the tool callback itself,
// at the moment the mutation is actually known to be complete. withSharedState's
// own finally-flush still runs too, as a no-op-if-unchanged safety net for
// non-streaming callers (app/api/call, app/api/bench/reset) that don't need this.
const baselineContext = new AsyncLocalStorage<HydrationBaseline | null>();

// null baseline = hydrate() found Redis configured but couldn't read it (or no
// Redis at all, which REDIS_URL tells apart): see sharedStateDegraded().
const degradedContext = new AsyncLocalStorage<boolean>();
installDegradedProbe(() => degradedContext.getStore() === true);

/** Run `fn` as a degraded request or not; withSharedState does this, tests may too. */
export function runWithDegraded<T>(degraded: boolean, fn: () => T): T {
  return degradedContext.run(degraded, fn);
}

async function hydrate(): Promise<HydrationBaseline | null> {
  const redis = await getRedis();
  if (!redis) return null; // local dev / tests: fall through to today's in-memory behavior

  let results: (string | null)[];
  let versionsRaw: (string | null)[];
  try {
    const multi = redis.multi();
    for (const d of ALL_DESCRIPTORS) multi.get(keyFor(d.key));
    for (const d of ALL_DESCRIPTORS) multi.get(versionKey(d.key));
    const all = (await multi.exec()) as unknown as (string | null)[];
    results = all.slice(0, ALL_DESCRIPTORS.length);
    versionsRaw = all.slice(ALL_DESCRIPTORS.length);
  } catch (err) {
    // Fail OPEN: a Redis outage degrades to today's per-instance behavior rather
    // than a 500. Stale/local data beats a broken demo.
    console.warn("[shared-state] hydrate failed, using in-process state:", err);
    return null;
  }

  // Each descriptor's restore() is isolated: one incompatible/corrupt key
  // (e.g. leftover data shaped for a since-changed snapshot — SCHEMA_VERSION
  // should prevent this, but restore() isn't the place to find out it didn't)
  // must not take every OTHER store's persistence down with it for the rest of
  // this request. A descriptor that fails just keeps its freshly-seeded
  // in-memory state and gets flushed as-is, same as a missing key would.
  const snapshots = new Map<string, string>();
  const versions = new Map<string, number>();
  ALL_DESCRIPTORS.forEach((d, i) => {
    versions.set(d.key, Number(versionsRaw[i] ?? 0) || 0);
    const raw = results[i];
    try {
      if (raw !== null && raw !== undefined) d.restore(JSON.parse(raw));
    } catch (err) {
      console.warn(`[shared-state] restore failed for "${d.key}", using in-process state:`, err);
    }
    // 3.11.4: a section that can't be serialised affects only itself: it is
    // left out of this request's save instead of failing every request.
    try {
      snapshots.set(d.key, JSON.stringify(d.snapshot()));
    } catch (err) {
      console.error(`[shared-state] section "${d.key}" can't be serialised; it isn't saved:`, err);
    }
  });

  return { descriptors: ALL_DESCRIPTORS, snapshots, versions, stored: new Map() };
}

/** Save this request's changes. True when every changed section is in Redis
 *  (or there's no Redis to save to); false when any wasn't saved. */
async function flush(baseline: HydrationBaseline | null): Promise<boolean> {
  if (!baseline) return !process.env.REDIS_URL;
  // One retry: a write is already in memory here, and a flush that fails
  // loses it for every other instance.
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (await flushOnce(baseline, attempt === 2)) return true;
  }
  return false;
}

async function flushOnce(baseline: HydrationBaseline, last: boolean): Promise<boolean> {
  const redis = await getRedis();
  if (!redis) {
    if (last) console.warn("[shared-state] flush skipped: Redis unavailable; this instance's changes aren't shared");
    return false;
  }

  let saved = true;
  try {
    await flushFeed(redis);
    for (const d of baseline.descriptors) {
      // 3.11.4: one section that can't be serialised doesn't stop the others' save.
      let next: string;
      try {
        next = JSON.stringify(d.snapshot());
      } catch (err) {
        console.error(`[shared-state] section "${d.key}" can't be serialised; it isn't saved:`, err);
        continue;
      }
      if (next === baseline.snapshots.get(d.key)) continue; // untouched since last flush
      // PR 7 review: a section whose compare-and-set never won wasn't saved.
      if (!(await casSave(redis, baseline, d.key, next))) saved = false;
    }
    return saved;
  } catch (err) {
    console.warn(`[shared-state] flush failed${last ? "" : ", retrying"}:`, err);
    return false;
  }
}

type Redis = NonNullable<Awaited<ReturnType<typeof getRedis>>>;
const CAS_ATTEMPTS = 5;

/** Save one section with compare-and-set. When another instance saved since
 *  this one read it, merge record by record (lib/shared-state/merge.ts) and try
 *  again against the newer version, so neither side's changes are lost.
 *
 *  The baseline then holds this instance's own snapshot (so a second flush()
 *  in the same request sees no diff), the version written, and, after a merge,
 *  what Redis holds (`stored`), which a later save in the same request builds
 *  on. Memory isn't restored from the merge: the next request hydrates it, and
 *  this may run outside the state lock (the MCP tool's flush). */
async function casSave(redis: Redis, baseline: HydrationBaseline, key: string, local: string): Promise<boolean> {
  const parse = (x: string | undefined) => (x === undefined ? undefined : JSON.parse(x));
  const mineBefore = baseline.snapshots.get(key);
  const stored = baseline.stored.get(key);
  // `ours`: this instance's change applied on top of `base`, which is what Redis
  // holds at `version`. After a conflict, `ours` is the merge and `base` what
  // was in Redis then, so the next attempt re-applies the same change.
  let base = stored ?? mineBefore;
  let ours = stored === undefined ? local : JSON.stringify(merge3(parse(mineBefore), parse(local), parse(stored)));
  let version = baseline.versions.get(key) ?? 0;
  for (let attempt = 1; attempt <= CAS_ATTEMPTS; attempt++) {
    const [ok, current, currentVersion] = (await redis.eval(CAS_SCRIPT, {
      keys: [keyFor(key), versionKey(key)],
      arguments: [String(version), ours, String(TTL_SECONDS)],
    })) as unknown as [number, string | null, number];
    if (ok === 1) {
      baseline.snapshots.set(key, local);
      baseline.versions.set(key, Number(currentVersion));
      if (ours === local) baseline.stored.delete(key);
      else baseline.stored.set(key, ours);
      return true;
    }
    // Someone saved first: merge their version with ours, against what we read.
    ours = JSON.stringify(merge3(parse(base), parse(ours), current === null ? undefined : JSON.parse(current)));
    base = current ?? undefined;
    version = Number(currentVersion);
  }
  console.warn(`[shared-state] "${key}" kept changing under this save (${CAS_ATTEMPTS} attempts); this instance's change may be lost`);
  return false;
}

/** Push this instance's new activity-feed entries onto the shared list. */
async function flushFeed(redis: Redis): Promise<void> {
  const pending = auditLog.takePending();
  if (pending.length === 0) return;
  try {
    const key = keyFor(FEED_KEY);
    // takePending() is oldest first; LPUSH of each puts the newest at the head.
    await redis.multi()
      .lPush(key, pending.map((e) => JSON.stringify(e)))
      .lTrim(key, 0, FEED_MAX - 1)
      .expire(key, TTL_SECONDS)
      .exec();
  } catch (err) {
    auditLog.requeue(pending); // pushed by the next flush instead
    throw err;
  }
}

/** For routes that record a call outside withSharedState (app/api/audit/report). */
export async function flushFeedNow(): Promise<void> {
  const redis = await getRedis();
  if (!redis) return;
  try { await flushFeed(redis); } catch (err) { console.warn("[shared-state] feed push failed:", err); }
}

/** Wrap a route handler so every shared store is hydrated from Redis before it
 *  runs and flushed back after. A no-op when Redis isn't configured. For
 *  callers whose handler runs a tool asynchronously relative to when its own
 *  Promise resolves (the MCP route), also call flushCurrentSharedState()
 *  explicitly at the true point of completion — see lib/adapters/mcp.ts. */
export function withSharedState<A extends unknown[], R>(
  handler: (...args: A) => Promise<R>
): (...args: A) => Promise<R> {
  return (...args: A) =>
    withStateLock(async () => {
      const baseline = await hydrate();
      return runWithDegraded(baseline === null && Boolean(process.env.REDIS_URL), () => baselineContext.run(baseline, async () => {
        try {
          return await handler(...args);
        } finally {
          await flush(baseline);
        }
      }));
    });
}

/** Scan 2026-12-27 (S1): a wait refused because this request's changes
 *  couldn't be saved first. Retryable: nothing waited, and nothing was lost. */
export class StateNotSaved extends Error {
  readonly retryable = true;
  constructor() {
    super("This server couldn't save the request's changes before waiting, so it didn't wait. Try again in a moment.");
    this.name = "StateNotSaved";
  }
}

/**
 * 3.13.2 (scan 2026-12-25): run `wait` without holding this instance's state
 * lock: a wait on a person (an approval page, a secure page) must never stall
 * every other request here. What this request changed so far is saved first;
 * the lock is then given up, and once taken again the stores are reloaded, so
 * the rest of the request works on what others saved meanwhile. Outside a
 * held lock it just runs `wait`.
 *
 * Scan 2026-12-27 (S1): never a wait with the lock held. The tool calls of one
 * JSON-RPC batch run one at a time (trackRun), so no sibling writes during the
 * wait; and a save that fails refuses the wait (StateNotSaved) instead of
 * waiting with the lock: nothing reloads over this request's changes either way.
 */
export async function outsideStateLock<T>(wait: () => Promise<T>): Promise<T> {
  if (!isStateLockHeld()) return wait();
  const baseline = baselineContext.getStore();
  if (baseline && !(await flush(baseline))) {
    console.warn("[shared-state] couldn't save before a wait; refusing the wait");
    throw new StateNotSaved();
  }
  try {
    return await releaseStateLockDuring(wait);
  } finally {
    // Reloaded only under the lock taken again: without it (its run ended,
    // with no tool call to give it back) a reload would land on another
    // request's stores mid-write.
    if (baseline && isStateLockHeld()) {
      const fresh = await hydrate();
      if (fresh) Object.assign(baseline, fresh);
    }
  }
}

// Every bounded wait in @navwebmcp/server (a person's decision, another
// request's run) gives this instance's lock up meanwhile.
installWaitOutsideLock(outsideStateLock);

/** 3.13.2: reload one section from Redis into memory (in place), and make it
 *  this request's baseline for that section. Call after saving this request's
 *  own changes (flushCurrentSharedState), never in the middle of them. */
async function reloadSection(key: string): Promise<boolean> {
  const baseline = baselineContext.getStore();
  const redis = await getRedis().catch(() => null);
  const d = ALL_DESCRIPTORS.find((x) => x.key === key);
  if (!baseline || !redis || !d) return false;
  let raw: string | null, ver: string | null;
  try {
    [raw, ver] = (await redis.multi().get(keyFor(key)).get(versionKey(key)).exec()) as unknown as [string | null, string | null];
  } catch (err) {
    console.warn(`[shared-state] reload of "${key}" failed:`, (err as Error)?.message ?? err);
    return false;
  }
  if (raw !== null && raw !== undefined) d.restore(JSON.parse(raw));
  baseline.snapshots.set(key, JSON.stringify(d.snapshot()));
  baseline.versions.set(key, Number(ver ?? 0) || 0);
  baseline.stored.delete(key);
  return true;
}

// 3.13.2 (scan 2026-12-25): a customer's booking decided on the shared store
// (lib/operations/booking-guard.ts): a per-person lock every instance shares
// (lib/shared-lock.ts: released only by its owner, atomically), this request's
// changes saved, the bookings reloaded, the check and booking run, and saved
// again, before the lock goes. PR 7 review: each save must be confirmed. If
// the first isn't, nothing runs; if the last isn't, the booking is undone here
// and refused, never reported as made. Without Redis, just `fn`.
installBookingGuard(async (userId, fn) => {
  const baseline = baselineContext.getStore();
  // Outside any request's shared state (a script, a test): nothing to guard.
  if (baseline === undefined) return fn();
  const redis = await getRedis().catch(() => null);
  if (!redis || !baseline) {
    // PR 8 review: only a deployment without REDIS_URL books on this instance
    // alone. With it, Redis lost (or the state never loaded) means no
    // confirmed booking.
    if (process.env.REDIS_URL) throw new BookingNotSaved();
    return fn();
  }
  const d = ALL_DESCRIPTORS.find((x) => x.key === "booking")!;
  // Whether this request's bookings are all in Redis: a save sets the baseline
  // to what it saved. Only this section matters here (the reload replaces it
  // alone); another section failing to save is that section's own concern.
  const bookingSaved = () => baseline.snapshots.get("booking") === JSON.stringify(d.snapshot());
  return withSharedLock(`booking:${userId}`, async () => {
    await flushCurrentSharedState();
    if (!bookingSaved()) throw new BookingNotSaved();
    // PR 8 review: the count is checked only on bookings confirmed reloaded.
    if (!(await reloadSection("booking"))) throw new BookingNotSaved();
    const before = baseline.snapshots.get("booking");
    const out = await fn();
    await flushCurrentSharedState();
    if (!bookingSaved()) {
      if (before !== undefined) {
        d.restore(JSON.parse(before));
        baseline.snapshots.set("booking", before);
      }
      throw new BookingNotSaved();
    }
    return out;
    // Taken while this request holds the instance's state lock, so it never waits
    // for another instance's holder: a second booking for the same person is
    // refused at once (retryable) rather than stalling every request here.
  }, { ttlMs: 10_000, waitMs: 0, strict: true });
});

/** Flush the current request's shared state immediately, using the baseline
 *  hydrate() captured for it. Callable from anywhere within the same request's
 *  async chain (see baselineContext above) — a no-op outside of one. */
export async function flushCurrentSharedState(): Promise<boolean> {
  const baseline = baselineContext.getStore();
  if (baseline === undefined) return true; // not inside a withSharedState() call
  return flush(baseline);
}

/** Dedicated read path for GET /api/audit, which the UI polls every 4s per open
 *  tab (app/providers.tsx). Deliberately bypasses withSharedState entirely: it
 *  must not take the state lock on a hot polling path, and it must not call
 *  restore() (which would overwrite the live in-memory audit log a concurrent
 *  writer on this same instance might be mid-write on). Reads the persisted
 *  blob directly and falls back to in-memory when there's nothing there yet. */
export async function readAuditEntries(): Promise<AuditEntry[]> {
  const redis = await getRedis();
  if (!redis) return auditLog.getEntries();

  try {
    const raw = await redis.lRange(keyFor(FEED_KEY), 0, FEED_MAX - 1);
    return raw.length ? raw.map((x) => JSON.parse(x) as AuditEntry) : auditLog.getEntries();
  } catch (err) {
    console.warn("[shared-state] audit read failed, using in-process state:", err);
    return auditLog.getEntries();
  }
}
