// The SOC2 audit trail: append-only, hash-chained, retained for
// AUDIT_RETENTION_DAYS (default 365).
//
// Storage is a Redis Stream whose entry ids are the chain sequence numbers
// ("<seq>-0"), plus a head key holding "<seq>:<hash>" of the latest event.
// Appends are compare-and-set in one Lua script: write only if the head is
// still what this instance linked against, otherwise re-link and retry. Two
// serverless instances appending at once therefore can't fork the chain.
//
// It is NOT a lib/shared-state descriptor: that machinery snapshots whole
// blobs with last-write-wins and a 24h TTL, which is exactly what an audit
// trail must not do. Without REDIS_URL (local dev, tests) it keeps the same
// chain in memory, and reports itself as non-durable.
import { getRedis } from "@/lib/shared-state/redis";
import { bodyOf, computeHash, link, markerMac, type ChainVerification } from "./chain";
import type { AuditCategory, AuditEvent, AuditEventBody, AuditOutcome } from "./types";

const NAMESPACE = process.env.VERCEL_ENV ?? "dev";
const STREAM_KEY = `webmcp:audit:${NAMESPACE}:v1`;
const HEAD_KEY = `${STREAM_KEY}:head`;
/** 3.13.1 (security P10): the highest seq ever appended (only rises), and the
 *  seq below which a recorded retention trim removed events, both signed. */
const HWM_KEY = `${STREAM_KEY}:hwm`;
const FLOOR_KEY = `${STREAM_KEY}:floor`;
/** 3.13.1: contention between healthy instances is retried with backoff, far
 *  past what realistic concurrency reaches, before it's treated as a failure. */
const MAX_CAS_RETRIES = 60;

export function retentionDays(): number {
  const n = Number(process.env.AUDIT_RETENTION_DAYS);
  return Number.isFinite(n) && n > 0 ? n : 365;
}

/** `raw` is the stored form (what a compare-and-set compares); `signed`
 *  whether it carried a MAC (3.13.1), `valid` whether that MAC checks out. */
interface Head { seq: number; hash: string; raw?: string; signed?: boolean; valid?: boolean }
const EMPTY: Head = { seq: 0, hash: "" };

/** 3.13.1 (security P10): "<seq>:<hash>:<mac>", the MAC over both. */
function encodeHead(h: Head): string {
  return h.seq === 0 ? "" : `${h.seq}:${h.hash}:${markerMac("head", h.seq, h.hash)}`;
}
function decodeHead(raw: string | null | undefined): Head {
  if (!raw) return EMPTY;
  const [seq, hash, mac] = raw.split(":");
  const h: Head = { seq: Number(seq), hash: hash ?? "", raw };
  if (mac === undefined) return { ...h, signed: false, valid: false }; // before 3.13.1
  return { ...h, signed: true, valid: mac === markerMac("head", h.seq, h.hash) };
}
const rawOf = (h: Head) => h.raw ?? encodeHead(h);

/** A signed seq marker: "<seq>:<mac>". */
const encodeMark = (kind: string, seq: number) => `${seq}:${markerMac(kind, seq)}`;
function decodeMark(kind: string, raw: string | null | undefined): number | null {
  if (!raw) return null;
  const [seq, mac] = raw.split(":");
  const n = Number(seq);
  return Number.isFinite(n) && mac === markerMac(kind, n) ? n : -1;
}

// ── Backends ─────────────────────────────────────────────────────────────────

interface Backend {
  durable: boolean;
  head(): Promise<Head>;
  /** Append iff the head is still `expected`. Returns the current head if not. */
  casAppend(expected: Head, event: AuditEvent): Promise<{ ok: true } | { ok: false; head: Head }>;
  /** Events with fromSeq <= seq <= toSeq, oldest first (or newest first when reverse). */
  range(fromSeq: number, toSeq: number, count: number, reverse: boolean): Promise<AuditEvent[]>;
  /** Drop every event with seq < minSeq. Returns how many were dropped. */
  trimBelow(minSeq: number): Promise<number>;
  /** 3.13.1: the signed high-water mark and retention floor (null: none; -1: bad signature). */
  highWater(): Promise<number | null>;
  floor(): Promise<number | null>;
  setFloor(seq: number): Promise<void>;
}

declare global {
  // eslint-disable-next-line no-var
  var __auditStore: { events: AuditEvent[]; head: Head; appendsSinceTrim: number; hwm?: string; floor?: string } | undefined;
  // eslint-disable-next-line no-var
  var __auditPending: AuditEventBody[] | undefined;
  // eslint-disable-next-line no-var
  var __auditSeen: number | undefined;
}

