import { defineOperation } from "@navwebmcp/server";
import { ok } from "@navwebmcp/server";
import { housekeepingScheduleItems } from "@/lib/seed";
import { z } from "zod";
import { ScheduleItemSchema } from "./schemas";

const scheduleItems = housekeepingScheduleItems();

export const getTodaySchedule = defineOperation({
  name: "getTodaySchedule",
  title: "Get Today's Cleaning Schedule",
  description: "Get today's cleaning schedule with times and assignees.",
  permission: "read",
  roles: ["support", "admin"],
  module: "housekeeping.schedule",
  tags: ["housekeeping", "cleaning", "schedule", "today", "rota"],
  list: { key: "scheduleItems", id: "id" },
  inputSchema: {},
  outputSchema: {
    scheduleItems: z.array(ScheduleItemSchema),
    total: z.number().int(),
    completed: z.number().int(),
    pending: z.number().int(),
  },
  async handler(_input, _ctx) {
    const total = scheduleItems.length;
    const completed = scheduleItems.filter((s) => s.done).length;
    return ok({ scheduleItems, total, completed, pending: total - completed });
  },
});
