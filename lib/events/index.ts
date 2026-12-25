// Server event log (NavWebMcp 2.9.0). Importing this module from a server entry
// point installs it for execute() via ./port.ts, with the sources in ./sources.ts.
//
// With REDIS_URL, each event type's log is a Redis stream, so every instance
// appends to and reads from the same log: the stream id is the cursor position,
// and XADD trims entries older than the retention as it goes. Without Redis, or
// while it is down, the per-process log in ./port.ts is used: the same fail-open
// trade-off as the rest of shared state.
import { getRedis } from "@/lib/shared-state/redis";
import { EVENT_SOURCES } from "./sources";
import { drainForTypes } from "./webhooks/deliver";
import { inBackground } from "./webhooks/background";
import { wakeStreams } from "./wake";
import {
  comparePos, eventsMaxPerType, eventsRetentionMs, installEvents, memoryEventLog,
  type EventLog, type LogEntry, type StoredEvent,
} from "@navwebmcp/server";

export * from "@navwebmcp/server";

function streamKey(name: string): string {
  // Read at call time (not module load) so tests can namespace by VERCEL_ENV.
  return `webmcp:events:${process.env.VERCEL_ENV ?? "dev"}:${name}`;
}

/** Longest one events command waits on Redis before using memory. */
function redisTimeoutMs(): number {
  const n = Number(process.env.EVENTS_REDIS_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 500;
}

function timed<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`redis took over ${redisTimeoutMs()} ms`)), redisTimeoutMs());
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

function parse(raw: unknown): StoredEvent | null {
  if (typeof raw !== "string") return null;
  try {
    const e = JSON.parse(raw) as StoredEvent;
    return e && typeof e.eventId === "string" && typeof e.name === "string" && e.data && typeof e.data === "object" ? e : null;
  } catch {
    return null;
  }
}

function warn(what: string, err: unknown) {
  console.warn(`[events] redis ${what} failed, using the in-process log:`, (err as Error)?.message ?? err);
}

export const serverEventLog: EventLog = {
  async append(event) {
    await appendToLog(event);
    // 3.5.0: open push streams for this type on this instance read it now.
    wakeStreams(event.name);
    // 3.4.0: the webhook subscriptions to this type get their first attempt now,
    // after the response (lib/events/webhooks/deliver.ts).
    inBackground(() => drainForTypes([event.name]));
  },
  head: (name) => readers.head(name),
  trimmedUpTo: (name) => readers.trimmedUpTo!(name),
  read: (name, after, fromMs, count) => readers.read(name, after, fromMs, count),
};

async function appendToLog(event: StoredEvent): Promise<void> {
  {
    const r = await getRedis().catch(() => null);
    if (r) {
      const key = streamKey(event.name);
      try {
        await timed(
          r.multi()
            .xAdd(key, "*", { e: JSON.stringify(event) }, { TRIM: { strategy: "MINID", strategyModifier: "~", threshold: Date.now() - eventsRetentionMs() } })
            .pExpire(key, eventsRetentionMs())
            .exec()
        );
        // 3.11.4: the count limit, trimmed exactly, remembering the newest
        // position it removed, so a cursor before it is told it may have missed
        // events (a count trim used to go unreported).
        // 3.13.2 (Copilot review): in one script, and the watermark only ever
        // moves forward: a writer that read an older position can't overwrite
        // a newer one another instance already set.
        await timed(r.eval(TRIM_SCRIPT, { keys: [key, trimmedKey(event.name)], arguments: [String(eventsMaxPerType()), String(eventsRetentionMs())] }));
        return;
      } catch (err) {
        warn("append", err);
      }
    }
    await memoryEventLog.append(event);
  }
}

const trimmedKey = (name: string) => `${streamKey(name)}:trimmed`;

/** Trim the stream to ARGV[1] entries and raise the watermark (KEYS[2]) to the
 *  newest id removed, never lowering it. Ids compare as <ms>-<seq>. */
export const TRIM_SCRIPT = `
local over = redis.call('XLEN', KEYS[1]) - tonumber(ARGV[1])
if over <= 0 then return false end
local rows = redis.call('XRANGE', KEYS[1], '-', '+', 'COUNT', over)
if #rows == 0 then return false end
local last = rows[#rows][1]
local ms, seq = string.match(last, '^(%d+)-(%d+)$')
redis.call('XTRIM', KEYS[1], 'MINID', ms .. '-' .. (tonumber(seq) + 1))
local cur = redis.call('GET', KEYS[2])
local newer = true
if cur then
  local cms, cseq = string.match(cur, '^(%d+)-(%d+)$')
  if cms then
    local a, b = tonumber(ms), tonumber(cms)
    newer = a > b or (a == b and tonumber(seq) > tonumber(cseq))
  end
end
if newer then redis.call('SET', KEYS[2], last, 'PX', tonumber(ARGV[2])) end
return last
`;

const readers: Pick<EventLog, "head" | "read" | "trimmedUpTo"> = {
  async trimmedUpTo(name) {
    const r = await getRedis().catch(() => null);
    if (r) {
      try {
        const v = await timed(r.get(trimmedKey(name)));
        const mem = await memoryEventLog.trimmedUpTo!(name);
        return v && comparePos(v, mem) > 0 ? v : mem;
      } catch (err) {
        warn("trimmed", err);
      }
    }
    return memoryEventLog.trimmedUpTo!(name);
  },
  async head(name) {
    const r = await getRedis().catch(() => null);
    if (r) {
      try {
        const last = await timed(r.xRevRange(streamKey(name), "+", "-", { COUNT: 1 }));
        return last[0]?.id ?? "0-0";
      } catch (err) {
        warn("head", err);
      }
    }
    return memoryEventLog.head(name);
  },
  async read(name, after, fromMs, count) {
    const r = await getRedis().catch(() => null);
    if (r) {
      try {
        // Exclusive of `after`, unless the floor is later: then from the floor.
        const afterMs = Number(after.split("-")[0]);
        const start = fromMs > afterMs ? `${fromMs}-0` : `(${after}`;
        const rows = await timed(r.xRange(streamKey(name), start, "+", { COUNT: count }));
        const out: LogEntry[] = [];
        for (const row of rows) {
          const event = parse((row.message as Record<string, unknown>).e);
          if (event) out.push({ pos: row.id, event });
        }
        return out;
      } catch (err) {
        warn("read", err);
      }
    }
    return memoryEventLog.read(name, after, fromMs, count);
  },
};

installEvents({ log: serverEventLog, sources: EVENT_SOURCES });
