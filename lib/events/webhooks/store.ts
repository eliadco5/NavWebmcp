// Webhook subscriptions (NavWebMcp 3.4.0, MCP Events webhook delivery). Server-only.
//
// One record per subscription, keyed by its derived id. The record is also the
// delivery state: `scanPos` is how far the event log has been read for it, and
// `pending` holds the events read but not yet acknowledged, so the log itself is
// the queue (lib/events/index.ts keeps it 3 days in Redis).
//
// The methods follow mcp-handler's ExperimentalMcpSubscriptionStore contract
// (prepare / upsert / remove with a fencing token), so the same store backs our
// own events/subscribe handlers and, behind EVENTS_WEBHOOK_CONTROL=experimental,
// mcp-handler's experimental_registerMcpEvents.
//
// With REDIS_URL every instance shares the records; without it, a per-process
// map (single instance, tests). Secrets are encrypted at rest (AES-256-GCM).
import crypto from "node:crypto";
import { getRedis } from "@/lib/shared-state/redis";
import { requireSecret } from "@/lib/secrets";
import { canonicalArgs, type LogPosition, type TokenScope } from "@navwebmcp/server";
import type { Role } from "@/lib/auth";

/** What identifies a subscription (the spec's subscription key) plus its derived id. */
export interface SubscriptionKey {
  id: string;
  principal: string;
  name: string;
  arguments: Record<string, unknown>;
  url: string;
}

/** Who subscribed, for re-authorising every delivery without a token. */
export interface SubscriberInfo {
  userId: string;
  role: Role;
  clientId: string;
  sid?: string;
  scope?: TokenScope;
  /** 3.12.3: when the token that created or last refreshed it expires (ms). */
  tokenExp?: number;
}

export interface PendingDelivery {
  pos: LogPosition;
  eventId: string;
  /** Standard Webhooks message id: one per (event, subscription), kept across retries. */
  webhookId: string;
  attempts: number;
  firstAt: number;
  nextAt: number;
}

export type WebhookFailure = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";

export interface DeliveryStatus {
  active: boolean;
  lastDeliveryAt?: string;
  lastError: WebhookFailure | null;
  failedSince?: string;
}

export interface WebhookRecord extends SubscriptionKey {
  /** Bumped by every write; a write is made only against the version it read. */
  version?: number;
  /** Who this record is: set when it is created, kept by refreshes. The version
   *  restarts at 1 when a removed subscription is recreated, so a write is made
   *  only against the version AND the generation it read: a delivery pass that
   *  started on the old record can't touch the new one. */
  gen?: string;
  subscriber: SubscriberInfo;
  /** Encrypted whsec_ secret; `previous` signs too until `previousUntil` (rotation). */
  secret: string;
  previous?: string;
  previousUntil?: number;
  /** Grant expiry, ms since epoch. */
  refreshBefore: number;
  createdAt: number;
  /** The event log has been read for this subscription up to here. */
  scanPos: LogPosition;
  /** ...and seen whole up to this time (for truncation, as poll cursors). */
  scanT: number;
  pending: PendingDelivery[];
  status: DeliveryStatus;
  /** A gap the client hasn't been told about yet (a `gap` envelope is due). */
  gapPending?: boolean;
}

/** The subscription's derived id: a truncated SHA-256 over the canonical key. */
export function subscriptionId(principal: string, url: string, name: string, args: Record<string, unknown>): string {
  const canonical = canonicalArgs({ principal, url, name, arguments: args });
  return `sub_${crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16)}`;
}

// ── Secrets at rest ──────────────────────────────────────────────────────────

function atRestKey(): Buffer {
  // 3.11.1: in production without a key this throws, so nothing is sealed or opened.
  const material = requireSecret("webhook");
  return crypto.createHash("sha256").update(`navwebmcp:webhook-secrets:${material}`).digest();
}

export function sealSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", atRestKey(), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `s1.${iv.toString("base64url")}.${enc.toString("base64url")}.${c.getAuthTag().toString("base64url")}`;
}

export function openSecret(sealed: string): string {
  const [v, iv, enc, tag] = sealed.split(".");
  if (v !== "s1" || !iv || !enc || !tag) throw new Error("not a sealed secret");
  const d = crypto.createDecipheriv("aes-256-gcm", atRestKey(), Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(enc, "base64url")), d.final()]).toString("utf8");
}

