import { NextRequest } from "next/server";
import { cookies } from "next/headers";
import { cookieWriteRefusal } from "@/lib/http-origin";
import { bugReportHandler } from "@/lib/bugreport/handler";
import { authenticateSession } from "@/lib/management/auth";
import { reportShapeRefusal, submitRefusal } from "@/lib/bugreport/limits";
import { MAX_BODY_BYTES } from "@/lib/bugreport/server";
import { readTextCapped } from "@/lib/http-limits";

export const dynamic = "force-dynamic";

// The handlers come from @navwebmcp/bug-reporter-server; lib/bugreport/handler.ts
// wires in this app's session auth, stores and sinks.
//
// 3.11.4: reports live in their own keys (lib/bugreports.ts), not in shared
// state, so these routes no longer take the instance-wide state lock: a slow
// body or a slow Jira can't stall anyone else.

/** Submit a report — any signed-in role. Returns an uploadToken that lets this
 *  browser PUT attachments to /api/bug-report/<id>/attachments/<kind> and then
 *  POST /api/bug-report/<id>/finalize. */
export async function POST(req: NextRequest) {
  const refused = cookieWriteRefusal(req);
  if (refused) return refused;
  const { user } = await authenticateSession(await cookies());
  if (!user) return bugReportHandler.submit(req);
  const limit = await submitRefusal(user.id, "submit");
  if (limit) return limit;
  // Depth and size of the data, before it is stored (a deeply nested value
  // could not be serialised again on the way out). 3.13.2 (Copilot review):
  // the body is read once, here, and the handler gets that copy (a clone's
  // tee could hang an oversized chunked upload instead of answering 413).
  const raw = await readTextCapped(req, MAX_BODY_BYTES);
  if (raw instanceof Response) return raw;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
  const shape = parsed === undefined ? null : reportShapeRefusal(parsed);
  if (shape) return shape;
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  return bugReportHandler.submit(new Request(req.url, { method: "POST", headers, body: raw }));
}

/** Legacy alias for GET /api/bug-report/<id>/attachments/screenshot — admin only. */
export async function GET(req: NextRequest) {
  return bugReportHandler.download(req, req.nextUrl.searchParams.get("id") ?? "", "screenshot");
}
