// The daily sweep of webhook deliveries (NavWebMcp 3.4.0), run by Vercel Cron
// (vercel.json). Most retries happen sooner, on requests (lib/events/webhooks/
// deliver.ts); this catches what nothing else woke up. Vercel sends
// `Authorization: Bearer $CRON_SECRET`; without CRON_SECRET it only runs outside
// production.
// 3.13.2 (Copilot review): a cold cron instance runs nothing else first, so
// it sets up the server itself: the registry (delivery re-authorises against
// each event type's reader operations), the shared event log and the shared
// confirmation key that signs delivery cursors, and the management records
// revocations are read from.
import "@/lib/operations/server";
import "@/lib/confirmation";
import "@/lib/events";
import "@/lib/management/service";
import "@/lib/audit";
import "@/lib/events/webhooks/install";
import { drainDue } from "@/lib/events/webhooks/deliver";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const BUDGET_MS = 50_000;

export async function GET(req: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET;
  const allowed = secret ? req.headers.get("authorization") === `Bearer ${secret}` : process.env.VERCEL_ENV !== "production";
  if (!allowed) return Response.json({ error: "unauthorized" }, { status: 401 });
  const started = Date.now();
  // 3.13.2 (Copilot review): one absolute deadline, passed into each pass, so
  // no POST starts that couldn't finish and be saved before the function ends.
  const deadline = started + BUDGET_MS;
  let drained = 0;
  for (;;) {
    const n = await drainDue(20, Date.now(), deadline);
    drained += n;
    if (n === 0 || Date.now() >= deadline) break;
  }
  return Response.json({ drained, ms: Date.now() - started });
}
