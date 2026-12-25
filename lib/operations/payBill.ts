import { z } from "zod";
import { defineOperation, fail, ok, type OperationContext, type SecurePaymentMethod } from "@navwebmcp/server";
import { store, type Bill, type Reservation } from "@/lib/store";
import { financePayments } from "@/lib/seed";
import { paymentsPort, paymentsProblem } from "@/lib/payments";
import { stamp } from "@/lib/provenance";
import { paymentClaims } from "@/lib/payments/claim";

/** 3.12.1 (security P6): how long one bill's payment is claimed. Past it, a
 *  retry reuses the same gateway idempotency key, so it can't charge twice. */
const PAYMENT_CLAIM_MS = 15 * 60_000;
import { Id, Money } from "./schemas";

const payments = financePayments();

/** The property's currency (PAYMENTS_CURRENCY, default USD). */
const currency = () => process.env.PAYMENTS_CURRENCY ?? "USD";

/** What the handler gets for `paymentMethod` once the user paid on the site. */
const PaymentMethodRef = z.object({
  kind: z.literal("payment"),
  token: z.string(),
  gateway: z.string(),
  brand: z.string(),
  last4: z.string(),
  wallet: z.enum(["google_pay", "apple_pay", "browser"]).optional(),
}) satisfies z.ZodType<SecurePaymentMethod>;

