import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { BookingStore, store } from "@/lib/store";
import { ok, fail } from "@navwebmcp/server";
import { Id, Confirm } from "./schemas";
import { reservationPreview, reservationPreviewSchema, whenOf } from "./previews";

export const cancelAnyReservation = defineOperation({
  name: "cancelAnyReservation",
  title: "Cancel Any Reservation",
  description:
    "Cancel any reservation regardless of owner. Admin role only. " +
    "Destructive: call without confirm first to get a preview and a confirmationToken.",
  permission: "write",
  roles: ["admin"],
  requiresConfirmation: true,
  module: "reservation.admin",
  tags: ["booking", "reservation", "admin", "cancel", "someone else", "any user"],
  inputSchema: {
    reservationId: Id().describe("ID of the reservation to cancel"),
    confirm: Confirm(),
  },
  outputSchema: {
    cancelled: z.literal(true),
    reservationId: z.string(),
  },
  previewSchema: reservationPreviewSchema,
  async preview({ reservationId }) {
    const r = store.getReservationById(reservationId);
    if (!r) return fail("NOT_FOUND", `Reservation ${reservationId} not found`);
    if (!BookingStore.cancellable(r) || store.bills.has(r.id)) return fail("INVALID_STATE", `Reservation ${reservationId} was checked in; it can't be cancelled.`, { hint: "A seated or billed reservation is checked out at the front desk, not cancelled." });
    return ok({ summary: `Cancel reservation ${r.id} for ${r.name}, party of ${r.partySize}${whenOf(r)} (any owner).`, data: { reservation: reservationPreview(r) } });
  },
  async handler({ reservationId, confirm }, _ctx) {
    if (!confirm) {
      return fail("CONFIRMATION_REQUIRED", "Pass confirm: true to confirm cancellation.");
    }
    const result = store.cancelReservationAsAdmin(reservationId);
    if (result === "not_found") return fail("NOT_FOUND", `Reservation ${reservationId} not found`);
    if (result === "wrong_state") return fail("INVALID_STATE", `Reservation ${reservationId} was checked in; it can't be cancelled.`, { hint: "A seated or billed reservation is checked out at the front desk, not cancelled." });
    return ok({ cancelled: true as const, reservationId });
  },
});
