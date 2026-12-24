// The one access check for /api/admin/*. Today it's "role is admin"; the
// planned fine-grained authorization (docs/authorization-implementation-guide.md,
// can("manageAccess")) replaces the single `isAllowed` line below.
//
// Denials are audited: someone probing admin endpoints is exactly what an
// auditor wants to see (SOC2 CC6.1 / CC7.2).
import { auditBounded } from "@/lib/audit/bounded";
import { accessOf, getOpByName, principalRefusal } from "@navwebmcp/server";
import "@/lib/operations/server";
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

/** 3.11.4 (security P5): each admin route is authorised like the operation it
 *  stands for, so an organisation's per-operation denies hold on the REST
 *  routes too (role, then grants, then denies; a deny wins). Routes with no
 *  operation twin need the admin role, as before: listed in docs/management.md. */
export const ADMIN_ROUTE_TWINS: Record<string, string> = {
  "admin.audit_query": "queryAudit",
  "admin.audit_export": "queryAudit",
  "admin.audit_verify": "queryAudit",
  "admin.sessions_list": "listUserSessions",
  "admin.session_revoked": "revokeSession",
  "admin.clients_list": "listAgentClients",
  "admin.agent_client_revoked": "revokeAgentClient",
  "admin.credits_list": "getCreditLedgers",
  "admin.credit_policy_set": "setClientCreditPolicy",
  "admin.metrics": "getUsageMetrics",
  "admin.bugreport_read": "getBugReport",
};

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
    // 3.13.1 (security P10): bounded per session, counted past the bound.
    await auditBounded(`admin-refused:${auth.sid ?? actor.userId}`, action, () => auditAdmin({ action, outcome: "denied", errorCode: "FORBIDDEN", actor, ...info }));
    return deny(403, "FORBIDDEN", "Admin access required.");
  }
  const twin = ADMIN_ROUTE_TWINS[action] ? getOpByName().get(ADMIN_ROUTE_TWINS[action]) : undefined;
  const refusedByPolicy = twin ? principalRefusal(accessOf({ role: auth.user.role, principal: auth.user.principal }), twin) : null;
  if (refusedByPolicy) {
    await auditBounded(`admin-refused:${auth.sid ?? actor.userId}`, action, () => auditAdmin({ action, outcome: "denied", errorCode: "FORBIDDEN", actor, ...info }));
    return deny(403, "FORBIDDEN", refusedByPolicy);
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
