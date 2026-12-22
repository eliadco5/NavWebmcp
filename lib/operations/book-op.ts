import { z } from "zod";
import { defineOperation, fail, ok } from "@navwebmcp/server";
import type { InputOption, OperationContext } from "@navwebmcp/server";
import { bookOrchestration } from "@/lib/core/book";
import { makeDispatch } from "@navwebmcp/server";
import { getUserById } from "@/lib/auth";
import { IsoDate, TimeHHMM, ShortText, ReservationComment, ReservationSchema } from "./schemas";

export const bookOp = defineOperation({
  name: "book",
  title: "Book a Table",
  description:
    "Book a table in ONE step: finds the open slot for the date and time, reserves it " +
    "and checks it. Prefer this over searchAvailability + createReservation.",
  permission: "write",
  credits: { weight: 4 }, // runs 4 operations (lib/core/book.ts)
  roles: ["customer", "support", "admin"],
  module: "reservation.booking",
  tags: ["booking", "reserve", "table", "dinner", "people"],
  inputSchema: {
    date: IsoDate().describe("Date"),
    time: TimeHHMM().describe("Time, HH:MM 24h"),
    partySize: z
      .number()
      .int()
      .min(1)
      .max(20)
      .describe("Guests"),
    name: ShortText(100).min(1).describe("Guest name"),
    comment: ReservationComment().optional(),
  },
  outputSchema: {
    reservation: ReservationSchema.describe("The created reservation"),
    validated: z.boolean().describe("Post-booking check: the slot is no longer open"),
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
  // 3.7.0: the site's booking form has a comment box; an agent shows it too.
  offers: {
    comment: { prompt: "Any comment for the restaurant? (an occasion, an allergy, a seating wish)" },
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
