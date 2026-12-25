import { stamp } from "@/lib/provenance";
import { LIMITS, atByteCapacity, atCapacity, newId } from "./limits";
import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { ok, fail } from "@navwebmcp/server";
import { crmGuests, type Guest } from "@/lib/seed";
import { ShortText, GuestSchema } from "./schemas";

const guestsMap = crmGuests();

export const createGuest = defineOperation({
  name: "createGuest",
  title: "Create Guest",
  description: "Create a new guest profile with name, email, and phone.",
  permission: "write",
  roles: ["support", "admin"],
  module: "crm.guests",
  tags: ["guest", "customer", "profile", "new", "register"],
  inputSchema: {
    name: ShortText(100).min(1).describe("Full name of the guest"),
    email: ShortText(254).email().describe("Guest email address"),
    phone: ShortText(32).min(1).describe("Guest phone number"),
  },
  outputSchema: { guest: GuestSchema },
  async handler({ name, email, phone }, ctx) {
    const existing = Array.from(guestsMap.values()).find((g) => g.email === email);
    // 3.13.1 (security P10): the field that collides, not its value.
    if (existing) return fail("CONFLICT", "A guest with this email already exists.", { details: [{ path: "email", message: "Already in use" }] });
    // 3.11.4: bounded, and an id unique across instances.
    const full = atCapacity(guestsMap.size, LIMITS.guests, "guests");
    if (full) return full;
    const heavy = atByteCapacity(guestsMap, "guests");
    if (heavy) return heavy;
    const guestId = newId("g");
    const createdAt = new Date().toISOString();
    const guest: Guest = { guestId, name, email, phone, createdAt, createdBy: stamp(ctx, createdAt) };
    guestsMap.set(guestId, guest);
    return ok({ guest });
  },
});
