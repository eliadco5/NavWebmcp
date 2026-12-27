import { stamp } from "@/lib/provenance";
import { LIMITS, atCapacity } from "./limits";
import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { store } from "@/lib/store";
import { ok, fail } from "@navwebmcp/server";
import { Id, ShortText, ReservationComment, ReservationSchema } from "./schemas";
import { BookingNotSaved, withBookingGuard } from "./booking-guard";

export const createReservation = defineOperation({
  name: "createReservation",
  title: "Create Reservation",
  description:
    "Book a specific available slot. Requires a slotId from searchAvailability, the guest name, and party size.",
  permission: "write",
  roles: ["customer", "support", "admin"],
  module: "reservation.booking",
  tags: ["booking", "reservation", "reserve", "slot"],
  inputSchema: {
    slotId: Id().describe("ID of the slot to book, from searchAvailability"),
    name: ShortText(100).min(1).describe("Guest name for the reservation"),
    partySize: z
      .number()
      .int()
      .min(1)
      .max(20)
      .describe("Number of people in the party"),
    comment: ReservationComment().optional(),
  },
  outputSchema: { reservation: ReservationSchema },
  async handler({ slotId, name, partySize, comment }, ctx) {
    const slot = store.getSlot(slotId);
    if (!slot) return fail("NOT_FOUND", `Slot ${slotId} not found`);
    if (!slot.available) return fail("SLOT_UNAVAILABLE", "This slot is no longer available");
    if (slot.capacity < partySize)
      return fail(
        "CAPACITY_EXCEEDED",
        `Slot capacity is ${slot.capacity}, requested ${partySize}`
      );

    // 3.11.4: a date the store doesn't book (past, beyond the horizon) is no slot.
    if (!store.isBookable(slot)) return fail("NOT_FOUND", `Slot ${slotId} not found`);
    const book = async () => {
      // 3.11.4: one customer can't take every table, and the shared list is
      // bounded. Checked with no await before the write, so a batch can't race it.
      if (ctx.role === "customer" && store.activeReservationCount(ctx.userId) >= LIMITS.activePerCustomer) {
        return fail("RESERVATION_LIMIT", `You already hold ${LIMITS.activePerCustomer} active reservations, the most one guest may hold; cancel one first.`, {
          hint: "Tell the user they've reached the limit of active reservations; listReservations shows theirs.",
          retryable: false,
        });
      }
      const fresh = store.getSlot(slotId);
      if (!fresh?.available) return fail("SLOT_UNAVAILABLE", "This slot is no longer available");
      const full = atCapacity(store.reservationCount, LIMITS.reservations, "reservations");
      if (full) return full;
      const reservation = store.createReservation(slotId, name, partySize, ctx.userId, stamp(ctx), comment || undefined);
      if (!reservation) return fail("CREATE_FAILED", "Failed to create reservation");
      return ok({ reservation });
    };
    // 3.13.2 (scan 2026-12-25): a customer's limit is decided on the shared
    // store, under a per-person lock every instance shares (./booking-guard.ts).
    if (ctx.role !== "customer") return book();
    try {
      return await withBookingGuard(ctx.userId, book);
    } catch (err) {
      if (err instanceof BookingNotSaved) return fail("HANDLER_ERROR", err.message, { retryable: true, hint: "Nothing was booked; try again in a moment." });
      if (err instanceof Error && err.name === "LockTimeout") return fail("HANDLER_ERROR", "The booking couldn't be locked: another booking for this person is in progress, or the shared store didn't answer. Nothing was booked.", { retryable: true, hint: "Try again in a moment." });
      throw err;
    }
  },
});
