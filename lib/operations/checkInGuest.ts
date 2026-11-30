import { stamp } from "@/lib/provenance";
import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { ok, fail } from "@navwebmcp/server";
import { store } from "@/lib/store";
import { Id, CheckinSchema } from "./schemas";

export const checkInGuest = defineOperation({
  name: "checkInGuest",
  title: "Check In Guest",
  description: "Process guest arrival: confirm reservation, assign table, mark as seated.",
  permission: "write",
  roles: ["support", "admin"],
  module: "frontoffice.checkin",
  tags: ["checkin", "arrival", "arrived", "seat", "table"],
  inputSchema: {
    reservationId: Id().describe("Reservation ID to check in"),
    tableId: Id().optional().describe("Table to assign; if omitted an available table with sufficient capacity is auto-assigned"),
  },
  outputSchema: CheckinSchema.shape,
  async handler({ reservationId, tableId }, ctx) {
    const reservation = store.getReservationById(reservationId);
    if (!reservation) return fail("NOT_FOUND", `Reservation ${reservationId} not found`);
    if (reservation.status === "checked-in") return fail("ALREADY_CHECKED_IN", "Guest is already checked in");
    if (reservation.status === "checked-out") return fail("INVALID_STATE", "Reservation has already been checked out");
    if (reservation.status === "cancelled") return fail("INVALID_STATE", "Reservation is cancelled");

    let targetTableId = tableId;

    if (targetTableId) {
      const table = store.tables.get(targetTableId);
      if (!table) return fail("NOT_FOUND", `Table ${targetTableId} not found`);
      if (table.status === "occupied") return fail("TABLE_OCCUPIED", `Table ${targetTableId} is already occupied`);
      if (table.capacity < reservation.partySize) return fail("INSUFFICIENT_CAPACITY", `Table ${targetTableId} capacity (${table.capacity}) is less than party size (${reservation.partySize})`);
    } else {
      // Auto-assign: find first available table with sufficient capacity
      for (const [id, table] of store.tables) {
        if (table.status === "available" && table.capacity >= reservation.partySize) {
          targetTableId = id;
          break;
        }
      }
      if (!targetTableId) return fail("NO_TABLE_AVAILABLE", "No available table with sufficient capacity");
    }

    const seatedAt = new Date().toISOString();
    store.tables.set(targetTableId, {
      ...store.tables.get(targetTableId)!,
      status: "occupied",
      reservationId,
      seatedAt,
      guestId: reservation.guestId,
    });
    store.updateReservation(reservationId, { tableId: targetTableId, status: "checked-in", lastModifiedBy: stamp(ctx, seatedAt) });

    return ok({ reservationId, tableId: targetTableId, guestName: reservation.name, partySize: reservation.partySize, seatedAt });
  },
});