// ── Backends ─────────────────────────────────────────────────────────────────
//
// Every write that must not be lost or revive something goes through one atomic
// step (a Lua script on Redis; a single synchronous function in memory):
//  - commitGrant: the verified subscribe. Checks the reservation, writes the
//    record only if it is still the version that was read, and clears that
//    reservation: nothing else can slip in between.
//  - commitDrain: a delivery pass's progress. Written only if the record is
//    still the version the pass started from, so a pass can't undo a refresh,
//    bring back an unsubscribed record, or overwrite another pass's work.
//  - delIf: the same condition, for an expiry or a termination decided by a pass;
//    it takes the subscription's type-index entry with it, in the same step.
//  - reserveQuota: the per-principal limit, counting live grants and subscribe
//    attempts still in flight.

type Commit = "ok" | "stale" | "conflict";

interface Backend {
  get(id: string): Promise<WebhookRecord | null>;
  /** Remove a subscription whatever its version (unsubscribe), with its reservation. */
  del(id: string): Promise<void>;
  /** Remove it only if it is still `version` of generation `gen` (a delivery pass's decision). */
  delIf(id: string, version: number, gen: string | undefined): Promise<boolean>;
  /** Ids subscribed to an event type. */
  byType(name: string): Promise<string[]>;
  /** Ids with something due at or before `now`, earliest first. */
  due(now: number, limit: number): Promise<string[]>;
  setDue(id: string, at: number | null): Promise<void>;
  /** A short exclusive lease; a token when taken. */
  lease(key: string, ms: number): Promise<string | null>;
  release(key: string, token: string): Promise<void>;
  /** A write wanted the subscription scanned again while a pass held its lease. */
  signalRescan(id: string): Promise<void>;
  /** Whether it was signalled since the last take; clears the signal. */
  takeRescan(id: string): Promise<boolean>;
  /** The current reservation (fencing token) for a subscription, if any. */
  reservation(id: string): Promise<string | null>;
  /** Reserve a subscribe attempt, superseding older ones for the key, unless the
   *  principal is at its limit (live grants and attempts in flight; a key that is
   *  already a live grant is a refresh and never counts again). */
  reserveQuota(id: string, principal: string, token: string, ms: number, max: number, now: number): Promise<boolean>;
  /** Drop an attempt's reservation, only if it is still `token`'s. */
  releaseReservation(id: string, principal: string, token: string): Promise<void>;
  /** Atomically: the reservation is still `token`, and the stored record is
   *  still `expectedVersion` (null: none), then write `rec`, clear the reservation. */
  commitGrant(rec: WebhookRecord, expectedVersion: number | null, token: string, dueAt: number): Promise<Commit>;
  /** Write a delivery pass's result if the record is still `expectedVersion` (and `rec.gen`); sets the due marker with it. */
  commitDrain(rec: WebhookRecord, expectedVersion: number, dueAt: number | null): Promise<boolean>;
  /** Endpoint verification cache, per (principal, url). */
  verified(principal: string, url: string): Promise<boolean>;
  markVerified(principal: string, url: string, ms: number): Promise<void>;
}

const env = () => process.env.VERCEL_ENV ?? "dev";
const k = (...parts: string[]) => `webmcp:wh:${env()}:${parts.join(":")}`;
const urlKey = (principal: string, url: string) => crypto.createHash("sha256").update(`${principal}\n${url}`).digest("hex").slice(0, 32);
const versionOf = (r: { version?: number } | null | undefined): number => r?.version ?? 0;
const genOf = (r: { gen?: string } | null | undefined): string => r?.gen ?? "";

interface MemoryState {
  recs: Map<string, WebhookRecord>;
  due: Map<string, number>;
  leases: Map<string, { token: string; until: number }>;
  reservations: Map<string, { token: string; principal: string; until: number }>;
  rescans: Set<string>;
  verified: Map<string, number>;
}
declare global {
  // eslint-disable-next-line no-var
  var __webhookMemory: MemoryState | undefined;
}
const mem = (): MemoryState =>
  (globalThis.__webhookMemory ??= { recs: new Map(), due: new Map(), leases: new Map(), reservations: new Map(), rescans: new Set(), verified: new Map() });