function mem() {
  return (globalThis.__auditStore ??= { events: [], head: EMPTY, appendsSinceTrim: 0 });
}

/** 3.13.1: events the durable trail doesn't have yet (Redis was down), in order. */
function pending(): AuditEventBody[] {
  return (globalThis.__auditPending ??= []);
}
const MAX_PENDING = 10_000;

export function undeliveredAuditEvents(): number {
  return globalThis.__auditPending?.length ?? 0;
}

const memoryBackend: Backend = {
  durable: false,
  async head() {
    return mem().head;
  },
  async casAppend(expected, event) {
    const m = mem();
    if (rawOf(m.head) !== rawOf(expected)) return { ok: false, head: m.head };
    m.events.push(event);
    m.head = decodeHead(encodeHead({ seq: event.seq, hash: event.hash }));
    const hw = decodeMark("hwm", m.hwm) ?? 0;
    if (event.seq > hw) m.hwm = encodeMark("hwm", event.seq);
    return { ok: true };
  },
  async highWater() {
    return decodeMark("hwm", mem().hwm);
  },
  async floor() {
    return decodeMark("floor", mem().floor);
  },
  async setFloor(seq) {
    mem().floor = encodeMark("floor", seq);
  },
  async range(fromSeq, toSeq, count, reverse) {
    const inRange = mem().events.filter((e) => e.seq >= fromSeq && e.seq <= toSeq);
    return (reverse ? inRange.reverse() : inRange).slice(0, count);
  },
  async trimBelow(minSeq) {
    const m = mem();
    const before = m.events.length;
    m.events = m.events.filter((e) => e.seq >= minSeq);
    return before - m.events.length;
  },
};

const CAS_APPEND = `
local head = redis.call('GET', KEYS[2])
if not head then head = '' end
if head ~= ARGV[1] then return head end
redis.call('XADD', KEYS[1], ARGV[3] .. '-0', 'e', ARGV[4])
redis.call('SET', KEYS[2], ARGV[2])
local hw = redis.call('GET', KEYS[3])
local hwSeq = 0
if hw then hwSeq = tonumber(string.match(hw, '^(%d+)')) or 0 end
if tonumber(ARGV[3]) > hwSeq then redis.call('SET', KEYS[3], ARGV[5]) end
return 'OK'
`;

type RedisClient = NonNullable<Awaited<ReturnType<typeof getRedis>>>;

function redisBackend(redis: RedisClient): Backend {
  const parseEntries = (entries: { id: string; message: Record<string, string> }[]) =>
    entries.map((x) => JSON.parse(x.message.e) as AuditEvent);
  return {
    durable: true,
    async head() {
      return decodeHead(await redis.get(HEAD_KEY));
    },
    async casAppend(expected, event) {
      const res = await redis.eval(CAS_APPEND, {
        keys: [STREAM_KEY, HEAD_KEY, HWM_KEY],
        arguments: [rawOf(expected), encodeHead({ seq: event.seq, hash: event.hash }), String(event.seq), JSON.stringify(event), encodeMark("hwm", event.seq)],
      });
      return res === "OK" ? { ok: true } : { ok: false, head: decodeHead(String(res ?? "")) };
    },
    async range(fromSeq, toSeq, count, reverse) {
      const from = `${Math.max(fromSeq, 0)}-0`;
      const to = `${toSeq}-0`;
      const entries = reverse
        ? await redis.xRevRange(STREAM_KEY, to, from, { COUNT: count })
        : await redis.xRange(STREAM_KEY, from, to, { COUNT: count });
      return parseEntries(entries as { id: string; message: Record<string, string> }[]);
    },
    async trimBelow(minSeq) {
      return Number(await redis.xTrim(STREAM_KEY, "MINID", `${minSeq}-0`));
    },
    async highWater() {
      return decodeMark("hwm", await redis.get(HWM_KEY));
    },
    async floor() {
      return decodeMark("floor", await redis.get(FLOOR_KEY));
    },
    async setFloor(seq) {
      await redis.set(FLOOR_KEY, encodeMark("floor", seq));
    },
  };
}

/** Which store is live right now. Redis when configured and reachable. */
async function backend(): Promise<Backend> {
  const redis = await getRedis().catch(() => null);
  return redis ? redisBackend(redis) : memoryBackend;
}

export async function isDurable(): Promise<boolean> {
  return (await backend()).durable;
}

