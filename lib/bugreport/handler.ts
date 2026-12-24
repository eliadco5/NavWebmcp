import { cookies } from "next/headers";
import { createBugReportHandler } from "@navwebmcp/bug-reporter-server";
import { authenticateSession } from "@/lib/management/auth";
import { isResponse, requireAdmin } from "@/lib/management/guard";
import { attachments, reportStore, uploadTokens, EXTRA_SINKS, MAX_BODY_BYTES } from "./server";
import { canAccess, getOpByName, type Principal } from "@navwebmcp/server";
import { APP_SECRET_PATTERNS } from "./secret-patterns";
import "@/lib/operations/server";

/** 3.13.0 (security P9): a report's replayable calls are only reads that exist
 *  and that the reporter, with their own role, grants and denies, could make. */
function reporterMayReplay(calls: { name: string }[], reporter: { role: string; principal?: Principal }): boolean[] {
  const access = { role: reporter.role as "customer", ...(reporter.principal?.grants && { grants: reporter.principal.grants }), ...(reporter.principal?.denies && { denies: reporter.principal.denies }) };
  return calls.map((c) => {
    const op = typeof c.name === "string" ? getOpByName().get(c.name) : undefined;
    return Boolean(op && op.permission === "read" && !op.dispatchesOps && !op.alwaysOn && canAccess(access, op));
  });
}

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
  secretPatterns: APP_SECRET_PATTERNS,
  filterCalls: (calls, reporter) => reporterMayReplay(calls, reporter as never),
});
