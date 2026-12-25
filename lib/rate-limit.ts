// A fixed-window rate limit shared by every instance (NavWebMcp 3.11.3): one
// atomic Redis INCR per hit, so a burst of parallel requests can't all pass a
// check-then-count race. In-process fallback, like the other stores. Server-only.
//
// For limits on what anonymous or cheap requests can make this server do
// (outbound fetches, writes to shared state): `consumeRateLimit(key, max,
// windowS)` counts the hit and says whether it is within the limit.
import { getRedis } from "@/lib/shared-state/redis";

const NAMESPACE = process.env.VERCEL_ENV ?? "dev";
const REDIS_TIMEOUT_MS = 300;
const MEMORY_MAX = 50_000;

declare global {
  // eslint-disable-next-line no-var
  var __rateLimits: Map<string, { n: number; until: number }> | undefined;
}

function mem() {
  return (globalThis.__rateLimits ??= new Map());
}

function timed<T>(p: Promise<T>): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error("redis timeout")), REDIS_TIMEOUT_MS); })])
    .finally(() => clearTimeout(t));
}

export interface RateLimitResult {
  allowed: boolean;
  /** How many hits this window has counted, this one included. */
  count: number;
  /** Until the window resets. */
  retryAfterMs: number;
}

/** Count one hit on `key`; allowed while the window's count is at most `max`. */
export async function consumeRateLimit(key: string, max: number, windowS: number, now = Date.now()): Promise<RateLimitResult> {
  const windowId = Math.floor(now / (windowS * 1000));
  const retryAfterMs = (windowId + 1) * windowS * 1000 - now;
  const full = `webmcp:rl:${NAMESPACE}:${key}:${windowId}`;
  const r = await getRedis().catch(() => null);
  if (r) {
    try {
      // 3.13.2 (Copilot review): the count and the window key's expiry in one
      // MULTI, so a key can never be left without one (a failed PEXPIRE, or a
      // process gone between the two, used to leave it for ever).
      const [n] = (await timed(r.multi().incr(full).pExpire(full, windowS * 1000 + 1000).exec())) as unknown as [number];
      const count = Number(n);
      return { allowed: count <= max, count, retryAfterMs };
    } catch (err) {
      console.warn("[rate-limit] redis failed, counting on this instance:", (err as Error)?.message ?? err);
    }
  }
  const m = mem();
  for (const [k, v] of m) { if (v.until <= now) m.delete(k); else break; }
  if (m.size >= MEMORY_MAX) m.delete(m.keys().next().value!);
  const entry = m.get(full) ?? { n: 0, until: now + retryAfterMs };
  entry.n += 1;
  m.set(full, entry);
  return { allowed: entry.n <= max, count: entry.n, retryAfterMs };
}