// ── Append ───────────────────────────────────────────────────────────────────

// Serialise appends within an instance: cheaper than losing CAS races to ourselves.
let tail: Promise<unknown> = Promise.resolve();

async function appendTo(b: Backend, body: AuditEventBody): Promise<AuditEvent> {
  let head = await b.head();
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const event = link(body, head);
    const res = await b.casAppend(head, event);
    if (res.ok) {
      globalThis.__auditSeen = Math.max(globalThis.__auditSeen ?? 0, event.seq);
      return event;
    }
    head = res.head; // another instance appended first: re-link on top of it
    // 3.13.1: back off, with jitter, so racing instances spread out.
    await new Promise((r) => setTimeout(r, Math.random() * Math.min(100, 2 ** Math.min(attempt, 7))));
  }
  throw new Error("audit append: too much contention");
}

/**
 * Append one event. Never throws: an audit write failing must not fail the
 * business operation that's already happened. If the durable store is down,
 * the event is kept in memory and an error is logged (the management health
 * check reports non-durable mode).
 */
export function appendAuditEvent(body: AuditEventBody): Promise<AuditEvent | null> {
  const run = tail.then(async () => {
    const b = await backend();
    try {
      // 3.13.1 (security P10): what the durable trail missed goes first, in order.
      if (b.durable) {
        const queue = pending();
        while (queue.length) {
          await appendTo(b, queue[0]);
          queue.shift();
        }
      }
      const event = await appendTo(b, body);
      maybeEnforceRetention(b);
      return event;
    } catch (err) {
      console.error("[audit] durable append failed, keeping event in memory:", err);
      if (b === memoryBackend) return null;
      // Kept for the durable trail (written once it can be), and in memory meanwhile.
      const queue = pending();
      if (!queue.includes(body)) queue.push(body);
      if (queue.length > MAX_PENDING) queue.splice(0, queue.length - MAX_PENDING);
      try {
        return await appendTo(memoryBackend, body);
      } catch {
        return null;
      }
    }
  });
  tail = run.catch(() => undefined);
  return run;
}

// ── Retention ────────────────────────────────────────────────────────────────

const TRIM_EVERY = 500;

function maybeEnforceRetention(b: Backend) {
  const m = mem();
  if (++m.appendsSinceTrim < TRIM_EVERY) return;
  m.appendsSinceTrim = 0;
  void enforceRetentionOn(b)
    .then(({ trimmed, oldestSeq, gap }) => {
      if (gap) console.error("[audit] retention pass: the oldest stored event is above the signed floor (events removed without authority); nothing trimmed");
      // Removing audit history is itself an auditable act.
      if (trimmed > 0) {
        return appendAuditEvent({
          v: 1,
          id: crypto.randomUUID(),
          ts: new Date().toISOString(),
          category: "admin",
          action: "audit.retention_trim",
          outcome: "success",
          actor: { type: "system", userId: "system", role: "admin", assurance: "verified" },
          channel: "internal",
          output: { trimmed, oldestSeq, retentionDays: retentionDays() },
        });
      }
    })
    .catch((err) => console.warn("[audit] retention pass failed:", err));
}

/** Remove events older than the retention window. Returns how many went.
 *  3.13.2 (scan 2026-12-25): the signed floor rises only past events this pass
 *  read, verified as one chain from the previous floor, and found expired. If
 *  the oldest stored event is already above the previous floor (something was
 *  removed without authority), nothing is trimmed, the floor stays, and the
 *  gap is reported, so verification keeps saying prefix_missing. */
async function enforceRetentionOn(b: Backend, now = Date.now()): Promise<{ trimmed: number; oldestSeq?: number; gap?: boolean }> {
  const cutoff = now - retentionDays() * 24 * 60 * 60 * 1000;
  const head = await b.head();
  if (head.seq === 0) return { trimmed: 0 };
  const floor = await b.floor();
  if (floor === -1) return { trimmed: 0, gap: true };
  const start = floor ?? 1;
  let prev: AuditEvent | undefined;
  let firstKeep: number | undefined;
  let broken = false;
  let from = 0;
  scan: while (from <= head.seq) {
    const page = await b.range(from, head.seq, 500, false);
    if (page.length === 0) break;
    for (const e of page) {
      if (!prev && e.seq !== start) return { trimmed: 0, gap: true };
      const linked = !prev || (e.seq === prev.seq + 1 && e.prevHash === prev.hash);
      // PR 7 review: a broken link or a bad hash is never trimmed over. The pass
      // stops at the last event it verified, keeps it as the floor, and reports
      // the break, so verification still finds it.
      if (!linked || computeHash(e.prevHash, e.seq, bodyOf(e)) !== e.hash) {
        broken = true;
        break scan;
      }
      if (Date.parse(e.ts) >= cutoff) {
        firstKeep = e.seq;
        break scan;
      }
      prev = e;
    }
    from = page[page.length - 1].seq + 1;
  }
  // Everything is expired: keep the newest event so the chain keeps an anchor.
  // At a break: keep the last verified event, so the break stays in the trail.
  const minSeq = broken ? (prev ? prev.seq : start) : firstKeep ?? (prev ? prev.seq : start);
  if (minSeq <= start) return { trimmed: 0, oldestSeq: start, ...(broken && { gap: true }) };
  const trimmed = await b.trimBelow(minSeq);
  await b.setFloor(minSeq);
  return { trimmed, oldestSeq: minSeq, ...(broken && { gap: true }) };
}

