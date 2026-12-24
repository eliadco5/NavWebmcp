import { stamp } from "@/lib/provenance";
import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { ok, fail } from "@navwebmcp/server";
import { crmGuests, type Guest } from "@/lib/seed";
import { Id, ShortText, GuestSchema } from "./schemas";

const guestsMap = crmGuests();

export const updateGuest = defineOperation({
  name: "updateGuest",
  title: "Update Guest",
  description: "Update contact details on an existing guest profile.",
  permission: "write",
  roles: ["support", "admin"],
  module: "crm.guests",
  tags: ["guest", "customer", "profile", "phone", "email", "contact", "change", "edit"],
  inputSchema: {
    guestId: Id().describe("The unique guest identifier"),
    name: ShortText(100).min(1).optional().describe("Updated full name"),
    email: ShortText(254).email().optional().describe("Updated email address"),
    phone: ShortText(32).min(1).optional().describe("Updated phone number"),
  },
  outputSchema: { guest: GuestSchema },
  async handler({ guestId, name, email, phone }, ctx) {
    const guest = guestsMap.get(guestId);
    if (!guest) return fail("NOT_FOUND", `Guest ${guestId} not found`);
    if (email !== undefined && email !== guest.email) {
      const conflict = Array.from(guestsMap.values()).find((g) => g.email === email);
      if (conflict) return fail("CONFLICT", "This email is already in use by another guest.", { details: [{ path: "email", message: "Already in use" }] });
    }
    const updated: Guest = {
      ...guest,
      ...(name !== undefined && { name }),
      ...(email !== undefined && { email }),
      ...(phone !== undefined && { phone }),
      lastModifiedBy: stamp(ctx),
    };
    guestsMap.set(guestId, updated);
    return ok({ guest: updated });
  },
});
