import { stamp } from "@/lib/provenance";
import { LIMITS, atByteCapacity, atCapacity, newId } from "./limits";
import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { ok, fail } from "@navwebmcp/server";
import { financePayments, financeAdjustments, type Adjustment } from "@/lib/seed";
import { Id, Money, LongText, Confirm } from "./schemas";
import { limitRefusal } from "@navwebmcp/server";
import type { OperationContext } from "@navwebmcp/server";

/** An agent token's maxRefundAmount (2.10.0), checked in the preview too, so
 *  nobody is asked to approve a refund the token can't issue. */
function overLimit(ctx: OperationContext, refundAmount: number) {
  const refusal = limitRefusal(ctx.scope, "maxRefundAmount", refundAmount);
  return refusal
    ? fail("FORBIDDEN", refusal.message, {
        details: [refusal],
        hint: "Refund a smaller amount, or ask the user to do it themselves or connect a token with a higher limit.",
      })
    : null;
}

const payments = financePayments();
const adjustments = financeAdjustments();

export const issueRefund = defineOperation({
  name: "issueRefund",
  title: "Issue Refund",
  description:
    "Issue a refund for a payment. Admin only. Destructive: call without confirm first to get a preview and a " +
    "confirmationToken.",
  permission: "write",
  requiresConfirmation: true,
  // 3.6.0: money moves only after the user approves on this site.
  approval: "site",
  roles: ["admin"],
  module: "finance.adjustments",
  tags: ["refund", "money back", "payment", "reimburse"],
  inputSchema: {
    paymentId: Id().describe("ID of the payment to refund"),
    reason: LongText().min(5).describe("Reason for the refund"),
    amount: Money()
      .optional()
      .describe("Partial refund amount; omit to refund the full payment amount"),
    confirm: Confirm(),
  },
  outputSchema: {
    adjustmentId: z.string(),
    paymentId: z.string(),
    refundAmount: z.number(),
    isPartial: z.boolean(),
    timestamp: z.string(),
  },
  async preview({ paymentId, reason, amount }, ctx) {
    const payment = payments.get(paymentId);
    if (!payment) return fail("NOT_FOUND", `No payment found with ID ${paymentId}`);
    if (payment.status === "refunded") return fail("ALREADY_REFUNDED", `Payment ${paymentId} has already been fully refunded`);
    const refundAmount = amount ?? payment.amount;
    if (refundAmount > payment.amount) {
      return fail("AMOUNT_EXCEEDS_PAYMENT", `Refund amount ${refundAmount} exceeds original payment amount ${payment.amount}`);
    }
    const limited = overLimit(ctx, refundAmount);
    if (limited) return limited;
    const isPartial = refundAmount < payment.amount;
    return ok({
      summary: `Refund ${refundAmount} of ${payment.amount} on payment ${paymentId}${isPartial ? " (partial)" : " (in full)"}: "${reason}".`,
      data: { paymentId, paymentAmount: payment.amount, refundAmount, isPartial, reason },
    });
  },
  async handler({ paymentId, reason, amount, confirm }, ctx) {
    if (!confirm) {
      return fail("CONFIRMATION_REQUIRED", "Pass confirm: true to confirm issuing this refund.");
    }

    const payment = payments.get(paymentId);
    if (!payment) {
      return fail("NOT_FOUND", `No payment found with ID ${paymentId}`);
    }
    if (payment.status === "refunded") {
      return fail("ALREADY_REFUNDED", `Payment ${paymentId} has already been fully refunded`);
    }

    const refundAmount = amount ?? payment.amount;
    if (refundAmount > payment.amount) {
      return fail(
        "AMOUNT_EXCEEDS_PAYMENT",
        `Refund amount ${refundAmount} exceeds original payment amount ${payment.amount}`
      );
    }
    const limited = overLimit(ctx, refundAmount);
    if (limited) return limited;

    const isPartial = refundAmount < payment.amount;
    // 3.11.4: bounded, and an id unique across instances (two in one millisecond collided).
    const full = atCapacity(adjustments.size, LIMITS.adjustments, "adjustments");
    if (full) return full;
    const heavy = atByteCapacity(adjustments, "adjustments");
    if (heavy) return heavy;
    const adjustmentId = newId("adj");
    const timestamp = new Date().toISOString();

    const adjustment: Adjustment = {
      adjustmentId,
      type: "refund",
      paymentId,
      reservationId: payment.reservationId,
      amount: -refundAmount,
      reason,
      reasonCode: "REFUND",
      adminId: ctx.userId,
      timestamp,
      createdBy: stamp(ctx, timestamp),
    };

    adjustments.set(adjustmentId, adjustment);
    payments.set(paymentId, {
      ...payment,
      status: isPartial ? "partial_refund" : "refunded",
      lastModifiedBy: stamp(ctx, timestamp),
    });

    return ok({ adjustmentId, paymentId, refundAmount, isPartial, timestamp });
  },
});