export async function enforceRetention(now = Date.now()) {
  return enforceRetentionOn(await backend(), now);
}

// ── Read ─────────────────────────────────────────────────────────────────────

export interface AuditQuery {
  userId?: string;
  actorType?: "human" | "agent" | "system";
  channel?: string;
  category?: AuditCategory;
  action?: string;
  outcome?: AuditOutcome;
  targetType?: string;
  targetId?: string;
  clientId?: string;
  sessionId?: string;
  requestId?: string;
  since?: string;
  until?: string;
  /** Page backwards from just below this seq (cursor). */
  beforeSeq?: number;
  limit?: number;
  /** 3.11.4: only events this caller may see count: they fill the page and the
   *  cursor points at one of them, so hidden events change nothing in the answer. */
  visible?: (e: AuditEvent) => boolean;
}

function matches(e: AuditEvent, q: AuditQuery): boolean {
  return (
    (!q.visible || q.visible(e)) &&
    (!q.userId || e.actor.userId === q.userId) &&
    (!q.actorType || e.actor.type === q.actorType) &&
    (!q.channel || e.channel === q.channel) &&
    (!q.category || e.category === q.category) &&
    (!q.action || e.action === q.action) &&
    (!q.outcome || e.outcome === q.outcome) &&
    (!q.targetType || e.target?.type === q.targetType) &&
    (!q.targetId || e.target?.id === q.targetId) &&
    (!q.clientId || e.actor.agent?.clientId === q.clientId) &&
    (!q.sessionId || e.actor.sessionId === q.sessionId) &&
    (!q.requestId || e.requestId === q.requestId) &&
    (!q.since || e.ts >= q.since) &&
    (!q.until || e.ts <= q.until)
  );
}

const SCAN_PAGE = 500;
const SCAN_MAX = 20_000;

/** Newest first. `nextBeforeSeq` is the cursor for the next (older) page. */
export async function queryAudit(q: AuditQuery = {}): Promise<{ events: AuditEvent[]; nextBeforeSeq?: number }> {
  const b = await backend();
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 500);
  const head = await b.head();
  let to = Math.min(q.beforeSeq !== undefined ? q.beforeSeq - 1 : head.seq, head.seq);
  const out: AuditEvent[] = [];
  let scanned = 0;
  while (to >= 1 && out.length < limit && scanned < SCAN_MAX) {
    const page = await b.range(1, to, SCAN_PAGE, true);
    if (page.length === 0) break;
    for (const e of page) {
      scanned++;
      if (q.since && e.ts < q.since) return { events: out };
      if (matches(e, q)) {
        out.push(e);
        if (out.length === limit) return { events: out, nextBeforeSeq: e.seq };
      }
    }
    to = page[page.length - 1].seq - 1;
  }
  return { events: out, nextBeforeSeq: to >= 1 && scanned >= SCAN_MAX ? to + 1 : undefined };
}

/**
 * Verify the chain over [fromSeq, toSeq] (defaults: everything retained).
 * 3.13.1 (security P10): page by page in constant memory, stopping at
 * `budgetMs` with `resumeFrom` to continue; and the trail as a whole: a signed
 * head that matches the newest event and was never rolled back, no events
 * missing above the authorised retention floor, none missing at all.
 *
 * 3.13.2 (scan 2026-12-25): a step that stops early is never a verdict of
 * "intact": it answers ok: false, problem "incomplete", with resumeFrom. A
 * continuation (fromSeq > 0, to the end) proves continuity: its first event is
 * the one asked for and links to the event before it (the previous step's
 * last), and the trail-level checks (the head) run at the end of it too.
 */
