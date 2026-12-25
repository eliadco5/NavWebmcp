import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { ok, fail } from "@navwebmcp/server";
import { findBugReport, updateBugReport } from "@/lib/bugreports";
import { BugStatus } from "@navwebmcp/bug-reporter/schema";
import { Id } from "./schemas";

export const updateBugReportStatus = defineOperation({
  name: "updateBugReportStatus",
  title: "Update Bug Report Status",
  description: "Move a bug report through triage: open → triaged → fixed.",
  permission: "write",
  roles: ["admin"],
  module: "support.bugs",
  tags: ["bug", "report", "triage", "fixed", "status"],
  inputSchema: {
    id: Id().describe("Bug report id (bug_…)"),
    status: BugStatus.describe("New status"),
  },
  outputSchema: { id: z.string(), status: BugStatus },
  async handler({ id, status }, _ctx) {
    const report = await findBugReport(id);
    if (!report) return fail("NOT_FOUND", `Bug report ${id} not found`);
    report.status = status;
    await updateBugReport(report);
    return ok({ id, status });
  },
});
