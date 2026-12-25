import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { ok, fail } from "@navwebmcp/server";
import { deleteBugReport as removeReport, dropBugAttachments } from "@/lib/bugreports";
import { Id } from "./schemas";

// 3.11.4 (security P4): the bug report store is bounded, so an admin can make
// room by removing reports that are handled.
export const deleteBugReport = defineOperation({
  name: "deleteBugReport",
  title: "Delete Bug Report",
  description: "Remove a bug report and its attachments, for good (to make room once it is handled). Admin only.",
  permission: "write",
  roles: ["admin"],
  module: "support.bugs",
  tags: ["bug", "report", "delete", "remove", "clean up"],
  inputSchema: {
    id: Id().describe("Bug report id (bug_…)"),
  },
  outputSchema: { id: z.string(), deleted: z.literal(true) },
  audit: { target: (input) => ({ type: "bugReport", id: String(input.id) }) },
  async handler({ id }) {
    if (!(await removeReport(id))) return fail("NOT_FOUND", `Bug report ${id} not found`);
    await dropBugAttachments(id);
    return ok({ id, deleted: true as const });
  },
});
