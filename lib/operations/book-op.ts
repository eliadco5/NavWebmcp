import { z } from "zod";
import { defineOperation, fail, ok } from "@navwebmcp/server";
import type { InputOption, OperationContext } from "@navwebmcp/server";
import { bookOrchestration } from "@/lib/core/book";
import { makeDispatch } from "@navwebmcp/server";
import { getUserById } from "@/lib/auth";
import { IsoDate, TimeHHMM, ShortText, ReservationSchema } from "./schemas";

export const bookOp = defineOperation({
  name: "book",
  title: "Book a Table",
  description:
    "Book a table in ONE step: finds the matching open slot for the date and time, " +
    "reserves it, and validates the booking. Prefer this over calling " +
    "searchAvailability + createReservation separately.",
  permission: "write",
  credits: { weight: 4 }, // runs 4 operations (lib/core/book.ts)
  roles: ["customer", "support", "admin"],
  module: "reservation.booking",
  tags: ["booking", "reserve", "table", "dinner", "people"],
  inputSchema: {
    date: IsoDate().describe("Date in YYYY-MM-DD format"),
    time: TimeHHMM().describe("Desired time slot in 24-hour HH:MM, e.g. '18:00'"),
    partySize: z
      .number()
      .int()
      .min(1)
      .max(20)
      .describe("Number of guests (1–20)"),
    name: ShortText(100).min(1).describe("Guest name for the reservation"),
  },
  outputSchema: {
    reservation: ReservationSchema.describe("The created reservation"),
    validated: z.boolean().describe("True when the post-booking check confirmed the slot is no longer open"),
  },
  // 3.3.0: called without some of these, book asks for them instead of failing,
  // and offers the free times once it knows the date and the party size.
  asks: {
    date: { prompt: "Which date? (YYYY-MM-DD)" },
    partySize: { prompt: "How many guests?" },
    // 3.6.0: the signed-in person's own name, offered pre-filled.
    name: { prompt: "Whose name is the booking under?", suggest: (_known, ctx) => getUserById(ctx.userId)?.displayName },
    time: { prompt: "Which time?", dependsOn: ["date", "partySize"], options: freeTimes },
  },
  async handler(input, ctx) {
    return bookOrchestration(input, makeDispatch(ctx));
  },
});

/** The open times for the date and party size, as choices (3.3.0). */
async function freeTimes(known: Record<string, unknown>, ctx: OperationContext) {
  const { date, partySize } = known as { date: string; partySize: number };
  const r = (await makeDispatch(ctx)("searchAvailability", { date, partySize })) as {
    success: boolean;
    data?: { slots: { time: string; capacity: number }[] };
    error?: { code: string; message: string };
  };
  if (!r.success) return fail(r.error?.code ?? "AVAILABILITY_ERROR", r.error?.message ?? "Failed to check availability");
  const slots = r.data?.slots ?? [];
  if (slots.length === 0) {
    return fail("NO_AVAILABILITY", `No open time on ${date} for ${partySize} guest(s).`, {
      hint: "Ask the user for another date (or party size), then call book again with it.",
    });
  }
  return ok<InputOption[]>(slots.map((s) => ({ value: s.time, label: `${s.time} (${s.capacity} seats)` })));
}
