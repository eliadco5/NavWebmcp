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
/** 3.13.2 (scan 2026-12-25): separate shared budgets, so anonymous sources
 *  (an address) can never use up what known callers' events need. */
const TOTAL_KNOWN = 300;
const TOTAL_ANONYMOUS = 150;
/** Sources listed by name in one combined summary; the rest are counted. */
const SUMMARY_SOURCES = 50;

const ANONYMOUS = /^(token-anon|signin|oauth):/;
/** Scan 2026-12-27 (S4, A2): sources that are a service (a service token's
 *  rejections, a service refused at a door): their summaries are service events. */
const SERVICE_SOURCE = /^(service:|door:s:)/;

declare global {
  // eslint-disable-next-line no-var
  var __auditSuppressed: Map<string, { count: number; since: string; action: string }> | undefined;
}

const suppressed = () => (globalThis.__auditSuppressed ??= new Map());

const system = { type: "system", userId: "system", role: "admin", assurance: "verified" } as const;

async function writeSummary(source: string): Promise<void> {
  const s = suppressed().get(source);
  if (!s) return;
  suppressed().delete(source);
  await auditAuth({
    action: "audit.suppressed",
    outcome: "denied",
    actor: system,
    channel: "internal",
    ...(SERVICE_SOURCE.test(source) && { service: true }),
    detail: { source: source.slice(0, 200), action: s.action, count: s.count, since: s.since, until: new Date().toISOString() },
  });
}

/** 3.13.2 (Copilot review): every other source's count older than a window,
 *  in one event (a few sources by name, the rest as totals), so draining costs
 *  a fixed number of writes however many sources are waiting. Scan 2026-12-27:
 *  two at most, services' counts apart (a service event, hidden from agents). */
async function writeCombinedSummary(cutoff: number): Promise<void> {
  const due = [...suppressed()].filter(([, v]) => Date.parse(v.since) < cutoff);
  if (!due.length) return;
  for (const [k] of due) suppressed().delete(k);
  // Scan 2026-12-27 (S4, A2): services' counts in a summary of their own.
  const services = due.filter(([k]) => SERVICE_SOURCE.test(k));
  const others = due.filter(([k]) => !SERVICE_SOURCE.test(k));
  if (services.length) await combined(services, true);
  if (others.length) await combined(others, false);
}

async function combined(due: [string, { count: number; since: string; action: string }][], service: boolean): Promise<void> {
  const count = due.reduce((n, [, v]) => n + v.count, 0);
  await auditAuth({
    action: "audit.suppressed",
    outcome: "denied",
    actor: system,
    channel: "internal",
    ...(service && { service: true }),
    detail: {
      count,
      sources: due.length,
      bySource: due.slice(0, SUMMARY_SOURCES).map(([k, v]) => ({ source: k.slice(0, 200), action: v.action, count: v.count, since: v.since })),
      ...(due.length > SUMMARY_SOURCES && { more: due.length - SUMMARY_SOURCES }),
      until: new Date().toISOString(),
    },
  });
}

function note(source: string, action: string): void {
  const s = suppressed().get(source);
  if (s) s.count++;
  else {
    if (suppressed().size > 5_000) suppressed().clear();
    suppressed().set(source, { count: 1, since: new Date().toISOString(), action });
  }
}

/**
 * Write `event` unless `source` has written its share this minute, or its
 * class of sources (anonymous or known) has used up the shared budget; then
 * count it for a summary instead. `source` should not depend on anything the
 * caller chooses freely (an IP, a principal, a route). 3.13.2: a source's
 * refused events never count against the shared budget.
 */
export async function auditBounded(source: string, action: string, event: () => Promise<unknown>): Promise<void> {
  try {
    const mine = await consumeRateLimit(`audit-src:${source}`, PER_SOURCE, WINDOW_S);
    if (!mine.allowed) { note(source, action); return; }
    const anonymous = ANONYMOUS.test(source);
    const pool = await consumeRateLimit(anonymous ? "audit-src:*anon" : "audit-src:*known", anonymous ? TOTAL_ANONYMOUS : TOTAL_KNOWN, WINDOW_S);
    if (!pool.allowed) { note(source, action); return; }
    await writeSummary(source);
    // Others' counts too, once older than a window, so none waits forever.
    await writeCombinedSummary(Date.now() - WINDOW_S * 1000);
    await event();
  } catch (err) {
    console.warn("[audit] bounded write failed:", (err as Error)?.message ?? err);
  }
}
