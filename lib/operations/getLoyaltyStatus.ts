import { z } from "zod";
import { guestRefusal } from "./ownership";
import { defineOperation } from "@navwebmcp/server";
import { ok, fail } from "@navwebmcp/server";
import { crmLoyalty } from "@/lib/seed";
import { Id, LoyaltySchema } from "./schemas";

const loyaltyMap = crmLoyalty();

export const getLoyaltyStatus = defineOperation({
  name: "getLoyaltyStatus",
  title: "Get Loyalty Status",
  description: "Get loyalty tier, point balance, and redemption history for a guest.",
  permission: "read",
  roles: ["customer", "support", "admin"],
  module: "crm.loyalty",
  tags: ["loyalty", "points", "tier", "balance", "rewards"],
  inputSchema: {
    guestId: Id().describe("The unique guest identifier"),
  },
  outputSchema: { loyalty: LoyaltySchema },
  async handler({ guestId }, ctx) {
    // 3.11.4: a customer reads only their own account (lib/operations/ownership.ts).
    if (guestRefusal(ctx, guestId)) return fail("NOT_FOUND", `No loyalty account found for guest ${guestId}`);
    const loyalty = loyaltyMap.get(guestId);
    if (!loyalty) return fail("NOT_FOUND", `No loyalty account found for guest ${guestId}`);
    return ok({ loyalty });
  },
});