/** For tests: forget every subscription held in memory. */
export function resetMemoryWebhooks(): void {
  globalThis.__webhookMemory = undefined;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

// Each method below that touches state more than once does so without an await in
// between: in one process that is atomic.
const memoryBackend: Backend = {
  async get(id) { const r = mem().recs.get(id); return r ? clone(r) : null; },
  async del(id) { mem().recs.delete(id); mem().due.delete(id); mem().reservations.delete(id); },
  async delIf(id, version, gen) {
    const r = mem().recs.get(id);
    if (!r || versionOf(r) !== version || genOf(r) !== (gen ?? "")) return false;
    mem().recs.delete(id);
    mem().due.delete(id);
    return true;
  },
  async byType(name) { return [...mem().recs.values()].filter((r) => r.name === name).map((r) => r.id); },
  async due(now, limit) { return [...mem().due.entries()].filter(([, at]) => at <= now).sort((a, b) => a[1] - b[1]).slice(0, limit).map(([id]) => id); },
  async setDue(id, at) { if (at === null) mem().due.delete(id); else mem().due.set(id, at); },
  async lease(key, ms) {
    const now = Date.now();
    const cur = mem().leases.get(key);
    if (cur && cur.until > now) return null;
    const token = crypto.randomUUID();
    mem().leases.set(key, { token, until: now + ms });
    return token;
  },
  async release(key, token) { if (mem().leases.get(key)?.token === token) mem().leases.delete(key); },
  async signalRescan(id) { mem().rescans.add(id); },
  async takeRescan(id) { return mem().rescans.delete(id); },
  async reservation(id) { const r = mem().reservations.get(id); return r && r.until > Date.now() ? r.token : null; },
  async reserveQuota(id, principal, token, ms, max, now) {
    const m = mem();
    const own = m.recs.get(id);
    if (!(own && own.refreshBefore > now)) {
      const ids = new Set<string>();
      for (const r of m.recs.values()) if (r.principal === principal && r.id !== id && r.refreshBefore > now) ids.add(r.id);
      for (const [rid, r] of m.reservations) if (r.principal === principal && rid !== id && r.until > Date.now()) ids.add(rid);
      if (ids.size >= max) return false;
    }
    m.reservations.set(id, { token, principal, until: Date.now() + ms });
    return true;
  },
  async releaseReservation(id, _principal, token) { if (mem().reservations.get(id)?.token === token) mem().reservations.delete(id); },
  async commitGrant(rec, expectedVersion, token, dueAt) {
    const m = mem();
    const res = m.reservations.get(rec.id);
    if (!res || res.token !== token || res.until <= Date.now()) return "stale";
    const cur = m.recs.get(rec.id);
    if (expectedVersion === null ? cur !== undefined : !cur || versionOf(cur) !== expectedVersion) return "conflict";
    m.recs.set(rec.id, clone(rec));
    m.reservations.delete(rec.id);
    m.due.set(rec.id, dueAt);
    return "ok";
  },
  async commitDrain(rec, expectedVersion, dueAt) {
    const m = mem();
    const cur = m.recs.get(rec.id);
    if (!cur || versionOf(cur) !== expectedVersion || genOf(cur) !== genOf(rec)) return false;
    m.recs.set(rec.id, clone(rec));
    if (dueAt === null) m.due.delete(rec.id); else m.due.set(rec.id, dueAt);
    return true;
  },
  async verified(p, url) { const at = mem().verified.get(urlKey(p, url)); return at !== undefined && at > Date.now(); },
  async markVerified(p, url, ms) { mem().verified.set(urlKey(p, url), Date.now() + ms); },
};

type Redis = NonNullable<Awaited<ReturnType<typeof getRedis>>>;

// KEYS: sub, op (reservation), opp (its principal), grants:<principal>, inflight:<principal>
// ARGV: id, principal, token, ms, max, now
const RESERVE_QUOTA = `
redis.call('zremrangebyscore', KEYS[4], '-inf', ARGV[6])
redis.call('zremrangebyscore', KEYS[5], '-inf', ARGV[6])
local live = redis.call('zscore', KEYS[4], ARGV[1])
if not live then
  -- A new key: it takes a slot, unless the principal is full. (A live key being refreshed
  -- already holds its slot, so it isn't counted twice while its attempt is in flight.)
  local n = redis.call('zcard', KEYS[4]) + redis.call('zcard', KEYS[5])
  if redis.call('zscore', KEYS[5], ARGV[1]) then n = n - 1 end
  if n >= tonumber(ARGV[5]) then return 0 end
  redis.call('zadd', KEYS[5], tonumber(ARGV[6]) + tonumber(ARGV[4]), ARGV[1])
end
redis.call('set', KEYS[2], ARGV[3], 'PX', ARGV[4])
redis.call('set', KEYS[3], ARGV[2], 'PX', ARGV[4])
return 1`;

// KEYS: sub, op, opp, type set, due, grants:<principal>, inflight:<principal>
// ARGV: token, expectedVersion ('' = none), json, ttl, id, dueAt, refreshBefore
const COMMIT_GRANT = `
if redis.call('get', KEYS[2]) ~= ARGV[1] then return 'stale' end
local cur = redis.call('get', KEYS[1])
if ARGV[2] == '' then
  if cur then return 'conflict' end
else
  if not cur then return 'conflict' end
  if tostring(cjson.decode(cur).version or 0) ~= ARGV[2] then return 'conflict' end
end
redis.call('set', KEYS[1], ARGV[3], 'EX', ARGV[4])
redis.call('sadd', KEYS[4], ARGV[5])
redis.call('zadd', KEYS[5], ARGV[6], ARGV[5])
redis.call('zadd', KEYS[6], ARGV[7], ARGV[5])
redis.call('zrem', KEYS[7], ARGV[5])
redis.call('del', KEYS[2], KEYS[3])
return 'ok'`;

// KEYS: sub, due, grants:<principal>
// ARGV: expectedVersion, json, ttl, id, dueAt ('' = none), refreshBefore, generation
const COMMIT_DRAIN = `
local cur = redis.call('get', KEYS[1])
if not cur then return 0 end
local d = cjson.decode(cur)
if tostring(d.version or 0) ~= ARGV[1] or (d.gen or '') ~= ARGV[7] then return 0 end
redis.call('set', KEYS[1], ARGV[2], 'EX', ARGV[3])
if ARGV[5] == '' then redis.call('zrem', KEYS[2], ARGV[4]) else redis.call('zadd', KEYS[2], ARGV[5], ARGV[4]) end
redis.call('zadd', KEYS[3], ARGV[6], ARGV[4])
return 1`;

// KEYS: sub, due, grants:<principal>, type set   ARGV: expectedVersion, id, generation
// The type-index entry goes in the same step: a subscribe that recreates the key
// afterwards finds the index as it left it, never one this removal then empties.
const DEL_IF = `
local cur = redis.call('get', KEYS[1])
if not cur then return 0 end
local d = cjson.decode(cur)
if tostring(d.version or 0) ~= ARGV[1] or (d.gen or '') ~= ARGV[3] then return 0 end
redis.call('del', KEYS[1])
redis.call('zrem', KEYS[2], ARGV[2])
redis.call('zrem', KEYS[3], ARGV[2])
redis.call('srem', KEYS[4], ARGV[2])
return 1`;

// KEYS: sub, type set   ARGV: id
// Drops an index entry whose record Redis expired, unless the key was recreated meanwhile.
const PRUNE_TYPE = `
if redis.call('exists', KEYS[1]) == 1 then return 1 end
redis.call('srem', KEYS[2], ARGV[1])
return 0`;

const grantsKey = (principal: string) => k("grants", principal);
const inflightKey = (principal: string) => k("inflight", principal);
const ttlSeconds = (rec: WebhookRecord) => Math.max(60, Math.ceil((rec.refreshBefore - Date.now()) / 1000) + 86_400); // a day past its grant: a lapsed subscription's state can still be read; then Redis drops it

function redisBackend(r: Redis): Backend {
  return {
    async get(id) { const s = await r.get(k("sub", id)); return s ? (JSON.parse(s) as WebhookRecord) : null; },
    async del(id) {
      const s = await r.get(k("sub", id));
      const rec = s ? (JSON.parse(s) as WebhookRecord) : null;
      const reserved = await r.get(k("opp", id));
      const m = r.multi().del(k("sub", id)).zRem(k("due"), id).del(k("op", id)).del(k("opp", id));
      if (rec) m.sRem(k("type", rec.name), id).zRem(grantsKey(rec.principal), id);
      if (reserved) m.zRem(inflightKey(reserved), id);
      await m.exec();
    },
    async delIf(id, version, gen) {
      const s = await r.get(k("sub", id));
      const rec = s ? (JSON.parse(s) as WebhookRecord) : null;
      if (!rec) return false;
      const done = await r.eval(DEL_IF, { keys: [k("sub", id), k("due"), grantsKey(rec.principal), k("type", rec.name)], arguments: [String(version), id, gen ?? ""] });
      return Number(done) === 1;
    },
    async byType(name) {
      const ids = await r.sMembers(k("type", name));
      // Drop index entries whose record Redis already expired.
      const alive = await Promise.all(ids.map(async (id) =>
        Number(await r.eval(PRUNE_TYPE, { keys: [k("sub", id), k("type", name)], arguments: [id] })) === 1 ? id : null));
      return alive.filter((x): x is string => x !== null);
    },
    async due(now, limit) { return r.zRangeByScore(k("due"), 0, now, { LIMIT: { offset: 0, count: limit } }); },
    async setDue(id, at) { if (at === null) await r.zRem(k("due"), id); else await r.zAdd(k("due"), { score: at, value: id }); },
    async lease(key, ms) { const token = crypto.randomUUID(); return (await r.set(k("lease", key), token, { NX: true, PX: ms })) === "OK" ? token : null; },
    async release(key, token) {
      await r.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", { keys: [k("lease", key)], arguments: [token] });
    },
    async signalRescan(id) { await r.set(k("rescan", id), "1", { EX: 3600 }); },
    async takeRescan(id) { return (await r.getDel(k("rescan", id))) !== null; },
    async reservation(id) { return r.get(k("op", id)); },
    async reserveQuota(id, principal, token, ms, max, now) {
      const ok = await r.eval(RESERVE_QUOTA, { keys: [k("sub", id), k("op", id), k("opp", id), grantsKey(principal), inflightKey(principal)], arguments: [id, principal, token, String(ms), String(max), String(now)] });
      return Number(ok) === 1;
    },
    async releaseReservation(id, principal, token) {
      await r.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then redis.call('del', KEYS[1], KEYS[2]); redis.call('zrem', KEYS[3], ARGV[2]); return 1 end return 0",
        { keys: [k("op", id), k("opp", id), inflightKey(principal)], arguments: [token, id] }
      );
    },
    async commitGrant(rec, expectedVersion, token, dueAt) {
      const out = await r.eval(COMMIT_GRANT, {
        keys: [k("sub", rec.id), k("op", rec.id), k("opp", rec.id), k("type", rec.name), k("due"), grantsKey(rec.principal), inflightKey(rec.principal)],
        arguments: [token, expectedVersion === null ? "" : String(expectedVersion), JSON.stringify(rec), String(ttlSeconds(rec)), rec.id, String(dueAt), String(rec.refreshBefore)],
      });
      return out as Commit;
    },
    async commitDrain(rec, expectedVersion, dueAt) {
      const out = await r.eval(COMMIT_DRAIN, {
        keys: [k("sub", rec.id), k("due"), grantsKey(rec.principal)],
        arguments: [String(expectedVersion), JSON.stringify(rec), String(ttlSeconds(rec)), rec.id, dueAt === null ? "" : String(dueAt), String(rec.refreshBefore), genOf(rec)],
      });
      return Number(out) === 1;
    },
    async verified(p, url) { return (await r.exists(k("verified", urlKey(p, url)))) === 1; },
    async markVerified(p, url, ms) { await r.set(k("verified", urlKey(p, url)), "1", { PX: ms }); },
  };
}

