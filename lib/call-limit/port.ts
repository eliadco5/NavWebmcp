// maxCallsPerHour (NavWebMcp 2.10.0): a fixed clock-hour window per agent
// client. Client-safe, like lib/idempotency/port.ts: execute() is bundled into
// the browser, so this holds only the in-process counter; lib/call-limit/index.ts
// installs the Redis-backed one on the server.

export interface CallCounter {
  /** Count one call for `key` in the window starting at `windowStart`, and
   *  return the count including it. */
  hit(key: string, windowStart: number, windowMs: number): Promise<number>;
}

export const CALL_WINDOW_MS = 60 * 60 * 1000;

/** Most counters kept in memory; beyond this, finished windows are dropped. */
const MEMORY_MAX = 50_000;

declare global {
  // eslint-disable-next-line no-var
  var __callLimitMem: Map<string, number> | undefined;
  // eslint-disable-next-line no-var
  var __callLimitPort: CallCounter | undefined;
}

function mem(): Map<string, number> {
  return (globalThis.__callLimitMem ??= new Map());
}

export function memoryKey(key: string, windowStart: number): string {
  return `${key}@${windowStart}`;
}

export const memoryCallCounter: CallCounter = {
  async hit(key, windowStart) {
    const m = mem();
    const k = memoryKey(key, windowStart);
    const n = (m.get(k) ?? 0) + 1;
    m.set(k, n);
    if (m.size > MEMORY_MAX) {
      for (const old of m.keys()) if (!old.endsWith(`@${windowStart}`)) m.delete(old);
    }
    return n;
  },
};

export function installCallCounter(counter: CallCounter): void {
  globalThis.__callLimitPort = counter;
}

export function callCounter(): CallCounter {
  return globalThis.__callLimitPort ?? memoryCallCounter;
}

/** The window `now` falls in, and how long until the next one starts. */
export function callWindow(now: number): { start: number; resetMs: number } {
  const start = Math.floor(now / CALL_WINDOW_MS) * CALL_WINDOW_MS;
  return { start, resetMs: start + CALL_WINDOW_MS - now };
}
