// A short exclusive lock across instances (NavWebMcp 3.13.1): an in-process queue
// per key, then a Redis SET NX lease (released only by its owner). For
// read-modify-write sequences that must not interleave, like "count, then create".
// Without Redis (or while it is down) it orders this instance's callers only, like
// the other stores. Server-only.
import { getRedis } from "@/lib/shared-state/redis";

export class LockTimeout extends Error {
  constructor(key: string) {
    super(`Could not take the lock ${key} in time.`);
    this.name = "LockTimeout";
  }
}

const UNLOCK = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

declare global {
  // eslint-disable-next-line no-var
  var __sharedLocks: Map<string, Promise<unknown>> | undefined;
}

export interface LockOptions {
  /** How long the lease lasts if the holder dies. Default 10 s: longer than `fn`. */
  ttlMs?: number;
  /** How long to wait for it before throwing LockTimeout. Default 8 s. */
  waitMs?: number;
  /** PR 8 review: a confirmed shared lease or nothing. Without Redis, or when
   *  SET NX fails, throw LockTimeout instead of ordering this instance only. */
  strict?: boolean;
}

export async function withSharedLock<T>(key: string, fn: () => Promise<T>, opts: LockOptions = {}): Promise<T> {
  const locks = (globalThis.__sharedLocks ??= new Map());
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(() => leased(key, fn, opts), () => leased(key, fn, opts));
  const tail = run.then(() => undefined, () => undefined);
  locks.set(key, tail);
  void tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

async function leased<T>(key: string, fn: () => Promise<T>, opts: LockOptions): Promise<T> {
  const r = await getRedis().catch(() => null);
  if (!r) {
    if (opts.strict) throw new LockTimeout(key);
    return fn();
  }
  const redisKey = `webmcp:lock:${process.env.VERCEL_ENV ?? "dev"}:${key}`;
  const owner = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + (opts.waitMs ?? 8_000);
  let held = false;
  try {
    for (let delay = 20; ; delay = Math.min(delay * 2, 250)) {
      held = (await r.set(redisKey, owner, { NX: true, PX: opts.ttlMs ?? 10_000 })) === "OK";
      if (held) break;
      if (Date.now() >= deadline) throw new LockTimeout(key);
      await new Promise((res) => setTimeout(res, delay));
    }
  } catch (err) {
    if (err instanceof LockTimeout || opts.strict) throw err instanceof LockTimeout ? err : new LockTimeout(key);
    console.warn("[lock] Redis failed, ordering on this instance only:", (err as Error)?.message ?? err);
  }
  try {
    return await fn();
  } finally {
    if (held) await r.eval(UNLOCK, { keys: [redisKey], arguments: [owner] }).catch(() => undefined);
  }
}
