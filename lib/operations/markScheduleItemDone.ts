import { stamp } from "@/lib/provenance";
import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { ok, fail } from "@navwebmcp/server";
import { housekeepingScheduleItems } from "@/lib/seed";
import { Id, ScheduleItemSchema } from "./schemas";

const scheduleItems = housekeepingScheduleItems();

export const markScheduleItemDone = defineOperation({
  name: "markScheduleItemDone",
  title: "Mark Schedule Item Done",
  description: "Mark a scheduled cleaning item as completed.",
  permission: "write",
  roles: ["support", "admin"],
  module: "housekeeping.schedule",
  tags: ["housekeeping", "cleaning", "schedule", "done", "finished"],
  inputSchema: {
    scheduleId: Id().describe("The ID of the schedule item to mark as done (e.g. sched_002)."),
  },
  outputSchema: { scheduleItem: ScheduleItemSchema },
  async handler({ scheduleId }, ctx) {
    const item = scheduleItems.find((s) => s.id === scheduleId);
    if (!item) {
      return fail("NOT_FOUND", `Schedule item ${scheduleId} does not exist.`);
    }
    if (item.done) {
      return fail("ALREADY_DONE", `Schedule item ${scheduleId} is already marked as completed.`);
    }
    item.done = true;
    item.completedAt = new Date().toISOString();
    item.lastModifiedBy = stamp(ctx, item.completedAt);
    return ok({ scheduleItem: item });
  },
});