/** Redis when configured and up; else the per-process map. */
export async function backend(): Promise<Backend> {
  const r = await getRedis().catch(() => null);
  return r ? redisBackend(r) : memoryBackend;
}

// ── The store (the experimental helper's contract) ───────────────────────────

/** How long a reservation made by prepare() lasts: a subscribe call's lifetime. */
const RESERVATION_MS = 30_000;
/** How long one endpoint verification covers a (principal, url). */
export const VERIFIED_MS = 24 * 60 * 60 * 1000;

export class SubscriptionLimitError extends Error {
  constructor(readonly max: number) {
    super(`At most ${max} webhook subscriptions per principal.`);
  }
}
export class StaleOperationError extends Error {
  constructor() {
    super("This subscribe attempt was superseded or the subscription was removed.");
  }
}

export function maxSubscriptions(): number {
  const n = Number(process.env.EVENTS_MAX_WEBHOOKS);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 10;
}

/** Reserve a subscribe attempt, before any network work: returns its fencing
 *  token, superseding older attempts for the key. The per-principal limit counts
 *  the principal's live grants and the attempts still in flight, atomically, so
 *  concurrent subscribes can't all take the last slot. An attempt's slot is
 *  freed by release(), by its upsert, or when its reservation lapses. */
export async function prepare(key: SubscriptionKey): Promise<string> {
  const b = await backend();
  const token = `op_${crypto.randomUUID()}`;
  if (!(await b.reserveQuota(key.id, key.principal, token, RESERVATION_MS, maxSubscriptions(), Date.now()))) {
    throw new SubscriptionLimitError(maxSubscriptions());
  }
  return token;
}

