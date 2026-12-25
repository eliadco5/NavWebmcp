import { NextRequest } from "next/server";
import { cookieWriteRefusal } from "@/lib/http-origin";
import { withSharedState } from "@/lib/shared-state";
import { bugReportHandler } from "@/lib/bugreport/handler";

export const dynamic = "force-dynamic";

// The handlers come from @navwebmcp/bug-reporter-server; lib/bugreport/handler.ts
// wires in this app's session auth, stores and sinks.

/** Submit a report — any signed-in role. Returns an uploadToken that lets this
 *  browser PUT attachments to /api/bug-report/<id>/attachments/<kind> and then
 *  POST /api/bug-report/<id>/finalize. */
export const POST = withSharedState(async (req: NextRequest) => cookieWriteRefusal(req) ?? bugReportHandler.submit(req));

/** Legacy alias for GET /api/bug-report/<id>/attachments/screenshot — admin only. */
export const GET = withSharedState((req: NextRequest) =>
  bugReportHandler.download(req, req.nextUrl.searchParams.get("id") ?? "", "screenshot"));
