// The per-write `reason` (NavWebMcp 2.10.0): one optional sentence saying why
// the caller made this write, stored in the SOC2 audit trail, so an auditor can
// answer "why did the agent refund this?".
//
// defineOperation injects it into every write that runs on the server (the same
// set that takes idempotencyKey and dryRun). A write whose own input already has
// a `reason` (issueRefund, applyNoShowFee, ...) keeps it: that field is recorded
// as the audit reason and still reaches the handler. Client-safe.
import { z } from "zod";

export const REASON_FIELD = "reason";
export const REASON_MAX = 200;

export const ReasonSchema = () =>
  // Short on purpose: it is published in every write's input schema.
  z.string().trim().min(1).max(REASON_MAX).describe("Why, for the audit trail.");

const injected = new WeakSet<object>();

/** Mark `op` as carrying the injected field (execute() strips it). */
export function markReasonInjected(op: object): void {
  injected.add(op);
}

/** True when `op`'s `reason` is the injected control field, not its own input. */
export function hasInjectedReason(op: object): boolean {
  return injected.has(op);
}

/** The audit reason of a call's validated input, capped like the field. */
export function reasonOf(data: Record<string, unknown>): string | undefined {
  const r = data[REASON_FIELD];
  return typeof r === "string" && r.trim() ? r.trim().slice(0, REASON_MAX) : undefined;
}