/** Give back an attempt's reservation after a failure (a failed verification, say).
 *  Only that attempt's: a newer attempt for the same key keeps its own. */
export async function release(key: Pick<SubscriptionKey, "id" | "principal">, operationId: string): Promise<void> {
  await (await backend()).releaseReservation(key.id, key.principal, operationId);
}

export interface UpsertInput extends SubscriptionKey {
  subscriber: SubscriberInfo;
  secret: string;
  refreshBefore: number;
  /** Where delivery starts for a new or lapsed subscription. A live one keeps its position. */
  start: { pos: LogPosition; t: number };
}

/** Persist the verified grant, if `operationId` is still the current reservation.
 *  A live subscription keeps its delivery position (no rewind) and gets the new
 *  secret, signing with the old one for a grace minute. The check of the
 *  reservation, the check that nothing else changed the record since it was
 *  read, and the write are one atomic step; a changed record is read again. */
export async function upsert(input: UpsertInput, operationId: string): Promise<{ record: WebhookRecord; created: boolean }> {
  const b = await backend();
  const sealed = sealSecret(input.secret);
  for (let attempt = 0; attempt < 5; attempt++) {
    const now = Date.now();
    const existing = await b.get(input.id);
    const live = existing && existing.refreshBefore > now ? existing : null;
    const version = versionOf(existing) + 1;
    let record: WebhookRecord;
    if (live) {
      const rotated = openSecret(live.secret) !== input.secret;
      record = {
        ...live,
        version,
        subscriber: input.subscriber,
        secret: sealed,
        ...(rotated ? { previous: live.secret, previousUntil: now + 60_000 } : {}),
        refreshBefore: input.refreshBefore,
        status: { ...live.status, active: true },
      };
    } else {
      record = {
        id: input.id, version, gen: crypto.randomUUID(), principal: input.principal, name: input.name, arguments: input.arguments, url: input.url,
        subscriber: input.subscriber, secret: sealed, refreshBefore: input.refreshBefore, createdAt: now,
        scanPos: input.start.pos, scanT: input.start.t, pending: [], status: { active: true, lastError: null },
      };
    }
    // Something to deliver straight away (a replay) is picked up by the next drain.
    const out = await b.commitGrant(record, existing ? versionOf(existing) : null, operationId, now);
    if (out === "stale") throw new StaleOperationError();
    if (out === "ok") return { record, created: !live };
  }
  throw new StaleOperationError();
}

