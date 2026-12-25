import type { BugReport } from "@navwebmcp/bug-reporter/schema";
import { jsonSize } from "@navwebmcp/server";

// Bug reports (3.11.4, security P4): each in its own Redis key, with an index
// of ids newest first, like attachments. They used to be one shared-state
// section that every request loaded, so their number and size slowed every
// call. Only the bug-report routes and operations read them now.
//
// Bounded: at most MAX_BUG_REPORTS reports, each at most MAX_REPORT_BYTES as
// stored. When full, a new report displaces only its own reporter's oldest; a
// reporter with none is refused, so one person can't push out everyone else's.
export const MAX_BUG_REPORTS = 50;
export const MAX_REPORT_BYTES = 512 * 1024;
const TTL_S = 90 * 24 * 60 * 60;

declare global {
  // eslint-disable-next-line no-var
  var __bugReports: BugReport[] | undefined;
}

/** In-process fallback (no Redis, or while it is down), newest first. */
function memory(): BugReport[] {
  return (globalThis.__bugReports ??= []);
}

// The Redis side is installed by the server (lib/bugreport/server.ts): this
// module is also bundled into the browser with the operation registry, which
// must not pull in a Redis client.
interface BugReportRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, opts: { EX?: number; PX?: number; NX?: boolean }): Promise<unknown>;
  eval(script: string, opts: { keys: string[]; arguments: string[] }): Promise<unknown>;
  mGet(keys: string[]): Promise<(string | null)[]>;
  lRange(key: string, from: number, to: number): Promise<string[]>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  multi(): any;
}
interface BugReportBackend {
  redis(): Promise<BugReportRedis | null>;
  key(suffix: string): string;
  dropAttachments(id: string): Promise<void>;
}
declare global {
  // eslint-disable-next-line no-var
  var __bugReportBackend: BugReportBackend | undefined;
}
export function installBugReportBackend(b: BugReportBackend): void {
  globalThis.__bugReportBackend = b;
}
const backend = (): BugReportBackend | undefined => globalThis.__bugReportBackend;

const indexKey = () => backend()!.key("bugreports:index");
const reportKey = (id: string) => backend()!.key(`bugreport:${id}`);

async function redis(): Promise<BugReportRedis | null> {
  return (await backend()?.redis().catch(() => null)) ?? null;
}

/** Drop a report's attachments (the server's attachment store). */
export async function dropBugAttachments(id: string): Promise<void> {
  await backend()?.dropAttachments(id);
}

export class BugReportRefused extends Error {
  constructor(public status: 413 | 429, message: string) {
    super(message);
  }
}

/** Every stored report, newest first. */
export async function listStoredBugReports(): Promise<BugReport[]> {
  const r = await redis();
  if (r) {
    try {
      const ids = await r.lRange(indexKey(), 0, MAX_BUG_REPORTS - 1);
      if (!ids.length) return [];
      const raw = await r.mGet(ids.map(reportKey));
      return raw.flatMap((v) => (v ? [JSON.parse(v) as BugReport] : []));
    } catch (err) {
      console.warn("[bugreports] read failed, using in-process state:", err);
    }
  }
  return [...memory()];
}

export async function findBugReport(id: string): Promise<BugReport | undefined> {
  const r = await redis();
  if (r) {
    try {
      const raw = await r.get(reportKey(id));
      if (raw) return JSON.parse(raw) as BugReport;
    } catch (err) {
      console.warn("[bugreports] read failed, using in-process state:", err);
    }
  }
  return memory().find((x) => x.id === id);
}

/** Save changes to a stored report (sinks, attachments, status). */
export async function updateBugReport(report: BugReport): Promise<void> {
  const size = jsonSize(report, MAX_REPORT_BYTES + 1);
  if (size > MAX_REPORT_BYTES) throw new BugReportRefused(413, `A bug report may be at most ${MAX_REPORT_BYTES} bytes as stored.`);
  const mem = memory();
  const i = mem.findIndex((x) => x.id === report.id);
  if (i >= 0) mem[i] = report;
  const r = await redis();
  if (!r) return;
  try {
    await r.set(reportKey(report.id), JSON.stringify(report), { EX: TTL_S });
  } catch (err) {
    console.warn("[bugreports] write failed, kept in-process:", err);
  }
}

