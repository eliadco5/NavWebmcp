import { stamp } from "@/lib/provenance";
import { LIMITS, atByteCapacity, atCapacity, newId } from "./limits";
import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { ok, fail } from "@navwebmcp/server";
import { housekeepingInspections, type InspectionRecord } from "@/lib/seed";
import { Id, LongText, InspectionSchema } from "./schemas";

const inspections = housekeepingInspections();

export const logInspection = defineOperation({
  name: "logInspection",
  title: "Log Inspection",
  description: "Log a new inspection result for a table or room area.",
  permission: "write",
  roles: ["admin"],
  module: "housekeeping.inspections",
  tags: ["inspection", "quality", "pass", "fail", "record"],
  inputSchema: {
    tableId: Id().describe("The ID of the table or area being inspected (e.g. t_03)."),
    inspector: Id().describe("Staff ID of the inspector logging the result."),
    result: z.enum(["pass", "fail"]).describe("Outcome of the inspection."),
    notes: LongText().describe("Inspector notes describing findings or confirmation of cleanliness."),
  },
  outputSchema: { inspection: InspectionSchema },
  async handler({ tableId, inspector, result, notes }, ctx) {
    if (!tableId.trim()) {
      return fail("INVALID_INPUT", "tableId must not be empty.");
    }
    // 3.11.4: bounded, and an id unique across instances.
    const full = atCapacity(inspections.length, LIMITS.inspections, "inspections");
    if (full) return full;
    const heavy = atByteCapacity(inspections, "inspections");
    if (heavy) return heavy;
    const id = newId("insp");
    const timestamp = new Date().toISOString();
    const record: InspectionRecord = {
      id,
      tableId,
      inspector,
      result,
      notes,
      timestamp,
      createdBy: stamp(ctx, timestamp),
    };
    inspections.push(record);
    return ok({ inspection: record });
  },
});