/** Stop delivery and invalidate any pending attempt. True when a grant or a
 *  reservation existed. A delayed upsert can't revive it: its reservation is gone. */
export async function remove(id: string): Promise<boolean> {
  const b = await backend();
  const existed = (await b.get(id)) !== null || (await b.reservation(id)) !== null;
  await b.del(id);
  return existed;
}

/** 3.12.3 (security P8): end every subscription held under `principal` (a
 *  revoked or deleted service's). Returns how many there were. */
export async function removeSubscriptionsOf(principal: string): Promise<number> {
  const ids = await (await backend()).byPrincipal(principal);
  for (const id of ids) await remove(id);
  return ids.length;
}

export async function getSubscription(id: string): Promise<WebhookRecord | null> {
  return (await backend()).get(id);
}

// ── The admin view (listWebhookSubscriptions) ────────────────────────────────

/** What an admin sees of a subscription: no secret, the URL without query or fragment. */
export interface SubscriptionView {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  url: string;
  userId: string;
  clientId: string;
  createdAt: string;
  refreshBefore: string;
  pending: number;
  status: DeliveryStatus;
}

export async function listSubscriptions(names: readonly string[]): Promise<SubscriptionView[]> {
  const b = await backend();
  const ids = new Set<string>();
  for (const n of names) for (const id of await b.byType(n)) ids.add(id);
  const out: SubscriptionView[] = [];
  for (const id of ids) {
    const r = await b.get(id);
    if (!r) continue;
    const u = new URL(r.url);
    out.push({
      id: r.id, name: r.name, arguments: r.arguments, url: `${u.origin}${u.pathname}`,
      userId: r.subscriber.userId, clientId: r.subscriber.clientId,
      createdAt: new Date(r.createdAt).toISOString(), refreshBefore: new Date(r.refreshBefore).toISOString(),
      pending: r.pending.filter((p) => !(p as { done?: boolean }).done).length, status: r.status,
    });
  }
  return out.sort((a, b2) => a.createdAt.localeCompare(b2.createdAt));
}
