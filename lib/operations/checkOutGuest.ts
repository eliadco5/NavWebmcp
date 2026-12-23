import { stamp } from "@/lib/provenance";
import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { ok, fail } from "@navwebmcp/server";
import { store } from "@/lib/store";
import { Id, BillItemSchema, Confirm } from "./schemas";

const MOCK_MENU_ITEMS = [
  { name: "Grilled Salmon", price: 28.5 },
  { name: "Caesar Salad", price: 14.0 },
  { name: "Ribeye Steak", price: 42.0 },
  { name: "Sparkling Water", price: 5.0 },
  { name: "House Wine (glass)", price: 12.0 },
  { name: "Tiramisu", price: 9.5 },
];

function generateMockBillItems(partySize: number) {
  const items: { name: string; qty: number; price: number }[] = [];
  const count = partySize + Math.floor(Math.random() * 2);
  for (let i = 0; i < count; i++) {
    const menuItem = MOCK_MENU_ITEMS[i % MOCK_MENU_ITEMS.length];
    items.push({ name: menuItem.name, qty: 1, price: menuItem.price });
  }
  return items;
}

export const checkOutGuest = defineOperation({
  name: "checkOutGuest",
  title: "Check Out Guest",
  description:
    "Close a table: generate bill summary and mark table as available. " +
    "Destructive: call without confirm first to get a preview and a confirmationToken.",
  permission: "write",
  requiresConfirmation: true,
  // 3.6.0: money moves only after the user approves on this site.
  approval: "site",
  roles: ["support", "admin"],
  module: "frontoffice.checkout",
  tags: ["checkout", "close", "table", "bill", "leave", "pay"],
  inputSchema: {
    reservationId: Id().describe("Reservation ID to check out"),
    confirm: Confirm(),
  },
  outputSchema: {
    reservationId: z.string(),
    tableId: z.string().describe("The table that was freed"),
    items: z.array(BillItemSchema),
    subtotal: z.number(),
    tax: z.number(),
    total: z.number(),
    generatedAt: z.string(),
  },
  async preview({ reservationId }) {
    const r = store.getReservationById(reservationId);
    if (!r) return fail("NOT_FOUND", `Reservation ${reservationId} not found`);
    if (r.status !== "checked-in") return fail("INVALID_STATE", `Reservation must be checked-in to check out; current status: ${r.status}`);
    if (!r.tableId) return fail("INVALID_STATE", "Reservation has no assigned table");
    return ok({
      summary: `Check out ${r.name} (reservation ${r.id}, party of ${r.partySize}): generate the bill and free table ${r.tableId}.`,
      data: { reservationId: r.id, tableId: r.tableId, partySize: r.partySize },
    });
  },
  async handler({ reservationId, confirm }, ctx) {
    if (!confirm) {
      return fail("CONFIRMATION_REQUIRED", "Pass confirm: true to confirm checking out this reservation.");
    }

    const reservation = store.getReservationById(reservationId);
    if (!reservation) return fail("NOT_FOUND", `Reservation ${reservationId} not found`);
    if (reservation.status !== "checked-in") return fail("INVALID_STATE", `Reservation must be checked-in to check out; current status: ${reservation.status}`);
    if (!reservation.tableId) return fail("INVALID_STATE", "Reservation has no assigned table");

    const table = store.tables.get(reservation.tableId);
    if (!table) return fail("NOT_FOUND", `Table ${reservation.tableId} not found`);

    const items = generateMockBillItems(reservation.partySize);
    const subtotal = items.reduce((sum, item) => sum + item.price * item.qty, 0);
    const tax = Math.round(subtotal * 0.1 * 100) / 100;
    const total = Math.round((subtotal + tax) * 100) / 100;
    const generatedAt = new Date().toISOString();

    const bill = { reservationId, tableId: reservation.tableId, items, subtotal, tax, total, generatedAt };
    store.bills.set(reservationId, { reservationId, tableId: reservation.tableId, items, total, generatedAt });

    store.tables.set(reservation.tableId, {
      id: reservation.tableId,
      status: "available",
      capacity: table.capacity,
    });
    store.updateReservation(reservationId, { status: "checked-out", lastModifiedBy: stamp(ctx, generatedAt) });

    return ok(bill);
  },
});
