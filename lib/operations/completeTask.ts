import { stamp } from "@/lib/provenance";
import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { ok, fail } from "@navwebmcp/server";
import { tasksStore, type Task } from "@/lib/seed";
import { Id, TaskSchema } from "./schemas";

const tasks = tasksStore();

export const completeTask = defineOperation({
  name: "completeTask",
  title: "Complete Task",
  description: "Mark a task assigned to the current user as completed.",
  permission: "write",
  roles: ["customer", "support", "admin"],
  module: "tasks.assignments",
  tags: ["task", "job", "done", "finish", "complete"],
  inputSchema: {
    taskId: Id().describe("ID of the task to mark as completed"),
  },
  outputSchema: { task: TaskSchema },
  async handler({ taskId }, ctx) {
    const task = tasks.get(taskId);
    if (!task) return fail("NOT_FOUND", `Task ${taskId} not found`);

    // customers may only complete tasks assigned to themselves; support/admin may complete any
    if (ctx.role === "customer" && task.assigneeId !== ctx.userId) {
      return fail("FORBIDDEN", "You can only complete tasks assigned to you");
    }

    if (task.status === "completed") return fail("CONFLICT", "Task is already completed");
    if (task.status === "cancelled") return fail("CONFLICT", "Cannot complete a cancelled task");

    const updatedAt = new Date().toISOString();
    const updated: Task = { ...task, status: "completed", updatedAt, lastModifiedBy: stamp(ctx, updatedAt) };
    tasks.set(taskId, updated);
    return ok({ task: updated });
  },
});
