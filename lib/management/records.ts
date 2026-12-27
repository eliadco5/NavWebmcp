// Long-lived management records (human sessions, agent clients): one Redis
// HASH per kind, field = record id, value = JSON.
//
// Deliberately NOT a descriptor in lib/shared-state/registry.ts: that snapshot
// machinery is last-write-wins across instances and has a 24h TTL with demo
// reseeding. Revocation must stick and must be visible to every instance on the
// next request, so each write here is a single-field HSET that can't clobber
// unrelated records. Falls back to in-process memory without REDIS_URL (local
// dev and tests) — like lib/feature-intros/seen-store.ts.
import { getRedis } from "@/lib/shared-state/redis";

const NAMESPACE = process.env.VERCEL_ENV ?? "dev";
const TTL_SECONDS = 90 * 24 * 60 * 60;

/**
 * Records are never read-modify-written: a session/client record is written
 * once when created, and the things that change later live in their own
 * hashes keyed by the same id — "ended" (logout / revocation) and "seen"
 * (last activity). So a heartbeat racing an admin's revocation on another
 * instance can't overwrite the revocation with a stale copy.
 * Session ids start "s_" and client ids "c_", so they share those hashes.
 */
export type RecordKind =
  | "sessions" | "clients" | "ended" | "seen" | "software" | "idpUsers"
  // 2.12.0, the OAuth authorization server: dynamically registered clients,
  // refresh tokens (stored hashed), and the one-use marks of used refresh tokens.
  | "oauthClients" | "refreshTokens" | "refreshUsed"
  // 2.13.0, enterprise-managed authorization: an IdP identity linked by email to
  // an existing SSO account, and the agent client of each (OAuth client, person).
  | "idpLinks" | "emaClients"
  // 3.9.0: per service id, the time before which its service tokens are refused.
  | "serviceRevocations"
  // 3.10.0: per service id, the webhook its approved requests' outcomes go to.
  | "serviceWebhooks"
  // 3.11.2: per agent client of an ID-JAG identity linked to another account,
  // the groups its last ID-JAG carried, which cap its access.
  | "accessCaps";

function keyFor(kind: RecordKind): string {
  return `webmcp:mgmt:${NAMESPACE}:${kind}`;
}

declare global {
  // eslint-disable-next-line no-var
  var __mgmtRecords: Map<RecordKind, Map<string, string>> | undefined;
}

function memory(kind: RecordKind): Map<string, string> {
  const all = (globalThis.__mgmtRecords ??= new Map());
  if (!all.has(kind)) all.set(kind, new Map());
  return all.get(kind)!;
}

function parse<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** 3.12.2 (security P7): is a shared store configured? Then a decision every
 *  instance must see (a revocation, a freeze) fails closed when it can't be
 *  read or written, instead of quietly using this instance's copy. */
export const redisConfigured = (): boolean => Boolean(process.env.REDIS_URL);

