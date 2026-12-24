// The one access check for /api/admin/*. Today it's "role is admin"; the
// planned fine-grained authorization (docs/authorization-implementation-guide.md,
// can("manageAccess")) replaces the single `isAllowed` line below.
//
// Denials are audited: someone probing admin endpoints is exactly what an
// auditor wants to see (SOC2 CC6.1 / CC7.2).
import { cookies } from "next/headers";
import type { User } from "@/lib/auth";
import { auditAdmin, humanActor } from "@/lib/audit";
import type { Actor } from "@navwebmcp/server";
import { authenticateSession, requestInfo, type RequestInfo } from "./auth";
import { cookieWriteRefusal } from "@/lib/http-origin";

export interface AdminContext {
  user: User;
  sid: string;
  actor: Actor;
  info: RequestInfo;
}

function deny(status: 401 | 403, code: string, message: string): Response {
  return Response.json({ success: false, error: { code, message } }, { status });
}

/** Either the admin's context, or the Response to send back. */
export async function requireAdmin(req: Request, action: string): Promise<AdminContext | Response> {
  const info = requestInfo(req.headers);
  const auth = await authenticateSession(await cookies(), info);
  if (!auth.user) return deny(401, "UNAUTHENTICATED", "Login required.");

  const actor = humanActor(auth.user, auth.sid);
  const isAllowed = auth.user.role === "admin";
  if (!isAllowed) {
    await auditAdmin({ action, outcome: "denied", errorCode: "FORBIDDEN", actor, ...info });
    return deny(403, "FORBIDDEN", "Admin access required.");
  }
  // 3.11.2: a change must come from this app's own page, with a JSON body. The
  // cookie alone doesn't show that: a sibling subdomain's page sends it too.
  // Here, so no admin route can leave it out; before any route reads its body.
  const refused = cookieWriteRefusal(req, { requireOrigin: true });
  if (refused) {
    await auditAdmin({ action, outcome: "denied", errorCode: refused.status === 415 ? "INVALID_INPUT" : "CROSS_ORIGIN", actor, ...info });
    return refused;
  }
  return { user: auth.user, sid: auth.sid, actor, info };
}

export function isResponse(x: unknown): x is Response {
  return x instanceof Response;
}