// 3.13.1: a per-report lock for read-modify-write updates (parallel attachment
// uploads each add their entry to the report). In-process queue first, then a
// Redis SET NX lease across instances. Held only for the get/update, never while
// a request body is read. If Redis is down it degrades to the in-process queue.
const LOCK_TTL_MS = 10_000;
const LOCK_WAIT_MS = 8_000;
const UNLOCK = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
declare global {
  // eslint-disable-next-line no-var
  var __bugReportLocks: Map<string, Promise<unknown>> | undefined;
}

export async function withBugReportLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis.__bugReportLocks ??= new Map());
  const prev = locks.get(id) ?? Promise.resolve();
  const run = prev.then(() => withRedisLease(id, fn), () => withRedisLease(id, fn));
  const tail = run.then(() => undefined, () => undefined);
  locks.set(id, tail);
  void tail.then(() => { if (locks.get(id) === tail) locks.delete(id); });
  return run;
}

async function withRedisLease<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const r = await redis();
  if (!r) return fn();
  const key = backend()!.key(`bugreport-lock:${id}`);
  const owner = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let held = false;
  try {
    for (let delay = 20; ; delay = Math.min(delay * 2, 250)) {
      held = (await r.set(key, owner, { NX: true, PX: LOCK_TTL_MS })) === "OK";
      if (held || Date.now() >= deadline) break;
      await new Promise((res) => setTimeout(res, delay));
    }
  } catch (err) {
    console.warn("[bugreports] lock unavailable, using in-process order:", err);
  }
  try {
    return await fn();
  } finally {
    if (held) await r.eval(UNLOCK, { keys: [key], arguments: [owner] }).catch(() => undefined);
  }
}

/** Remove one report (an admin). Returns whether it was there. */
export async function deleteBugReport(id: string): Promise<boolean> {
  const mem = memory();
  const i = mem.findIndex((x) => x.id === id);
  if (i >= 0) mem.splice(i, 1);
  const r = await redis();
  if (!r) return i >= 0;
  try {
    const [removed] = (await r.multi().lRem(indexKey(), 0, id).del(reportKey(id)).exec()) as unknown as [number, number];
    return removed > 0 || i >= 0;
  } catch (err) {
    console.warn("[bugreports] delete failed:", err);
    return i >= 0;
  }
}

/** Add newest first. Returns the reports it displaced (the reporter's own
 *  oldest), whose attachments the caller then drops. Throws BugReportRefused
 *  when the report is too large, or the store is full of other people's. */
export async function addBugReport(report: BugReport): Promise<BugReport[]> {
  const size = jsonSize(report, MAX_REPORT_BYTES + 1);
  if (size > MAX_REPORT_BYTES) throw new BugReportRefused(413, `A bug report may be at most ${MAX_REPORT_BYTES} bytes as stored.`);
  const all = await listStoredBugReports();
  const displaced: BugReport[] = [];
  if (all.length >= MAX_BUG_REPORTS) {
    const own = all.filter((x) => x.reporter.userId === report.reporter.userId);
    const oldest = own[own.length - 1];
    if (!oldest) throw new BugReportRefused(429, "The bug report store is full; an admin needs to close some reports first.");
    displaced.push(oldest);
    await deleteBugReport(oldest.id);
  }
  memory().unshift(report);
  if (memory().length > MAX_BUG_REPORTS) memory().splice(MAX_BUG_REPORTS);
  const r = await redis();
  if (r) {
    try {
      await r.multi()
        .set(reportKey(report.id), JSON.stringify(report), { EX: TTL_S })
        .lPush(indexKey(), report.id)
        .lTrim(indexKey(), 0, MAX_BUG_REPORTS - 1)
        .expire(indexKey(), TTL_S)
        .exec();
    } catch (err) {
      console.warn("[bugreports] write failed, kept in-process:", err);
    }
  }
  return displaced;
}
