// Bounded audit writing (NavWebMcp 3.13.1, security P10). Server-only.
//
// Some events are triggered by callers the server can't tell apart or hold to
// account: a forged token, a failed sign-in, a refusal at the door. Each is
// worth recording, but one per request would let anyone fill the trail. So
// per source (and in total) at most a few events a minute are written; past
// that they are counted, and the count goes into the trail as one summary
// event ("audit.suppressed") the next time that source may write, or the next
// time anything may. The first event of a source in a window is always written.
import { consumeRateLimit } from "@/lib/rate-limit";
import { auditAuth } from "./index";

const WINDOW_S = 60;
const PER_SOURCE = 5;
const TOTAL = 300;
/** Other sources' summaries one allowed request may write besides its own. */
const MAX_OTHER_SUMMARIES = 3;

declare global {
  // eslint-disable-next-line no-var
  var __auditSuppressed: Map<string, { count: number; since: string; action: string }> | undefined;
}

const suppressed = () => (globalThis.__auditSuppressed ??= new Map());

async function writeSummary(source: string): Promise<void> {
  const s = suppressed().get(source);
  if (!s) return;
  suppressed().delete(source);
  await auditAuth({
    action: "audit.suppressed",
    outcome: "denied",
    actor: { type: "system", userId: "system", role: "admin", assurance: "verified" },
    channel: "internal",
    detail: { source: source.slice(0, 200), action: s.action, count: s.count, since: s.since, until: new Date().toISOString() },
  });
}

/**
 * Write `event` unless `source` (or everyone together) has written its share
 * this minute; then count it for a summary instead. `source` should not
 * depend on anything the caller chooses freely (an IP, a principal, a route).
 */
export async function auditBounded(source: string, action: string, event: () => Promise<unknown>): Promise<void> {
  try {
    const [mine, all] = await Promise.all([
      consumeRateLimit(`audit-src:${source}`, PER_SOURCE, WINDOW_S),
      consumeRateLimit("audit-src:*", TOTAL, WINDOW_S),
    ]);
    if (mine.allowed && all.allowed) {
      await writeSummary(source);
      // Others' counts too, once older than a window, so none waits forever: a few
      // per request, each one counted against the same total budget, so a flood
      // from many sources can't turn one request into thousands of writes.
      const cutoff = Date.now() - WINDOW_S * 1000;
      let others = 0;
      for (const [k, v] of [...suppressed()]) {
        if (others >= MAX_OTHER_SUMMARIES) break;
        if (Date.parse(v.since) >= cutoff) continue;
        if (!(await consumeRateLimit("audit-src:*", TOTAL, WINDOW_S)).allowed) break;
        await writeSummary(k);
        others++;
      }
      await event();
      return;
    }
    const s = suppressed().get(source);
    if (s) s.count++;
    else {
      if (suppressed().size > 5_000) suppressed().clear();
      suppressed().set(source, { count: 1, since: new Date().toISOString(), action });
    }
  } catch (err) {
    console.warn("[audit] bounded write failed:", (err as Error)?.message ?? err);
  }
}
