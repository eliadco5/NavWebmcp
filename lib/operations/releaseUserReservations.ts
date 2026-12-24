import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { store } from "@/lib/store";
import { ok, fail } from "@navwebmcp/server";
import { Id, Confirm } from "./schemas";

// 3.11.4 (security P4): staff release, in one audited and confirmed action,
// every table one account is holding, instead of cancelling them one by one.
// The per-customer limit (lib/operations/limits.ts) keeps it from happening again.
export const releaseUserReservations = defineOperation({
  name: "releaseUserReservations",
  title: "Release a User's Reservations",
  description:
    "Cancel every pending reservation of one user at once, freeing their tables. Admin role only. " +
    "Destructive: call without confirm first to get a preview and a confirmationToken.",
  permission: "write",
  roles: ["admin"],
  requiresConfirmation: true,
  module: "reservation.admin",
  tags: ["booking", "reservation", "admin", "cancel", "release", "abuse", "hoarding", "free tables"],
  inputSchema: {
    userId: Id().describe("The user whose pending reservations to cancel"),
    confirm: Confirm(),
  },
  outputSchema: {
    userId: z.string(),
    released: z.number().int().describe("How many reservations were cancelled"),
    reservationIds: z.array(z.string()),
  },
  audit: { target: (input) => ({ type: "user", id: String(input.userId) }) },
  async preview({ userId }) {
    const pending = store.getAllReservations().filter((r) => r.userId === userId && r.status === "pending");
    if (!pending.length) return fail("NOT_FOUND", `User ${userId} holds no pending reservations`);
    return ok({ summary: `Cancel all ${pending.length} pending reservations of ${userId}, freeing their tables.`, data: { userId, reservationIds: pending.map((r) => r.id) } });
  },
  async handler({ userId, confirm }) {
    if (!confirm) return fail("CONFIRMATION_REQUIRED", "Pass confirm: true to confirm.");
    const released = store.releaseUserReservations(userId);
    if (!released.length) return fail("NOT_FOUND", `User ${userId} holds no pending reservations`);
    return ok({ userId, released: released.length, reservationIds: released.map((r) => r.id) });
  },
});
