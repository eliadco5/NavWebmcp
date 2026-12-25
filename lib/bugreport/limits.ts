// Bounds on bug-report submissions (NavWebMcp 3.11.4, security P4). Each
// signed-in person submits and finalises a bounded number of reports per hour
// (finalising sends to Jira); one person can't fill the store and push out
// everyone else's; and a report's free-form data has a bounded depth and size.
import { consumeRateLimit } from "@/lib/rate-limit";
import { MAX_BUG_REPORTS, MAX_REPORT_BYTES, listStoredBugReports } from "@/lib/bugreports";
import { jsonSize } from "@navwebmcp/server";

const PER_HOUR = { submit: 10, finalize: 20 } as const;
/** Deepest nesting a report's free-form data may have. */
export const MAX_REPORT_DEPTH = 32;

const refuse = (status: number, code: string, message: string, retryAfterS?: number) =>
  Response.json({ success: false, error: { code, message } }, { status, ...(retryAfterS && { headers: { "Retry-After": String(retryAfterS) } }) });

/** The 429 to send when `userId` has done `kind` too often, or (submit) the store
 *  is full of other people's reports; null when they may go on. */
export async function submitRefusal(userId: string, kind: keyof typeof PER_HOUR): Promise<Response | null> {
  const rate = await consumeRateLimit(`bug-${kind}:${userId}`, PER_HOUR[kind], 3600);
  if (!rate.allowed) return refuse(429, "RATE_LIMITED", `At most ${PER_HOUR[kind]} bug reports an hour; try again later.`, Math.ceil(rate.retryAfterMs / 1000));
  if (kind === "submit") {
    const all = await listStoredBugReports();
    if (all.length >= MAX_BUG_REPORTS && !all.some((r) => r.reporter.userId === userId)) {
      return refuse(429, "STORE_FULL", "The bug report store is full; an admin needs to close some reports first.");
    }
  }
  return null;
}

/** How deeply `value` nests, counting no further than `cap`. */
export function depthOf(value: unknown, cap = MAX_REPORT_DEPTH + 1): number {
  let max = 0;
  const walk = (v: unknown, d: number): void => {
    if (d > max) max = d;
    if (max >= cap || !v || typeof v !== "object") return;
    for (const x of Array.isArray(v) ? v : Object.values(v)) { walk(x, d + 1); if (max >= cap) return; }
  };
  walk(value, 0);
  return max;
}

/** The 4xx for a report body too deep or too large to store, or null. */
export function reportShapeRefusal(parsed: unknown): Response | null {
  if (depthOf(parsed) > MAX_REPORT_DEPTH) return refuse(400, "INVALID_INPUT", `Report data may nest at most ${MAX_REPORT_DEPTH} levels.`);
  const withoutScreenshot = parsed && typeof parsed === "object" ? { ...(parsed as Record<string, unknown>), screenshot: undefined } : parsed;
  if (jsonSize(withoutScreenshot, MAX_REPORT_BYTES + 1) > MAX_REPORT_BYTES) {
    return refuse(413, "PAYLOAD_TOO_LARGE", `A report's data (without its screenshot) may be at most ${MAX_REPORT_BYTES} bytes.`);
  }
  return null;
}
