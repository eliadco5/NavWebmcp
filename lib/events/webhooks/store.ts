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
  /** 3.13.2 (scan 2026-12-25): bumped by every write, so a delivery pass's
   *  save takes effect only on the record it read (putIf / delIf). */
  rev?: number;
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

interface Backend {
  get(id: string): Promise<WebhookRecord | null>;
  put(rec: WebhookRecord): Promise<void>;
  del(id: string): Promise<void>;
  /** 3.13.2: write `rec` (as rev + 1) only if the stored record is still at
   *  `rev`; false when it changed or is gone. Atomic on Redis. */
  putIf(rec: WebhookRecord, rev: number): Promise<boolean>;
  /** 3.13.2: delete only if the stored record is still at `rev`. */
  delIf(id: string, rev: number): Promise<boolean>;
  /** Ids subscribed to an event type. */
  byType(name: string): Promise<string[]>;
  /** Ids of a principal (for the per-principal limit). */
  byPrincipal(principal: string): Promise<string[]>;
  /** Ids with something due at or before `now`, earliest first. */
  due(now: number, limit: number): Promise<string[]>;
  setDue(id: string, at: number | null): Promise<void>;
  /** Scan 2026-12-27 (S2, W2): the due marker's score right now (null: none). */
  dueAt(id: string): Promise<number | null>;
  /** Scan 2026-12-27 (S2, W2): a pass's last word on its due marker. If the
   *  marker changed since the pass read it (`seen`: a write marked it due
   *  meanwhile, and found the lease held), the earlier of the two is kept, never
   *  erased; else it is set to `at` (null: removed). */
  settleDue(id: string, at: number | null, seen: number | null): Promise<void>;
  /** A short exclusive lease; true when taken. */
  lease(key: string, ms: number): Promise<string | null>;
  release(key: string, token: string): Promise<void>;
  /** The current reservation (fencing token) for a subscription, if any. */
  reservation(id: string): Promise<string | null>;
  reserve(id: string, token: string, ms: number): Promise<void>;
  unreserve(id: string): Promise<void>;
  /** Endpoint verification cache, per (principal, url). */
  verified(principal: string, url: string): Promise<boolean>;
  markVerified(principal: string, url: string, ms: number): Promise<void>;
}

const env = () => process.env.VERCEL_ENV ?? "dev";
const k = (...parts: string[]) => `webmcp:wh:${env()}:${parts.join(":")}`;
const urlKey = (principal: string, url: string) => crypto.createHash("sha256").update(`${principal}\n${url}`).digest("hex").slice(0, 32);

interface MemoryState {
  recs: Map<string, WebhookRecord>;
  due: Map<string, number>;
  leases: Map<string, { token: string; until: number }>;
  reservations: Map<string, { token: string; until: number }>;
  verified: Map<string, number>;
}
declare global {
  // eslint-disable-next-line no-var
  var __webhookMemory: MemoryState | undefined;
}
const mem = (): MemoryState => (globalThis.__webhookMemory ??= { recs: new Map(), due: new Map(), leases: new Map(), reservations: new Map(), verified: new Map() });

