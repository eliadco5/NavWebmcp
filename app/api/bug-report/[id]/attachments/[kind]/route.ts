import { NextRequest } from "next/server";
import { crossSiteRefusal } from "@/lib/http-origin";
import { withSharedState } from "@/lib/shared-state";
import { bugReportHandler } from "@/lib/bugreport/handler";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; kind: string }> };

/** Upload one attachment (raw body) — authorized by the x-upload-token the
 *  submit returned, so the reporter needs no admin rights. */
export const PUT = withSharedState(async function PUT(req: NextRequest, ctx: Ctx) {
  const { id, kind } = await ctx.params;
  return crossSiteRefusal(req) ?? bugReportHandler.upload(req, id, kind);
});

/** Download one attachment — admin only. Attachments live outside the shared
 *  state, so this doesn't load it. */
export async function GET(req: NextRequest, ctx: Ctx) {
  const { id, kind } = await ctx.params;
  return bugReportHandler.download(req, id, kind);
}
