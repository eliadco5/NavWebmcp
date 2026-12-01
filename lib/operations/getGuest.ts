import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { ok, fail } from "@navwebmcp/server";
import { crmGuests } from "@/lib/seed";
import { Id, GuestSchema } from "./schemas";

const guestsMap = crmGuests();

export const getGuest = defineOperation({
  name: "getGuest",
  title: "Get Guest",
  description: "Retrieve a guest profile by guest ID.",
  permission: "read",
  roles: ["support", "admin"],
  module: "crm.guests",
  tags: ["guest", "customer", "profile", "details"],
  inputSchema: {
    guestId: Id().describe("The unique guest identifier"),
  },
  outputSchema: { guest: GuestSchema },
  untrustedOutput: true,
  async handler({ guestId }, ctx) {
    const guest = guestsMap.get(guestId);
    if (!guest) return fail("NOT_FOUND", `Guest ${guestId} not found`);
    return ok({ guest });
  },
});
