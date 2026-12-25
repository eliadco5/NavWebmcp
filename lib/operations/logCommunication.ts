import { stamp } from "@/lib/provenance";
import { LIMITS, atByteCapacity, atCapacity, newId } from "./limits";
import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { fail, ok } from "@navwebmcp/server";
import { crmCommunications, crmGuests, type CommunicationEntry } from "@/lib/seed";
import { Id, ShortText, LongText, CommunicationSchema } from "./schemas";

const communications = crmCommunications();

export const logCommunication = defineOperation({
  name: "logCommunication",
  title: "Log Communication",
  description: "Log a new communication entry (call, email, or note) for a guest.",
  permission: "write",
  roles: ["support", "admin"],
  module: "crm.communications",
  tags: ["guest", "communication", "call", "phone", "email", "note", "log"],
  inputSchema: {
    guestId: Id().describe("The unique guest identifier"),
    type: z.enum(["call", "email", "note"]).describe("Type of communication"),
    subject: ShortText().min(1).describe("Short subject or title for the communication"),
    body: LongText().min(1).describe("Full details of the communication"),
  },
  outputSchema: { communication: CommunicationSchema },
  async handler({ guestId, type, subject, body }, ctx) {
    // 3.11.4: only for a guest that exists, bounded, and an id unique across instances.
    if (!crmGuests().has(guestId)) return fail("NOT_FOUND", `Guest ${guestId} not found`);
    const full = atCapacity(communications.length, LIMITS.communications, "guest communications");
    if (full) return full;
    const heavy = atByteCapacity(communications, "guest communications");
    if (heavy) return heavy;
    const commId = newId("comm");
    const createdAt = new Date().toISOString();
    const entry: CommunicationEntry = {
      createdBy: stamp(ctx, createdAt),
      commId,
      guestId,
      type,
      subject,
      body,
      agentId: ctx.userId,
      createdAt,
    };
    communications.push(entry);
    return ok({ communication: entry });
  },
});
