import type { OperationContext } from "@navwebmcp/server";
import { fail } from "@navwebmcp/server";

// Whose guest record a caller may touch (NavWebMcp 3.11.4, security P5). A
// customer reaches only the guest record linked to them: the one whose id is
// their own user id, the same link getBillSummary and payBill use. Staff, and
// services that list the operation (they run with the lowest role but carry
// ctx.service), reach any. The refusal is the same NOT_FOUND as for a guest
// that doesn't exist, so it confirms nothing.
export function guestRefusal(ctx: OperationContext, guestId: string, what = "Guest"): ReturnType<typeof fail> | null {
  if (ctx.role !== "customer" || ctx.service) return null;
  return guestId === ctx.userId ? null : fail("NOT_FOUND", `${what} ${guestId} not found`);
}
