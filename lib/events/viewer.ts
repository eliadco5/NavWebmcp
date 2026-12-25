// Who is reading events (NavWebMcp 3.12.3, security P8). One mapping from an
// MCP request's auth info to the events Viewer, shared by every events method
// on both webhook control paths (ours and the experimental helper's), so they
// authorise the same callers: a person's token, never a service's.
import type { Role } from "@/lib/auth";
import type { Actor, Principal, TokenScope } from "@navwebmcp/server";
import { idpOf } from "@/lib/audit";
import { EVENTS_ERRORS, EventsError, type Viewer } from "./poll";

export interface AuthInfoLike {
  token?: string;
  clientId?: string;
  /** Seconds since the epoch, as MCP's AuthInfo has it. */
  expiresAt?: number;
  extra?: Record<string, unknown>;
}

/** The viewer and the actor (for credits and the audit trail), or a Forbidden
 *  EventsError: no user, or a service (which has no person's events to read). */
export function viewerFromAuth(auth: AuthInfoLike | undefined): { viewer: Viewer; actor: Actor; sid?: string } {
  const e = auth?.extra ?? {};
  const userId = e.userId as string | undefined;
  const role = e.role as Role | undefined;
  if (!userId || !role) throw new EventsError(EVENTS_ERRORS.Forbidden, "A valid user token is required.", { reason: "unauthenticated" });
  // 3.11.0: the outcomes of a service's own requests go to its webhook or
  // /api/service/actions/<id> (3.10.0), never to an events subscription.
  if (e.service || userId.startsWith("service:")) {
    throw new EventsError(EVENTS_ERRORS.Forbidden, "Services don't read events; register a webhook for your requests' outcomes, or read /api/service/actions/<id>.", { reason: "service" });
  }
  const clientId = auth?.clientId ?? userId;
  const scope = e.scope as TokenScope | undefined;
  const principal = e.principal as Principal | undefined;
  const sid = e.sid as string | undefined;
  const tokenExp = typeof auth?.expiresAt === "number" ? auth.expiresAt * 1000 : undefined;
  return {
    viewer: {
      userId, role, clientId, ...(scope && { scope }),
      ...(principal?.grants?.length && { grants: principal.grants }),
      ...(principal?.denies?.length && { denies: principal.denies }),
      ...(tokenExp !== undefined && { tokenExp }),
    },
    actor: { type: "agent", userId, role, assurance: "verified", ...(sid && { sessionId: sid }), agent: { clientId }, ...idpOf(principal) },
    ...(sid && { sid }),
  };
}
