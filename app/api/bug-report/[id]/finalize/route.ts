import { NextRequest } from "next/server";
import { crossSiteRefusal } from "@/lib/http-origin";
import { bugReportHandler } from "@/lib/bugreport/handler";
import { submitRefusal } from "@/lib/bugreport/limits";
import { findBugReport } from "@/lib/bugreports";
import { uploadTokens } from "@/lib/bugreport/server";
import { markOnce } from "@/lib/one-use";

export const dynamic = "force-dynamic";

/** Called by the browser after its attachment uploads settle: runs the
 *  "finalize" sinks (Jira, …) so they get the complete bundle. Idempotent. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const refused = crossSiteRefusal(req);
  if (refused) return refused;
  // 3.11.4: finalising sends to Jira: a bounded number per reporter, and each
  // report finalised once even when two requests race.
  const token = req.headers.get("x-upload-token");
  const report = token && uploadTokens.verify(token, id) ? await findBugReport(id) : undefined;
  if (report && !report.finalized) {
    const limit = await submitRefusal(report.reporter.userId, "finalize");
    if (limit) return limit;
    if (!(await markOnce("bug-finalize", id, 24 * 60 * 60 * 1000))) {
      // Another request is finalising it: its sinks run once, there.
      return Response.json({ success: true, data: { id, sinks: report.sinks } });
    }
  }
  return bugReportHandler.finalize(req, id);
}
