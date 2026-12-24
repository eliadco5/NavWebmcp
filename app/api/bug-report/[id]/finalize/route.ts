import { NextRequest } from "next/server";
import { crossSiteRefusal } from "@/lib/http-origin";
import { withSharedState } from "@/lib/shared-state";
import { bugReportHandler } from "@/lib/bugreport/handler";

export const dynamic = "force-dynamic";

/** Called by the browser after its attachment uploads settle: runs the
 *  "finalize" sinks (Jira, …) so they get the complete bundle. Idempotent. */
export const POST = withSharedState(async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return crossSiteRefusal(req) ?? bugReportHandler.finalize(req, id);
});
