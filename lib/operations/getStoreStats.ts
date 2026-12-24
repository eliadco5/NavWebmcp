import { z } from "zod";
import { defineOperation, ok } from "@navwebmcp/server";
import { store } from "@/lib/store";

/**
 * An internal operation (NavWebMcp 3.9.0): for other services, such as a
 * monitoring or capacity-planning service calling /api/service/call with a
 * service token that lists it. Outside agents never see it: it isn't in
 * tools/list, explore, search, describe_tool or getCapabilities, and a call
 * to it from MCP, WebMCP or /api/call answers UNKNOWN_TOOL.
 */
export const getStoreStats = defineOperation({
  name: "getStoreStats",
  title: "Get Store Stats",
  description: "Record counts in the booking store: reservations by status, tables by status, open bills.",
  permission: "read",
  roles: ["admin"],
  visibility: "internal",
  module: "admin",
  inputSchema: {},
  outputSchema: {
    reservations: z.object({ total: z.number().int(), byStatus: z.record(z.string(), z.number().int()) }),
    tables: z.object({ total: z.number().int(), byStatus: z.record(z.string(), z.number().int()) }),
    bills: z.number().int(),
    at: z.string().describe("When the counts were taken (ISO 8601)"),
  },
  async handler(_input, _ctx) {
    const count = (xs: { status: string }[]) =>
      xs.reduce<Record<string, number>>((acc, x) => ((acc[x.status] = (acc[x.status] ?? 0) + 1), acc), {});
    const snap = store.snapshot();
    const tables = snap.tables.map(([, t]) => t);
    return ok({
      reservations: { total: snap.reservations.length, byStatus: count(snap.reservations) },
      tables: { total: tables.length, byStatus: count(tables) },
      bills: snap.bills.length,
      at: new Date().toISOString(),
    });
  },
});