/** For tests: forget every subscription held in memory. */
export function resetMemoryWebhooks(): void {
  globalThis.__webhookMemory = undefined;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const memoryBackend: Backend = {
  async get(id) { const r = mem().recs.get(id); return r ? clone(r) : null; },
  async put(rec) { mem().recs.set(rec.id, clone(rec)); },
  async del(id) { mem().recs.delete(id); mem().due.delete(id); },
  async putIf(rec, rev) {
    const cur = mem().recs.get(rec.id);
    if (!cur || (cur.rev ?? 0) !== rev) return false;
    mem().recs.set(rec.id, clone({ ...rec, rev: rev + 1 }));
    return true;
  },
  async delIf(id, rev) {
    const cur = mem().recs.get(id);
    if (!cur || (cur.rev ?? 0) !== rev) return false;
    mem().recs.delete(id); mem().due.delete(id);
    return true;
  },
  async byType(name) { return [...mem().recs.values()].filter((r) => r.name === name).map((r) => r.id); },
  async byPrincipal(p) { return [...mem().recs.values()].filter((r) => r.principal === p).map((r) => r.id); },
  async due(now, limit) { return [...mem().due.entries()].filter(([, at]) => at <= now).sort((a, b) => a[1] - b[1]).slice(0, limit).map(([id]) => id); },
  async setDue(id, at) { if (at === null) mem().due.delete(id); else mem().due.set(id, at); },
  async dueAt(id) { return mem().due.get(id) ?? null; },
  async settleDue(id, at, seen) {
    const cur = mem().due.get(id) ?? null;
    if (cur !== seen) { if (cur === null || (at !== null && at < cur)) { if (at !== null) mem().due.set(id, at); } return; }
    if (at === null) mem().due.delete(id); else mem().due.set(id, at);
  },
  async lease(key, ms) {
    const now = Date.now();
    const cur = mem().leases.get(key);
    if (cur && cur.until > now) return null;
    const token = crypto.randomUUID();
    mem().leases.set(key, { token, until: now + ms });
    return token;
  },
  async release(key, token) { if (mem().leases.get(key)?.token === token) mem().leases.delete(key); },
  async reservation(id) { const r = mem().reservations.get(id); return r && r.until > Date.now() ? r.token : null; },
  async reserve(id, token, ms) { mem().reservations.set(id, { token, until: Date.now() + ms }); },
  async unreserve(id) { mem().reservations.delete(id); },
  async verified(p, url) { const at = mem().verified.get(urlKey(p, url)); return at !== undefined && at > Date.now(); },
  async markVerified(p, url, ms) { mem().verified.set(urlKey(p, url), Date.now() + ms); },
};

type Redis = NonNullable<Awaited<ReturnType<typeof getRedis>>>;

/** Scan 2026-12-27 (S2, W1): a record is stored with its revision first, so
 *  the scripts read it without parsing anything a caller wrote (Redis's JSON
 *  decoder rejects a lone UTF-16 surrogate, which JSON.parse accepts). */
function encode(rec: WebhookRecord): string {
  return JSON.stringify({ rev: rec.rev ?? 0, ...rec });
}

/** The stored revision: from the prefix encode() writes; else (a record 3.13.4
 *  wrote) by decoding it; -1 when it can't be decoded either. */
const REV_OF = `
local function revOf(s)
  local r = string.match(s, '^{"rev":(%d+)[,}]')
  if r then return tonumber(r) end
  local ok, cur = pcall(cjson.decode, s)
  if ok and type(cur) == 'table' then return tonumber(cur['rev'] or 0) end
  return -1
end
`;
/** 3.13.2: compare the stored record's rev and write. -1: unreadable here. */
const PUT_IF = REV_OF + `
local s = redis.call('GET', KEYS[1])
if not s then return 0 end
local rev = revOf(s)
if rev == -1 then return -1 end
if rev ~= tonumber(ARGV[1]) then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
return 1
`;
const DEL_IF = REV_OF + `
local s = redis.call('GET', KEYS[1])
if not s then return 0 end
local rev = revOf(s)
if rev == -1 then return -1 end
if rev ~= tonumber(ARGV[1]) then return 0 end
redis.call('DEL', KEYS[1])
redis.call('ZREM', KEYS[2], ARGV[2])
redis.call('SREM', KEYS[3], ARGV[2])
redis.call('SREM', KEYS[4], ARGV[2])
return 1
`;
/** For a record the scripts can't read (written before encode()): compare
 *  the whole stored text, which this process read and checked, and write. */
const PUT_IF_SAME = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
return 1
`;
const DEL_IF_SAME = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
redis.call('ZREM', KEYS[2], ARGV[2])
redis.call('SREM', KEYS[3], ARGV[2])
redis.call('SREM', KEYS[4], ARGV[2])
return 1
`;

/** settleDue, atomically: ARGV = id, at ('' for none), seen ('' for none). */
const SETTLE_DUE = `
local cur = redis.call('ZSCORE', KEYS[1], ARGV[1])
local changed
if ARGV[3] == '' then changed = (cur ~= false) else changed = (cur == false) or (tonumber(cur) ~= tonumber(ARGV[3])) end
if changed then
  if ARGV[2] ~= '' and (cur == false or tonumber(ARGV[2]) < tonumber(cur)) then redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1]) end
  return 0
end
if ARGV[2] == '' then redis.call('ZREM', KEYS[1], ARGV[1]) else redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1]) end
return 1
`;

function redisBackend(r: Redis): Backend {
  return {
    async get(id) { const s = await r.get(k("sub", id)); return s ? (JSON.parse(s) as WebhookRecord) : null; },
    async put(rec) {
      // Kept a day past its grant, so a lapsed subscription's state can still be read; then Redis drops it.
      const ttl = Math.max(60, Math.ceil((rec.refreshBefore - Date.now()) / 1000) + 86_400);
      await r.multi()
        .set(k("sub", rec.id), encode(rec), { EX: ttl })
        .sAdd(k("type", rec.name), rec.id)
        .sAdd(k("principal", rec.principal), rec.id)
        .exec();
    },
    async putIf(rec, rev) {
      const ttl = Math.max(60, Math.ceil((rec.refreshBefore - Date.now()) / 1000) + 86_400);
      const next = encode({ ...rec, rev: rev + 1 });
      const ok = Number(await r.eval(PUT_IF, { keys: [k("sub", rec.id)], arguments: [String(rev), next, String(ttl)] }));
      if (ok !== -1) return ok === 1;
      const s = await r.get(k("sub", rec.id));
      if (!s || ((JSON.parse(s) as WebhookRecord).rev ?? 0) !== rev) return false;
      return Number(await r.eval(PUT_IF_SAME, { keys: [k("sub", rec.id)], arguments: [s, next, String(ttl)] })) === 1;
    },
    async delIf(id, rev) {
      const s = await r.get(k("sub", id));
      const rec = s ? (JSON.parse(s) as WebhookRecord) : null;
      if (!rec) return false;
      const keys = [k("sub", id), k("due"), k("type", rec.name), k("principal", rec.principal)];
      const ok = Number(await r.eval(DEL_IF, { keys, arguments: [String(rev), id] }));
      if (ok !== -1) return ok === 1;
      if ((rec.rev ?? 0) !== rev) return false;
      return Number(await r.eval(DEL_IF_SAME, { keys, arguments: [s!, id] })) === 1;
    },
    async del(id) {
      const s = await r.get(k("sub", id));
      const rec = s ? (JSON.parse(s) as WebhookRecord) : null;
      const m = r.multi().del(k("sub", id)).zRem(k("due"), id);
      if (rec) m.sRem(k("type", rec.name), id).sRem(k("principal", rec.principal), id);
      await m.exec();
    },
    async byType(name) {
      const ids = await r.sMembers(k("type", name));
      // Drop index entries whose record Redis already expired.
      const alive = await Promise.all(ids.map(async (id) => ((await r.exists(k("sub", id))) ? id : (await r.sRem(k("type", name), id), null))));
      return alive.filter((x): x is string => x !== null);
    },
    async byPrincipal(p) {
      const ids = await r.sMembers(k("principal", p));
      const alive = await Promise.all(ids.map(async (id) => ((await r.exists(k("sub", id))) ? id : (await r.sRem(k("principal", p), id), null))));
      return alive.filter((x): x is string => x !== null);
    },
    async due(now, limit) { return r.zRangeByScore(k("due"), 0, now, { LIMIT: { offset: 0, count: limit } }); },
    async setDue(id, at) { if (at === null) await r.zRem(k("due"), id); else await r.zAdd(k("due"), { score: at, value: id }); },
    async dueAt(id) { const v = await r.zScore(k("due"), id); return v === null ? null : Number(v); },
    async settleDue(id, at, seen) {
      await r.eval(SETTLE_DUE, { keys: [k("due")], arguments: [id, at === null ? "" : String(at), seen === null ? "" : String(seen)] });
    },
    async lease(key, ms) { const token = crypto.randomUUID(); return (await r.set(k("lease", key), token, { NX: true, PX: ms })) === "OK" ? token : null; },
    async release(key, token) {
      await r.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", { keys: [k("lease", key)], arguments: [token] });
    },
    async reservation(id) { return r.get(k("op", id)); },
    async reserve(id, token, ms) { await r.set(k("op", id), token, { PX: ms }); },
    async unreserve(id) { await r.del(k("op", id)); },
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
 *  token, superseding older attempts for the key. Enforces the per-principal limit. */
export async function prepare(key: SubscriptionKey): Promise<string> {
  const b = await backend();
  const existing = await b.get(key.id);
  if (!existing) {
    const mine = await b.byPrincipal(key.principal);
    if (mine.length >= maxSubscriptions()) throw new SubscriptionLimitError(maxSubscriptions());
  }
  const token = `op_${crypto.randomUUID()}`;
  await b.reserve(key.id, token, RESERVATION_MS);
  return token;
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
 *  secret, signing with the old one for a grace minute. */
export async function upsert(input: UpsertInput, operationId: string): Promise<{ record: WebhookRecord; created: boolean }> {
  const b = await backend();
  if ((await b.reservation(input.id)) !== operationId) throw new StaleOperationError();
  const now = Date.now();
  const existing = await b.get(input.id);
  const live = existing && existing.refreshBefore > now ? existing : null;
  const sealed = sealSecret(input.secret);
  let record: WebhookRecord;
  if (live) {
    const rotated = openSecret(live.secret) !== input.secret;
    record = {
      ...live,
      subscriber: input.subscriber,
      secret: sealed,
      ...(rotated ? { previous: live.secret, previousUntil: now + 60_000 } : {}),
      refreshBefore: input.refreshBefore,
      status: { ...live.status, active: true },
    };
  } else {
    record = {
      id: input.id, principal: input.principal, name: input.name, arguments: input.arguments, url: input.url,
      subscriber: input.subscriber, secret: sealed, refreshBefore: input.refreshBefore, createdAt: now,
      scanPos: input.start.pos, scanT: input.start.t, pending: [], status: { active: true, lastError: null },
    };
  }
  // PR 8 review: a new subscription (the same id after an unsubscribe) starts
  // its revisions from the clock, far past any pass still holding an earlier
  // subscription's, so that pass's putIf / delIf can never match it.
  record.rev = live ? (existing!.rev ?? 0) + 1 : Math.max((existing?.rev ?? 0) + 1, Date.now() * 1000 + Math.floor(Math.random() * 1000));
  await b.put(record);
  await b.unreserve(input.id);
  // Something to deliver straight away (a replay) is picked up by the next drain.
  await b.setDue(input.id, now);
  return { record, created: !live };
}

/** Stop delivery and invalidate any pending attempt. True when a grant or a
 *  reservation existed. A delayed upsert can't revive it: its reservation is gone. */
export async function remove(id: string): Promise<boolean> {
  const b = await backend();
  const existed = (await b.get(id)) !== null || (await b.reservation(id)) !== null;
  await b.unreserve(id);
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
