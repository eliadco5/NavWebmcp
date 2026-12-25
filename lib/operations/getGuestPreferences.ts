import { z } from "zod";
import { guestRefusal } from "./ownership";
import { defineOperation } from "@navwebmcp/server";
import { ok } from "@navwebmcp/server";
import { crmPreferences, type GuestPreferences } from "@/lib/seed";
import { Id, PreferencesSchema } from "./schemas";

const preferencesMap = crmPreferences();

export const getGuestPreferences = defineOperation({
  name: "getGuestPreferences",
  title: "Get Guest Preferences",
  description: "Retrieve dining preferences and dietary restrictions for a guest.",
  permission: "read",
  roles: ["customer", "support", "admin"],
  module: "crm.preferences",
  tags: ["guest", "preferences", "allergies", "dietary", "diet", "seating"],
  inputSchema: {
    guestId: Id().describe("The unique guest identifier"),
  },
  outputSchema: { preferences: PreferencesSchema.describe("Defaults are returned for a guest with no saved preferences") },
  untrustedOutput: true,
  async handler({ guestId }, ctx) {
    // 3.11.4: a customer reads only their own record (lib/operations/ownership.ts).
    const refused = guestRefusal(ctx, guestId);
    if (refused) return refused;
    const preferences = preferencesMap.get(guestId) ?? {
      guestId,
      dietaryRestrictions: [],
      seatingPreference: "no preference",
      specialNotes: "",
      updatedAt: null,
    };
    return ok({ preferences });
  },
});
