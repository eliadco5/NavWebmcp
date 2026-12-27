// A small in-memory Redis for unit tests of the 2026-12-25 scan fixes
// (docs/plans/security-remediation-2.md). Values are stored as strings, so
// every read is a copy, like a real Redis: two callers that read, change and
// write back really do race. Each command yields to the event loop first.
//
// Modes: "up"; "down" (getRedis() answers null); "failing" (every command
// rejects). Lua scripts (eval) run through `scripts`: a test registers a JS
// stand-in keyed by a substring of the script, and the real script is covered
// by tests/integration/redis-live.test.ts against a real Redis.
//
// Use: vi.mock('@/lib/shared-state/redis', () => fakeRedisModule(fake)) with
// `const fake = vi.hoisted(() => newFakeRedis())` — see the scan2 tests.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

export interface FakeRedis {
  mode: "up" | "down" | "failing";
  strings: Map<string, string>;
  hashes: Map<string, Map<string, string>>;
  lists: Map<string, string[]>;
  sets: Map<string, Set<string>>;
  ttl: Map<string, number>;
  scripts: { match: string; run: (keys: string[], args: string[], r: FakeRedis) => unknown }[];
  calls: string[];
  /** Called on each getRedis(); return "down" to answer null that once. */
  onGetRedis?: () => "down" | undefined;
  client: Any;
  reset(): void;
}

