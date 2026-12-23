// Server call counter for maxCallsPerHour (NavWebMcp 2.10.0). Importing this
// module from a server entry point installs it for execute() via ./port.ts.
//
// With REDIS_URL, one INCR per call on a key that expires with its window, so
// every instance counts against the same limit. Without Redis, or while it is
// slow or down, the in-process count is used: a limit enforced per instance
// rather than not at all, like lib/login-throttle.ts.
import { getRedis } from "@/lib/shared-state/redis";
import { installCallCounter, memoryCallCounter, type CallCounter } from "@navwebmcp/server";

export * from "@navwebmcp/server";

const REDIS_TIMEOUT_MS = 300;

function redisKey(key: string, windowStart: number): string {
  return `webmcp:calls:${process.env.VERCEL_ENV ?? "dev"}:${key}:${windowStart}`;
}

function timed<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`redis took over ${REDIS_TIMEOUT_MS} ms`)), REDIS_TIMEOUT_MS);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

export const serverCallCounter: CallCounter = {
  async hit(key, windowStart, windowMs) {
    // The local count always moves too, so a Redis outage mid-window falls
    // back to a count that already includes this instance's calls.
    const local = await memoryCallCounter.hit(key, windowStart, windowMs);
    const r = await getRedis().catch(() => null);
    if (!r) return local;
    try {
      const k = redisKey(key, windowStart);
      const n = Number(await timed(r.incr(k)));
      // A minute past the window's end, so a late INCR can't leave a key behind.
      if (n === 1) await timed(r.pExpireAt(k, windowStart + windowMs + 60_000));
      return Math.max(n, local);
    } catch (err) {
      console.warn("[call-limit] redis failed, using the in-process count:", (err as Error)?.message ?? err);
      return local;
    }
  },
};

installCallCounter(serverCallCounter);