/** The bill the caller may pay, or why not. Shared by the amount and the handler. */
function payableBill(reservationId: string, ctx: OperationContext): { ok: true; bill: Bill; reservation: Reservation } | { ok: false; failure: ReturnType<typeof fail> } {
  const reservation = store.getReservationById(reservationId);
  if (!reservation) return { ok: false, failure: fail("NOT_FOUND", `Reservation ${reservationId} not found`) };
  // As getBillSummary: a customer pays only their own bill.
  if (ctx.role === "customer" && reservation.userId !== ctx.userId && reservation.guestId !== ctx.userId) {
    return { ok: false, failure: fail("FORBIDDEN", "You may only pay your own bill") };
  }
  const bill = store.bills.get(reservationId);
  if (!bill) {
    return { ok: false, failure: fail("BILL_NOT_READY", `No bill for reservation ${reservationId} yet: it is generated at checkout.`, { hint: "Check the guest out first (checkOutGuest), then pay." }) };
  }
  if (bill.paidAt) return { ok: false, failure: fail("ALREADY_PAID", `The bill for reservation ${reservationId} was already paid (${bill.paymentId}).`) };
  if (!(bill.total > 0)) return { ok: false, failure: fail("NOTHING_TO_PAY", `The bill for reservation ${reservationId} is ${bill.total}: nothing to pay.`) };
  return { ok: true, bill, reservation };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** 3.11.1: no gateway configured. Refused before a payment page opens, and again
 *  before a charge, so no bill is paid without real money moving. */
function noGateway(): ReturnType<typeof fail> | null {
  const problem = paymentsProblem();
  return problem === null ? null : fail("GATEWAY_ERROR", "Payments aren't set up on this server; nothing was charged.", {
    hint: "Tell the user to pay at the front desk: this server has no payment gateway.",
    retryable: false,
  });
}

export const payBill = defineOperation({
  name: "payBill",
  title: "Pay a Bill",
  description:
    "Pay a closed bill by card or wallet (Google Pay, Apple Pay). The card is NEVER passed as an argument: " +
    "call without paymentMethod and the server answers INPUT_REQUIRED with a secure page (input.ask[].url) for the user " +
    "to enter it on. Give the user that link, then re-call with paymentMethod set to the ref it gave. " +
    "Never ask the user for card numbers in the chat.",
  permission: "write",
  roles: ["customer", "support", "admin"],
  module: "frontoffice.checkout",
  tags: ["pay", "payment", "bill", "card", "credit card", "google pay", "apple pay", "checkout", "settle"],
  inputSchema: {
    reservationId: Id().describe("Reservation whose bill to pay"),
    tip: Money().optional().describe("Optional tip, added to the bill total"),
    paymentMethod: PaymentMethodRef.describe("How the user pays: a ref from the secure payment page"),
  },
  outputSchema: {
    paymentId: z.string(),
    reservationId: z.string(),
    amount: z.number().describe("Charged: bill total plus tip"),
    currency: z.string(),
    brand: z.string(),
    last4: z.string(),
    wallet: z.string().optional(),
    gateway: z.string().describe("The gateway that charged it: \"stripe\", or \"simulated\" (a demo: no money moved)"),
    chargeId: z.string().describe("The gateway's charge id"),
    status: z.literal("succeeded"),
    paidAt: z.string(),
  },
  // 3.8.0: the card is entered on this site's page only; the handler gets the token.
  asks: {
    paymentMethod: {
      prompt: "How would you like to pay?",
      secure: {
        kind: "payment",
        async amount(known, ctx) {
          const refused = noGateway();
          if (refused) return refused;
          const p = payableBill(String(known.reservationId), ctx);
          if (!p.ok) return p.failure;
          const tip = typeof known.tip === "number" ? known.tip : 0;
          return ok({
            amount: round2(p.bill.total + tip),
            currency: currency(),
            description: `Bill for ${p.reservation.name}, reservation ${p.reservation.id}${tip ? ` (incl. ${tip.toFixed(2)} tip)` : ""}`,
          });
        },
      },
    },
  },
  audit: { target: (input) => ({ type: "reservation", id: String(input.reservationId) }) },
  async handler({ reservationId, tip, paymentMethod }, ctx) {
    const refused = noGateway();
    if (refused) return refused;
    const p = payableBill(reservationId, ctx);
    if (!p.ok) return p.failure;
    const amount = round2(p.bill.total + (tip ?? 0));
    const paymentId = `pay_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    // 3.12.1 (security P6): one payment per bill at a time, on any instance,
    // claimed before the gateway is contacted. The gateway's idempotency key is
    // the bill and attempt, so two calls (or a retry after a timeout) can't
    // charge twice.
    const attempt = p.bill.paymentAttempts ?? 0;
    const claim = `${reservationId}:${attempt}`;
    if (!(await paymentClaims().claim(claim, PAYMENT_CLAIM_MS))) {
      return fail("INVALID_STATE", `A payment for reservation ${reservationId}'s bill is already in progress, or its outcome isn't known yet.`, {
        hint: "Don't pay again: check the bill (getBillSummary) in a few minutes.",
        retryable: true,
      });
    }
    const charged = await paymentsPort().charge({
      method: paymentMethod,
      amount,
      currency: currency(),
      description: `Bill ${reservationId}`,
      idempotencyKey: `payBill:${reservationId}:${attempt}`,
    });
    if (!charged.ok) {
      if (charged.unknown) {
        // The claim stays: a retry inside its window is refused, and after it
        // reuses this attempt's key, which the gateway answers with this charge.
        return fail("GATEWAY_ERROR", `The payment's outcome isn't known: ${charged.message} The card may have been charged.`, {
          hint: "Don't pay again now. Tell the user the payment is being checked; look at the bill (getBillSummary) in a few minutes.",
          retryable: false,
        });
      }
      // A definite refusal: nothing was charged, the next try is a new attempt.
      const fresh = store.bills.get(reservationId);
      if (fresh && !fresh.paidAt) store.bills.set(reservationId, { ...fresh, paymentAttempts: attempt + 1 });
      await paymentClaims().release(claim);
      return fail(charged.code, charged.message, {
        hint: charged.code === "CARD_DECLINED"
          ? "Tell the user the card was declined; call payBill again without paymentMethod for a new secure page to try another card."
          : "Nothing was charged; retry in a moment.",
        retryable: charged.code === "GATEWAY_ERROR",
      });
    }
    const paidAt = new Date().toISOString();
    payments.set(paymentId, {
      paymentId,
      date: paidAt.slice(0, 10),
      amount,
      method: paymentMethod.wallet ? "digital_wallet" : "credit_card",
      category: "food",
      reservationId,
      guestId: p.reservation.guestId ?? null,
      covers: p.reservation.partySize,
      status: "completed",
      timestamp: paidAt,
      // 3.11.1: which gateway took it, so a simulated payment is never mistaken for a real one.
      gateway: paymentMethod.gateway,
      chargeId: charged.chargeId,
      createdBy: stamp(ctx, paidAt),
    });
    p.bill.paidAt = paidAt;
    p.bill.paymentId = paymentId;
    store.bills.set(reservationId, p.bill);
    // Paid now (ALREADY_PAID refuses the next call), so the claim can go.
    await paymentClaims().release(claim);
    return ok({
      paymentId, reservationId, amount, currency: currency(),
      brand: paymentMethod.brand, last4: paymentMethod.last4,
      ...(paymentMethod.wallet && { wallet: paymentMethod.wallet }),
      gateway: paymentMethod.gateway, chargeId: charged.chargeId,
      status: "succeeded" as const, paidAt,
    });
  },
});
