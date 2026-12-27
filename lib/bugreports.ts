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
/** 3.13.2 (scan 2026-12-25): the most places one reporter holds. Past it, a
 *  new report displaces that reporter's own oldest, even when there is room. */
export const MAX_REPORTS_PER_REPORTER = 10;
export const MAX_REPORT_BYTES = 512 * 1024;
const TTL_S = 90 * 24 * 60 * 60;

declare global {
  // eslint-disable-next-line no-var
  var __bugReports: BugReport[] | undefined;
}

/** Ids this instance kept in memory because Redis didn't take them. */
const localOnly = (): Set<string> => ((globalThis as unknown as { __bugReportsLocalOnly?: Set<string> }).__bugReportsLocalOnly ??= new Set());

/** In-process fallback (no Redis, or while it is down), newest first. */
function memory(): BugReport[] {
  return (globalThis.__bugReports ??= []);
}

// The Redis side is installed by the server (lib/bugreport/server.ts): this
// module is also bundled into the browser with the operation registry, which
// must not pull in a Redis client.
interface BugReportRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, opts: { EX: number }): Promise<unknown>;
  mGet(keys: string[]): Promise<(string | null)[]>;
  lRange(key: string, from: number, to: number): Promise<string[]>;
  eval(script: string, opts: { keys: string[]; arguments: string[] }): Promise<unknown>;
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
/** 3.13.2: who reported each indexed report, for the atomic insert. */
const ownersKey = () => backend()!.key("bugreports:owners");
/** 3.13.2: each report's uploaded attachments, one hash field per kind, so
 *  parallel uploads (even on different instances) never overwrite each other. */
const attKey = (id: string) => backend()!.key(`bugreport:${id}:att`);

type AttachmentMeta = BugReport["attachments"][number];

/** The report as stored, with its uploaded attachments' entries merged in. */
function withAttachments(report: BugReport, fields: Record<string, string> | null | undefined): BugReport {
  const metas = Object.values(fields ?? {}).flatMap((v) => { try { return [JSON.parse(v) as AttachmentMeta]; } catch { return []; } });
  if (!metas.length) return report;
  const kinds = new Set(metas.map((m) => m.kind));
  return { ...report, attachments: [...report.attachments.filter((a) => !kinds.has(a.kind)), ...metas] };
}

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
      const m = r.multi();
      for (const id of ids) m.hGetAll(attKey(id));
      const atts = (await m.exec()) as unknown as (Record<string, string> | null)[];
      return raw.flatMap((v, i) => (v ? [withAttachments(JSON.parse(v) as BugReport, atts[i])] : []));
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
      const [raw, atts] = (await r.multi().get(reportKey(id)).hGetAll(attKey(id)).exec()) as unknown as [string | null, Record<string, string> | null];
      // PR 7 review: Redis answered, so its answer stands; a copy this
      // instance still holds (a report displaced or expired there) isn't one.
      if (raw) return withAttachments(JSON.parse(raw) as BugReport, atts);
      // Only one this instance stored when Redis couldn't take it is still ours.
      return localOnly().has(id) ? memory().find((x) => x.id === id) : undefined;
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

/** 3.13.2: record one uploaded attachment, atomically: a hash field per kind
 *  on Redis, the in-process copy otherwise. */
/** PR 7 review: the entry only while the report exists and isn't finalized,
 *  checked and written in one script. Returns { 1 } written, { 0 } refused. */
const ADD_ATTACHMENT = `
local s = redis.call('GET', KEYS[1])
if not s then return 0 end
if cjson.decode(s)['finalized'] == true then return 0 end
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[3]))
return 1
`;

/** 3.13.2: record one uploaded attachment, atomically: a hash field per kind
 *  on Redis, the in-process copy otherwise. False when the report is gone or
 *  already finalized (PR 7 review): the upload is then refused, not added. */
export async function addBugAttachment(reportId: string, meta: AttachmentMeta): Promise<boolean> {
  const r = await redis();
  if (r) {
    try {
      const ok = Number(await r.eval(ADD_ATTACHMENT, { keys: [reportKey(reportId), attKey(reportId)], arguments: [meta.kind, JSON.stringify(meta), String(TTL_S)] })) === 1;
      const own = memory().find((x) => x.id === reportId);
      if (ok && own) own.attachments = [...own.attachments.filter((a) => a.kind !== meta.kind), meta];
      // A report only this instance holds (Redis didn't take it) takes its entry here.
      if (ok || !localOnly().has(reportId)) return ok;
    } catch (err) {
      console.warn("[bugreports] attachment entry write failed, kept in-process:", err);
    }
  }
  const own = memory().find((x) => x.id === reportId);
  if (!own || own.finalized) return false;
  own.attachments = [...own.attachments.filter((a) => a.kind !== meta.kind), meta];
  return true;
}

/** Remove one report (an admin). Returns whether it was there. */
export async function deleteBugReport(id: string): Promise<boolean> {
  const mem = memory();
  const i = mem.findIndex((x) => x.id === id);
  if (i >= 0) mem.splice(i, 1);
  localOnly().delete(id);
  const r = await redis();
  if (!r) return i >= 0;
  try {
    const [removed] = (await r.multi().lRem(indexKey(), 0, id).del(reportKey(id)).del(attKey(id)).hDel(ownersKey(), id).exec()) as unknown as [number, number];
    return removed > 0 || i >= 0;
  } catch (err) {
    console.warn("[bugreports] delete failed:", err);
    return i >= 0;
  }
}

