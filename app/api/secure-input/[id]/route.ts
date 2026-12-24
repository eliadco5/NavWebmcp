// What the user entered on a secure payment page (NavWebMcp 3.8.0): POST one of
//   { card: { number, expMonth, expYear, cvc, name? } }   simulated gateway
//   { wallet: { wallet, token, brand?, last4? } }          Payment Request (Google Pay)
//   { stripePaymentMethod: "pm_…" }                        Stripe Payment Element
//   { cancel: true }
// from /pay/<id>.
//
// Only the signed-in person the session was made for; only once; only before
// it expires; only from this site's own page (same-origin Origin header,
// besides the SameSite session cookie). The card is tokenized here and
// dropped: the session keeps the gateway token, the brand and the last 4.
// Nothing about the card is logged or audited, and the answer says only
// whether it worked.
import { outcomeForReason } from "@/lib/audit/types";
import { cookies } from "next/headers";
import { nonJsonRefusal } from "@/lib/http-origin";
import { z } from "zod";
import { readJsonOrEmpty } from "@/lib/http-limits";
import { authenticateSession, requestInfo } from "@/lib/management/auth";
import { auditAuth, humanActor } from "@/lib/audit";
import { appOrigin } from "@/lib/access/signin";
import { serverSecureInputPort } from "@/lib/secure-input/store";
import { paymentsPort } from "@/lib/payments";
import { flushFeedNow } from "@/lib/shared-state";
import { runDeferred, settleRefusal } from "@/lib/deferred/run";
import type { ActionOutcome } from "@navwebmcp/server";

/** What the page shows about the run: how it ended, and the call's data or error. */
const shownOutcome = (o: ActionOutcome | undefined) =>
  o && { status: o.status, ...(o.result?.success && { result: o.result.data }), ...(o.result && !o.result.success && { error: { code: o.result.error.code, message: o.result.error.message } }) };

export const runtime = "nodejs";

const Card = z.object({
  number: z.string().max(32),
  expMonth: z.number().int(),
  expYear: z.number().int(),
  cvc: z.string().max(8),
  name: z.string().max(100).optional(),
}).strict();
const Wallet = z.object({
  wallet: z.enum(["google_pay", "apple_pay", "browser"]),
  token: z.string().max(8192),
  brand: z.string().max(20).optional(),
  last4: z.string().max(4).optional(),
}).strict();
const Body = z.union([
  z.object({ card: Card }).strict(),
  z.object({ wallet: Wallet }).strict(),
  z.object({ stripePaymentMethod: z.string().max(100) }).strict(),
  z.object({ cancel: z.literal(true) }).strict(),
]);

const REFUSALS = {
  not_found: [404, "This payment doesn't exist or has expired."],
  expired: [410, "This payment page has expired. Ask the agent to try again."],
  other_user: [403, "This payment belongs to another account. Sign in as the person who asked."],
  done: [409, "This payment was already completed or cancelled."],
} as const;

const noStore = { "cache-control": "no-store" };

export async function POST(req: Request, route: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await route.params;
  const origin = req.headers.get("origin");
  if (!origin || origin !== appOrigin(req)) {
    return Response.json({ error: "FORBIDDEN", message: "Pay on this site's own payment page." }, { status: 403, headers: noStore });
  }
  // 3.11.2: a JSON body only, so a cross-origin sender can't skip the preflight.
  const notJson = nonJsonRefusal(req);
  if (notJson) return notJson;

  const info = requestInfo(req.headers);
  const { user, sid } = await authenticateSession(await cookies(), info);
  if (!user) return Response.json({ error: "UNAUTHENTICATED", message: "Sign in first." }, { status: 401, headers: noStore });
  const parsed = Body.safeParse(await readJsonOrEmpty(req));
  // Never echo the body or Zod's issues: they may hold the card.
  if (!parsed.success) return Response.json({ error: "INVALID_INPUT", message: "Check the payment details and try again." }, { status: 400, headers: noStore });

  // The session first: nothing is tokenized for a page that can't take it.
  const rec = await serverSecureInputPort.get(id);
  const by = { userId: user.id, ...(sid && { sessionId: sid }) };
  const refusal = !rec ? "not_found" : rec.userId !== user.id ? "other_user" : rec.status !== "pending" ? "done" : Date.parse(rec.expiresAt) <= Date.now() ? "expired" : null;

  // 3.13.1 (security P10): the outcome follows the refusal's reason (lib/audit/types).
  const audit = (action: string, outcome: "success" | "failure", extra: Record<string, unknown> = {}, errorCode?: string) =>
    auditAuth({
      action, outcome: outcome === "success" ? "success" : outcomeForReason(errorCode ?? "failure"), ...(errorCode && { errorCode }),
      actor: humanActor(user, sid), channel: "ui", ...info,
      target: { type: "secure_input", id },
      ...(rec && { detail: { operation: rec.operation, clientId: rec.clientId, amount: rec.amount, currency: rec.currency, ...extra } }),
    });

  if (refusal) {
    await audit("secure_input.complete", "failure", {}, refusal.toUpperCase());
    await flushFeedNow();
    const [status, message] = REFUSALS[refusal];
    return Response.json({ error: refusal.toUpperCase(), message }, { status, headers: noStore });
  }

  const body = parsed.data;
  if ("cancel" in body) {
    const r = await serverSecureInputPort.cancel(id, by);
    await audit("secure_input.cancel", r.ok ? "success" : "failure", {}, r.ok ? undefined : r.reason.toUpperCase());
    await flushFeedNow();
    if (!r.ok) return Response.json({ error: r.reason.toUpperCase(), message: REFUSALS[r.reason][1] }, { status: REFUSALS[r.reason][0], headers: noStore });
    // 3.8.0: the agent hears it from action.completed.
    await settleRefusal("payment", r.record);
    return Response.json({ ok: true, status: "cancelled" }, { headers: noStore });
  }

  const payments = paymentsPort();
  const tokenized =
    "card" in body ? await payments.tokenizeCard(body.card)
    : "wallet" in body ? await payments.tokenizeWallet(body.wallet)
    : payments.adoptPaymentMethod ? await payments.adoptPaymentMethod(body.stripePaymentMethod)
    : { ok: false as const, code: "GATEWAY_ERROR" as const, message: "This gateway doesn't take that." };
  if (!tokenized.ok) {
    await audit("secure_input.complete", "failure", {}, tokenized.code);
    await flushFeedNow();
    return Response.json({ error: tokenized.code, message: tokenized.message }, { status: 422, headers: noStore });
  }

  const r = await serverSecureInputPort.complete(id, by, tokenized.method);
  const shown = { brand: tokenized.method.brand, last4: tokenized.method.last4, ...(tokenized.method.wallet && { wallet: tokenized.method.wallet }) };
  await audit("secure_input.complete", r.ok ? "success" : "failure", r.ok ? shown : {}, r.ok ? undefined : r.reason.toUpperCase());
  await flushFeedNow();
  if (!r.ok) return Response.json({ error: r.reason.toUpperCase(), message: REFUSALS[r.reason][1] }, { status: REFUSALS[r.reason][0], headers: noStore });
  // 3.8.0: run the call the page was opened for, now, as the agent that asked;
  // the agent learns the outcome from action.completed (or a retry).
  const outcome = shownOutcome(await runDeferred("payment", r.record));
  return Response.json({ ok: true, status: "completed", ...shown, ...(outcome && { outcome }) }, { headers: noStore });
}
