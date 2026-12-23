// The sweep of webhook deliveries (NavWebMcp 3.4.0), run every minute by Vercel Cron
// (vercel.json; sub-daily schedules need a Pro plan). It is what makes the retry
// window (15 minutes) hold when no other request or event comes along. Many
// retries happen sooner still, on requests (lib/events/webhooks/
// deliver.ts); this catches what nothing else woke up. Vercel sends
// `Authorization: Bearer $CRON_SECRET`; without CRON_SECRET it only runs outside
// production.
// A cold instance may run only this route, so install what draining relies on, as
// the operation-serving entry points do: the operation registry (token scope checks),
// the event log (Redis, not the process-local one) and the shared confirmation signer
// (the retry cursors must verify on the MCP route).
import "@/lib/operations";
import "@/lib/events";
import "@/lib/confirmation";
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
  // The deadline goes down into every pass: none starts a POST it couldn't finish
  // and write within the budget (Vercel stops the function at maxDuration).
  const deadline = started + BUDGET_MS;
  const seen = new Set<string>();
  let drained = 0;
  for (;;) {
    const n = await drainDue(20, Date.now(), { deadline, seen });
    drained += n;
    if (n === 0 || Date.now() >= deadline) break;
  }
  return Response.json({ drained, ms: Date.now() - started });
}