export async function verifyAuditChain(
  fromSeq = 0,
  toSeq?: number,
  opts: { budgetMs?: number; maxEvents?: number } = {},
): Promise<ChainVerification & { durable: boolean }> {
  const b = await backend();
  const head = await b.head();
  const durable = b.durable;
  const undelivered = undeliveredAuditEvents();
  const base = { durable, ...(undelivered && { undelivered }) };
  const toEnd = toSeq === undefined;
  const fromStart = fromSeq === 0;
  const full = fromStart && toEnd;
  const fail = (problem: NonNullable<ChainVerification["problem"]>, checked = 0) => ({ ok: false, checked, problem, ...base });
  // The head: checked by every step that runs to the end of the trail.
  if (toEnd && head.seq > 0) {
    const hwm = await b.highWater();
    if (head.signed && !head.valid) return fail("head_mismatch");
    // Scan 2026-12-27 (S4, A4): every append since 3.13.1 writes a signed head
    // and the high-water mark together; an unsigned head is a replacement, and
    // a head above zero without its mark means the mark was removed (a
    // rollback: reported as one, which the published problem values cover).
    if (!head.signed) return fail("head_unsigned");
    if (hwm === null) return fail("head_rolled_back");
    if (hwm === -1) return fail("head_mismatch");
    if ((hwm !== null && head.seq < hwm) || head.seq < (globalThis.__auditSeen ?? 0)) return fail("head_rolled_back");
  }
  const end = Math.min(toSeq ?? head.seq, head.seq);
  const floor = fromStart ? await b.floor() : null;
  if (floor === -1) return fail("prefix_missing");
  // A continuation starts from the event before it: the previous step's last.
  let prev: AuditEvent | undefined;
  if (!fromStart) {
    if (fromSeq > head.seq + 1) return fail("events_missing");
    [prev] = await b.range(fromSeq - 1, fromSeq - 1, 1, false);
    if (!prev || prev.seq !== fromSeq - 1) return fail("events_missing");
  }
  const deadline = opts.budgetMs ? Date.now() + opts.budgetMs : Infinity;
  const maxEvents = opts.maxEvents ?? Infinity;
  let first: AuditEvent | undefined;
  let checked = 0;
  let from = fromSeq;
  const unfinished = () => ({ ok: false, checked, problem: "incomplete" as const, ...(first && { firstSeq: first.seq }), ...(prev && { lastSeq: prev.seq }), resumeFrom: from, ...base });
  while (from <= end) {
    if (Date.now() > deadline || checked >= maxEvents) return unfinished();
    const page = await b.range(from, end, Math.min(SCAN_PAGE, maxEvents - checked), false);
    if (page.length === 0) break;
    for (const e of page) {
      if (!first) {
        first = e;
        // Everything below the oldest retained event must have been trimmed with authority.
        if (full && e.seq > (floor ?? 1)) return fail("prefix_missing");
        // A continuation's first event is the one asked for.
        if (!fromStart && e.seq !== fromSeq) return { ok: false, checked, brokenAt: { seq: e.seq, id: e.id, reason: "seq_gap" as const }, ...base };
      }
      if (prev && e.seq !== prev.seq + 1) return { ok: false, checked, brokenAt: { seq: e.seq, id: e.id, reason: "seq_gap" }, ...base };
      if (prev && e.prevHash !== prev.hash) return { ok: false, checked, brokenAt: { seq: e.seq, id: e.id, reason: "link_mismatch" }, ...base };
      if (computeHash(e.prevHash, e.seq, bodyOf(e)) !== e.hash) return { ok: false, checked, brokenAt: { seq: e.seq, id: e.id, reason: "hash_mismatch" }, ...base };
      prev = e;
      checked++;
    }
    from = page[page.length - 1].seq + 1;
  }
  // A head above zero with nothing stored: the trail was deleted.
  if (full && head.seq > 0 && checked === 0) return fail("events_missing");
  // A continuation that finds nothing where events should be: deleted.
  if (!fromStart && toEnd && fromSeq <= head.seq && checked === 0) return fail("events_missing");
  // The newest stored event must be the head, or something was cut off the end.
  if (toEnd && prev && prev.hash !== head.hash) {
    return { ok: false, checked, brokenAt: { seq: prev.seq, id: prev.id, reason: "link_mismatch" }, ...base };
  }
  return { ok: true, checked, ...(first && { firstSeq: first.seq }), ...(prev && { lastSeq: prev.seq }), ...base };
}
