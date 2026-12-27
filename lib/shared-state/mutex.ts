import { AsyncLocalStorage } from "async_hooks";

// Serializes state-touching requests WITHIN one process. Necessary because
// hydrate()/restore() mutate the same globalThis singletons every op file binds
// a reference to — without this, two requests overlapping in the same Node
// process (Vercel functions serve concurrent requests, not just concurrent
// instances) can interleave: request B's hydrate can stomp the exact objects
// request A is mid-write on, and A's write is lost before A ever flushes. That's
// a same-instance data-loss bug. (Across instances, saves are compare-and-set
// with a record-level merge: lib/shared-state/index.ts casSave, merge.ts.)
//
// Only routes that call withSharedState() take this lock — read-only polling
// (GET /api/audit) deliberately bypasses it entirely, see lib/shared-state/index.ts.
let chain: Promise<unknown> = Promise.resolve();
const holding = new AsyncLocalStorage<object>();
/** The token of the run currently holding the lock, if any. */
let current: object | undefined;

/**
 * True only while the caller's own lock run is still the one holding the lock.
 * ALS alone can't tell: its context outlives the run (the MCP transport keeps
 * executing the tool after the route's promise, and so the lock, has been
 * released — see lib/shared-state/index.ts). Anything that would wait (credit
 * backpressure in lib/credits) checks this first, because waiting while
 * holding the lock stalls every other request on this instance.
 */
export function isStateLockHeld(): boolean {
  const mine = holding.getStore();
  return mine !== undefined && mine === current;
}

/**
 * Watchdog: the longest one request may hold the lock (STATE_LOCK_MAX_MS,
 * default 30 s — above the 15 s handler deadline). Without it, a single
 * request whose handler never settles wedges every later state-touching
 * request on the instance forever: the whole app becomes unreachable. Past the
 * limit the lock is handed to the next waiter (the stuck request keeps running
 * unlocked), which trades a rare consistency risk for staying up.
 */
function lockMaxMs(): number {
  const n = Number(process.env.STATE_LOCK_MAX_MS);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
}

/** PR 8 self-review: how many runs share the lock token right now (an MCP
 *  request's JSON-RPC batch runs its tool calls side by side under one). A wait
 *  gives the lock up only when it is the only run: siblings may be writing. */
const runsOf = new WeakMap<object, number>();
export function trackRun<T>(fn: () => Promise<T>): Promise<T> {
  const token = holding.getStore();
  if (!token) return fn();
  runsOf.set(token, (runsOf.get(token) ?? 0) + 1);
  return fn().finally(() => runsOf.set(token, (runsOf.get(token) ?? 1) - 1));
}
export function siblingRuns(): boolean {
  const token = holding.getStore();
  return token !== undefined && (runsOf.get(token) ?? 0) > 1;
}

/** 3.13.2: how a run gives its place back early (see releaseStateLockDuring). */
const releaseOf = new WeakMap<object, () => void>();

/** Queue for the lock; resolves once `token` holds it. The chain moves on when
 *  `release` is called, or when the watchdog fires, whichever is first. */
function acquire(token: object): { held: Promise<void>; release: () => void } {
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  const held = chain.then(() => { current = token; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watchdog = new Promise<void>((resolve) => {
    const start = () => {
      timer = setTimeout(() => {
        if (current === token) current = undefined;
        console.error(`[shared-state] a request held the state lock for over ${lockMaxMs()} ms; releasing it so other requests can proceed`);
        resolve();
      }, lockMaxMs());
      // Never keep the process alive just for the watchdog.
      (timer as { unref?: () => void }).unref?.();
    };
    // Start timing only once this run actually holds the lock.
    held.then(start, start);
  });
  chain = Promise.race([released, watchdog]).finally(() => clearTimeout(timer));
  return {
    held,
    release: () => {
      if (current === token) current = undefined;
      release();
    },
  };
}

export function withStateLock<T>(fn: () => Promise<T>): Promise<T> {
  // Re-entrant: a nested call (there are none today, but a future one composing
  // withSharedState inside itself must not deadlock against its own queue).
  if (holding.getStore() && isStateLockHeld()) return fn();

  const token = {};
  const slot = acquire(token);
  releaseOf.set(token, slot.release);
  // The chain advances when `run` settles (either way: a rejection must not
  // block everyone after it) — or when the watchdog fires, whichever is first.
  return slot.held.then(() => holding.run(token, fn)).finally(() => releaseOf.get(token)?.());
}

/**
 * 3.13.2 (scan 2026-12-25): give the lock up while `wait` runs, then queue for
 * it again. For waits on a person (an approval page, a secure page) that must
 * not stall every other request on this instance. Outside a held lock it just
 * runs `wait`. The caller must not be in the middle of changing shared state:
 * other requests run, and may reload it, meanwhile (see outsideStateLock in
 * lib/shared-state, which saves before and reloads after).
 */
export async function releaseStateLockDuring<T>(wait: () => Promise<T>): Promise<T> {
  const token = holding.getStore();
  if (!token || token !== current) return wait();
  releaseOf.get(token)?.();
  try {
    return await wait();
  } finally {
    const slot = acquire(token);
    releaseOf.set(token, slot.release);
    await slot.held;
  }
}