export function newFakeRedis(): FakeRedis {
  const r = {
    mode: "down",
    strings: new Map(),
    hashes: new Map(),
    lists: new Map(),
    sets: new Map(),
    ttl: new Map(),
    scripts: [],
    calls: [],
  } as unknown as FakeRedis;
  const tick = () => new Promise<void>((res) => setTimeout(res, 0));
  const gate = async <T>(name: string, f: () => T): Promise<T> => {
    await tick();
    r.calls.push(name);
    if (r.mode === "failing") throw new Error("redis failing (test)");
    return f();
  };
  const h = (k: string) => { if (!r.hashes.has(k)) r.hashes.set(k, new Map()); return r.hashes.get(k)!; };
  const l = (k: string) => { if (!r.lists.has(k)) r.lists.set(k, []); return r.lists.get(k)!; };
  const s = (k: string) => { if (!r.sets.has(k)) r.sets.set(k, new Set()); return r.sets.get(k)!; };
  const delKey = (k: string) => {
    const had = r.strings.delete(k) || r.hashes.delete(k) || r.lists.delete(k) || r.sets.delete(k);
    r.ttl.delete(k);
    return had ? 1 : 0;
  };
  const ops = {
    get: (k: string) => r.strings.get(k) ?? null,
    set: (k: string, v: string, o?: { NX?: boolean; XX?: boolean; PX?: number; EX?: number }) => {
      if (o?.NX && r.strings.has(k)) return null;
      if (o?.XX && !r.strings.has(k)) return null;
      r.strings.set(k, String(v));
      if (o?.PX) r.ttl.set(k, o.PX); else if (o?.EX) r.ttl.set(k, o.EX * 1000);
      return "OK";
    },
    del: (k: string | string[]) => (Array.isArray(k) ? k : [k]).reduce((n, x) => n + delKey(x), 0),
    mGet: (ks: string[]) => ks.map((k) => r.strings.get(k) ?? null),
    incr: (k: string) => { const n = Number(r.strings.get(k) ?? 0) + 1; r.strings.set(k, String(n)); return n; },
    incrBy: (k: string, by: number) => { const n = Number(r.strings.get(k) ?? 0) + by; r.strings.set(k, String(n)); return n; },
    decr: (k: string) => { const n = Number(r.strings.get(k) ?? 0) - 1; r.strings.set(k, String(n)); return n; },
    pExpire: (k: string, ms: number) => { r.ttl.set(k, ms); return 1; },
    expire: (k: string, sec: number) => { r.ttl.set(k, sec * 1000); return 1; },
    pTTL: (k: string) => r.ttl.get(k) ?? -1,
    exists: (k: string) => (r.strings.has(k) || r.hashes.has(k) || r.lists.has(k) || r.sets.has(k) ? 1 : 0),
    hGet: (k: string, f: string) => r.hashes.get(k)?.get(f) ?? null,
    hSet: (k: string, f: string | Record<string, string>, v?: string) => {
      if (typeof f === "object") { for (const [a, b] of Object.entries(f)) h(k).set(a, String(b)); return Object.keys(f).length; }
      const had = h(k).has(f); h(k).set(f, String(v)); return had ? 0 : 1;
    },
    hSetNX: (k: string, f: string, v: string) => (h(k).has(f) ? 0 : (h(k).set(f, v), 1)),
    hGetAll: (k: string) => Object.fromEntries(r.hashes.get(k) ?? []),
    hDel: (k: string, f: string | string[]) => (Array.isArray(f) ? f : [f]).reduce((n, x) => n + (r.hashes.get(k)?.delete(x) ? 1 : 0), 0),
    hLen: (k: string) => r.hashes.get(k)?.size ?? 0,
    lPush: (k: string, v: string | string[]) => { for (const x of Array.isArray(v) ? v : [v]) l(k).unshift(x); return l(k).length; },
    rPush: (k: string, v: string | string[]) => { for (const x of Array.isArray(v) ? v : [v]) l(k).push(x); return l(k).length; },
    lRange: (k: string, a: number, b: number) => { const xs = r.lists.get(k) ?? []; return xs.slice(a, b < 0 ? xs.length + b + 1 : b + 1); },
    lTrim: (k: string, a: number, b: number) => { const xs = r.lists.get(k) ?? []; r.lists.set(k, xs.slice(a, b < 0 ? xs.length + b + 1 : b + 1)); return "OK"; },
    lRem: (k: string, _n: number, v: string) => { const xs = r.lists.get(k) ?? []; const out = xs.filter((x) => x !== v); r.lists.set(k, out); return xs.length - out.length; },
    lLen: (k: string) => r.lists.get(k)?.length ?? 0,
    sAdd: (k: string, v: string | string[]) => { let n = 0; for (const x of Array.isArray(v) ? v : [v]) if (!s(k).has(x)) { s(k).add(x); n++; } return n; },
    sMembers: (k: string) => [...(r.sets.get(k) ?? [])],
    sRem: (k: string, v: string | string[]) => (Array.isArray(v) ? v : [v]).reduce((n, x) => n + (r.sets.get(k)?.delete(x) ? 1 : 0), 0),
    sCard: (k: string) => r.sets.get(k)?.size ?? 0,
    eval: (script: string, o?: { keys?: string[]; arguments?: string[] }) => {
      const impl = r.scripts.find((x) => script.includes(x.match));
      if (!impl) throw new Error(`fake redis: no stand-in for script ${script.slice(0, 60)}…`);
      return impl.run(o?.keys ?? [], (o?.arguments ?? []).map(String), r);
    },
  };
  const client: Any = {};
  for (const [name, f] of Object.entries(ops)) client[name] = (...a: unknown[]) => gate(name, () => (f as Any)(...a));
  client.multi = () => {
    const queued: (() => unknown)[] = [];
    const m: Any = { exec: () => gate("exec", () => queued.map((q) => q())) };
    for (const [name, f] of Object.entries(ops)) m[name] = (...a: unknown[]) => { queued.push(() => (f as Any)(...a)); return m; };
    return m;
  };
  client.isOpen = true;
  r.client = client;
  r.reset = () => {
    r.mode = "down";
    r.strings.clear(); r.hashes.clear(); r.lists.clear(); r.sets.clear(); r.ttl.clear();
    r.scripts = []; r.calls = []; r.onGetRedis = undefined;
  };
  return r;
}

/** The '@/lib/shared-state/redis' module, backed by `fake`. */
export function fakeRedisModule(fake: FakeRedis) {
  return {
    getRedis: async () => (fake.onGetRedis?.() === "down" || fake.mode === "down" ? null : fake.client),
    isRedisDown: () => fake.mode === "down",
    resetRedisClientForTests: () => undefined,
  };
}
