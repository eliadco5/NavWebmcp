import { cookies } from "next/headers";
import { createBugReportHandler } from "@navwebmcp/bug-reporter-server";
import { authenticateSession } from "@/lib/management/auth";
import { isResponse, requireAdmin } from "@/lib/management/guard";
import { attachments, reportStore, uploadTokens, EXTRA_SINKS, MAX_BODY_BYTES } from "./server";

// Separate from /api/call on purpose: a report bundle is large (console,
// network, DOM, screenshot) and must not be copied into the audit log, which
// /api/call records every input of. Triage goes through the listBugReports /
// getBugReport ops instead, which ARE normal registry ops.

async function sessionUser() {
  const { user } = await authenticateSession(await cookies());
  return user;
}

/** The /api/bug-report routes. Any signed-in role submits; only admins download. */
export const bugReportHandler = createBugReportHandler({
  authorize: {
    submit: sessionUser,
    // 3.11.4: like getBugReport, so an organisation's deny of it holds here too.
    read: async (req: Request) => !isResponse(await requireAdmin(req, "admin.bugreport_read")),
  },
  store: reportStore,
  attachments,
  sinks: EXTRA_SINKS,
  uploadTokens,
  maxBodyBytes: MAX_BODY_BYTES,
});
