import { defineOperation } from "@navwebmcp/server";
import { ok } from "@navwebmcp/server";
import { tasksStore } from "@/lib/seed";
import { z } from "zod";
import { TaskSchema } from "./schemas";

const tasks = tasksStore();

export const getMyTasks = defineOperation({
  name: "getMyTasks",
  title: "Get My Tasks",
  description: "List all tasks assigned to the current user.",
  permission: "read",
  roles: ["customer", "support", "admin"],
  module: "tasks.assignments",
  tags: ["task", "job", "todo", "mine", "assigned to me", "my list"],
  list: { key: "tasks", id: "taskId" },
  inputSchema: {},
  outputSchema: {
    tasks: z.array(TaskSchema),
    total: z.number().int(),
  },
  async handler(_input, ctx) {
    const myTasks = [...tasks.values()].filter((t) => t.assigneeId === ctx.userId);
    return ok({ tasks: myTasks, total: myTasks.length });
  },
});