/** The shared store was needed and didn't answer. Retryable. */
export class StoreUnavailable extends Error {
  constructor(what: string, cause?: unknown) {
    super(`The shared store couldn't be reached (${what}); try again shortly.`);
    this.name = "StoreUnavailable";
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

/** The HTTP answer for a decision the shared store didn't take (3.12.2). */
export function unavailableResponse(what: string, err: StoreUnavailable): Response {
  return Response.json(
    { success: false, error: { code: "UNAVAILABLE", message: `${what}: ${err.message}`, retryable: true } },
    { status: 503, headers: { "Retry-After": "5" } },
  );
}

declare global {
  // eslint-disable-next-line no-var
  var __mgmtStrictOk: Map<string, number> | undefined;
  // eslint-disable-next-line no-var
  var __mgmtStrictSeen: Map<string, string> | undefined;
}

/** Scan 2026-12-27 (S3): how a strict read treats what it found. */
export interface StrictReadOptions<T> {
  /** How long after a successful read of this id an answer from memory may
   *  still let a caller through while Redis is unreadable. */
  graceMs?: number;
  /** Whether this record, found, refuses the caller. A refusing copy is
   *  honoured throughout an outage; one that would let them through, only
   *  within `graceMs`. Without it, every found record refuses (a revocation). */
  refuses?: (rec: T) => boolean;
  /** Which of two copies (this instance's own, and the one last read from
   *  Redis) is the newer; default: this instance's own. */
  newer?: (a: T, b: T) => T;
}

declare global {
  // eslint-disable-next-line no-var
  var __mgmtStrictReadAt: Map<string, number> | undefined;
}

/**
 * 3.12.2 (security P7): read a record that decides access. Without REDIS_URL,
 * this instance's copy. With it: the shared record, else this instance's own
 * (one it wrote, kept even when the write didn't reach Redis). When Redis
 * can't be read: this instance's copy or the one last read, the newer of the
 * two; one that refuses is used, one that would let the caller through only
 * within `graceMs` of the last successful read (scan 2026-12-27, S3); "nothing"
 * only when this same id was read as absent within `graceMs`; else
 * StoreUnavailable.
 */
export async function getRecordStrict<T>(kind: RecordKind, id: string, opts: StrictReadOptions<T> = {}): Promise<T | null> {
  const local = parse<T>(memory(kind).get(id));
  if (!redisConfigured()) return local;
  const okKey = `${kind}:${id}`;
  const oks = (globalThis.__mgmtStrictOk ??= new Map());
  const readAt = (globalThis.__mgmtStrictReadAt ??= new Map());
  const redis = await getRedis().catch(() => null);
  let failure: unknown = "not connected";
  const seen = (globalThis.__mgmtStrictSeen ??= new Map());
  if (redis) {
    try {
      const raw = await redis.hGet(keyFor(kind), id);
      const shared = parse<T>(raw);
      if (oks.size > 10_000) oks.clear();
      if (seen.size > 10_000) seen.clear();
      if (readAt.size > 10_000) readAt.clear();
      readAt.set(okKey, Date.now());
      // 3.13.2 (scan 2026-12-25): the grace window is for a record found
      // absent (a credential read as valid). One that was found (a revocation)
      // is remembered, and honoured while Redis is unavailable.
      if (shared) { seen.set(okKey, raw!); oks.delete(okKey); }
      else { oks.set(okKey, Date.now()); seen.delete(okKey); }
      return shared ?? local;
    } catch (err) {
      failure = err;
    }
  }
  const remembered = parse<T>(seen.get(okKey));
  const found = local && remembered ? (opts.newer ? opts.newer(local, remembered) : local) : (local ?? remembered);
  const within = (at: number | undefined) => at !== undefined && opts.graceMs !== undefined && Date.now() - at <= opts.graceMs;
  if (found) {
    if (!opts.refuses || opts.refuses(found) || within(readAt.get(okKey))) return found;
  } else if (within(oks.get(okKey))) {
    return null;
  }
  console.warn(`[management] read ${kind} failed with Redis configured: refusing`, (failure as Error)?.message ?? failure);
  throw new StoreUnavailable(`${kind} read`, failure);
}

/** 3.13.2 (scan 2026-12-25): the shared store's record only, never this
 *  instance's copy: with REDIS_URL set, StoreUnavailable when Redis can't be
 *  read. For decisions like "already revoked?", which only the shared store
 *  can answer. Without REDIS_URL, this instance's copy. */
export async function getRecordShared<T>(kind: RecordKind, id: string): Promise<T | null> {
  if (!redisConfigured()) return parse<T>(memory(kind).get(id));
  const redis = await getRedis().catch(() => null);
  if (!redis) throw new StoreUnavailable(`${kind} read`);
  try {
    return parse<T>(await redis.hGet(keyFor(kind), id));
  } catch (err) {
    throw new StoreUnavailable(`${kind} read`, err);
  }
}

export async function getRecord<T>(kind: RecordKind, id: string): Promise<T | null> {
  const redis = await getRedis().catch(() => null);
  if (redis) {
    try {
      return parse<T>(await redis.hGet(keyFor(kind), id));
    } catch (err) {
      console.warn(`[management] read ${kind} failed, using in-process state:`, err);
    }
  }
  return parse<T>(memory(kind).get(id));
}

/** `durable` (3.12.2): with REDIS_URL set, throw StoreUnavailable when the
 *  write didn't reach Redis (this instance still keeps it), so a decision every
 *  instance must see is never reported as made when only one has it. */
export async function putRecord<T extends object>(kind: RecordKind, id: string, value: T, opts: { durable?: boolean } = {}): Promise<void> {
  const json = JSON.stringify(value);
  memory(kind).set(id, json);
  const redis = await getRedis().catch(() => null);
  if (!redis) {
    if (opts.durable && redisConfigured()) throw new StoreUnavailable(`${kind} write`);
    return;
  }
  try {
    await redis.multi().hSet(keyFor(kind), id, json).expire(keyFor(kind), TTL_SECONDS).exec();
  } catch (err) {
    if (opts.durable) throw new StoreUnavailable(`${kind} write`, err);
    console.warn(`[management] write ${kind} failed, kept in-process only:`, err);
  }
}

/** Write only if no record with this id exists yet. Returns true if written. */
export async function putRecordIfAbsent<T extends object>(kind: RecordKind, id: string, value: T, opts: { durable?: boolean } = {}): Promise<boolean> {
  const json = JSON.stringify(value);
  const redis = await getRedis().catch(() => null);
  if (redis) {
    try {
      const added = await redis.hSetNX(keyFor(kind), id, json);
      if (added) await redis.expire(keyFor(kind), TTL_SECONDS);
      if (added) memory(kind).set(id, json);
      return Boolean(added);
    } catch (err) {
      if (opts.durable) {
        if (!memory(kind).has(id)) memory(kind).set(id, json);
        throw new StoreUnavailable(`${kind} write`, err);
      }
      console.warn(`[management] write ${kind} failed, kept in-process only:`, err);
    }
  } else if (opts.durable && redisConfigured()) {
    if (!memory(kind).has(id)) memory(kind).set(id, json);
    throw new StoreUnavailable(`${kind} write`);
  }
  const mem = memory(kind);
  if (mem.has(id)) return false;
  mem.set(id, json);
  return true;
}

/** Every record of a kind as [id, value] pairs. */
export async function listEntries<T>(kind: RecordKind): Promise<[string, T][]> {
  let raw: [string, string][] = [...memory(kind).entries()];
  const redis = await getRedis().catch(() => null);
  if (redis) {
    try {
      raw = Object.entries(await redis.hGetAll(keyFor(kind)));
    } catch (err) {
      console.warn(`[management] list ${kind} failed, using in-process state:`, err);
    }
  }
  const out: [string, T][] = [];
  for (const [id, v] of raw) {
    const parsed = parse<T>(v);
    if (parsed !== null) out.push([id, parsed]);
  }
  return out;
}

export async function listRecords<T>(kind: RecordKind): Promise<T[]> {
  return (await listEntries<T>(kind)).map(([, v]) => v);
}