/** 3.13.2 (scan 2026-12-25): the decision and the insert as one atomic step
 *  across instances. Only the reporter's own reports are ever displaced: past
 *  their share, or when the store is full; with none to displace in a full
 *  store, the insert is refused. Returns { 1, displaced ids… } or { 0 }. */
// Reads each indexed report's key (ARGV[7] .. id), keys not listed in KEYS:
// fine on a single Redis (this app's deployment), not on Redis Cluster.
const INSERT = `
local all = redis.call('LRANGE', KEYS[1], 0, -1)
local ids = {}
local own = {}
for _, id in ipairs(all) do
  local s = redis.call('GET', ARGV[7] .. id)
  if not s then
    -- PR 7 review: a report that expired holds no place.
    redis.call('LREM', KEYS[1], 0, id)
    redis.call('HDEL', KEYS[2], id)
  else
    local owner = redis.call('HGET', KEYS[2], id)
    if not owner then
      -- PR 7 review: a report from before 3.13.2 has no owner entry yet.
      local ok, rep = pcall(cjson.decode, s)
      if ok and type(rep) == 'table' and type(rep['reporter']) == 'table' then owner = rep['reporter']['userId'] end
      if owner then redis.call('HSET', KEYS[2], id, owner) end
    end
    table.insert(ids, id)
    if owner == ARGV[2] then table.insert(own, id) end
  end
end
local total = #ids
local removed = {}
local function drop(id)
  redis.call('LREM', KEYS[1], 0, id)
  redis.call('HDEL', KEYS[2], id)
  table.insert(removed, id)
  total = total - 1
end
while #own >= tonumber(ARGV[6]) do drop(table.remove(own)) end
if total >= tonumber(ARGV[5]) then
  if #own == 0 then return {0} end
  drop(table.remove(own))
end
redis.call('SET', KEYS[3], ARGV[3], 'EX', tonumber(ARGV[4]))
redis.call('LPUSH', KEYS[1], ARGV[1])
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[4]))
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[4]))
local out = {1}
for _, id in ipairs(removed) do table.insert(out, id) end
return out
`;

const FULL = "The bug report store is full; an admin needs to close some reports first.";

/** Add newest first. Returns the reports it displaced (the reporter's own
 *  oldest), whose data and attachments are removed too. Throws
 *  BugReportRefused when the report is too large, or the store is full of
 *  other people's. */
export async function addBugReport(report: BugReport): Promise<BugReport[]> {
  const size = jsonSize(report, MAX_REPORT_BYTES + 1);
  if (size > MAX_REPORT_BYTES) throw new BugReportRefused(413, `A bug report may be at most ${MAX_REPORT_BYTES} bytes as stored.`);
  const r = await redis();
  if (r) {
    try {
      const out = (await r.eval(INSERT, {
        keys: [indexKey(), ownersKey(), reportKey(report.id)],
        arguments: [report.id, report.reporter.userId, JSON.stringify(report), String(TTL_S), String(MAX_BUG_REPORTS), String(MAX_REPORTS_PER_REPORTER), reportKey("")],
      })) as unknown as (number | string)[];
      if (Number(out[0]) !== 1) throw new BugReportRefused(429, FULL);
      const displaced = out.slice(1).map(String);
      const gone: BugReport[] = [];
      for (const id of displaced) {
        gone.push({ id } as BugReport);
        await r.multi().del(reportKey(id)).del(attKey(id)).exec().catch(() => undefined);
      }
      // PR 7 review: what Redis displaced leaves this instance's copy too.
      const mem = memory();
      for (const id of displaced) { const i = mem.findIndex((x) => x.id === id); if (i >= 0) mem.splice(i, 1); localOnly().delete(id); }
      mem.unshift(report);
      if (mem.length > MAX_BUG_REPORTS) for (const x of mem.splice(MAX_BUG_REPORTS)) localOnly().delete(x.id);
      return gone;
    } catch (err) {
      if (err instanceof BugReportRefused) throw err;
      console.warn("[bugreports] write failed, kept in-process:", err);
    }
  }
  // In process: the same rules, and this instance is the only writer.
  const mem = memory();
  const own = mem.filter((x) => x.reporter.userId === report.reporter.userId);
  const displaced: BugReport[] = [];
  const drop = (x: BugReport) => {
    mem.splice(mem.indexOf(x), 1);
    own.splice(own.indexOf(x), 1);
    displaced.push(x);
  };
  if (mem.length >= MAX_BUG_REPORTS && own.length === 0) throw new BugReportRefused(429, FULL);
  while (own.length >= MAX_REPORTS_PER_REPORTER) drop(own[own.length - 1]);
  if (mem.length >= MAX_BUG_REPORTS) drop(own[own.length - 1]);
  mem.unshift(report);
  // PR 8 review: with REDIS_URL set, every report accepted here (Redis threw,
  // or couldn't be reached at all) is one Redis doesn't have: remembered as
  // this instance's, and forgotten again with the report.
  for (const x of displaced) localOnly().delete(x.id);
  if (process.env.REDIS_URL) localOnly().add(report.id);
  return displaced;
}
