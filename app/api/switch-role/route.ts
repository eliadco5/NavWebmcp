import { auditRouteRefusal } from "@/lib/audit/refusals";
import { readJsonOrEmpty } from "@/lib/http-limits";
import { cookieWriteRefusal } from "@/lib/http-origin";
import { NextRequest } from "next/server";
import { cookies } from "next/headers";
import { z } from "zod";
import { SESSION_COOKIE } from "@/lib/auth";
import { createSession, issueToken, COOKIE_OPTS } from "@/lib/auth-tokens";
import { authenticateSession, requestInfo } from "@/lib/management/auth";
import { demoEnabled } from "@/lib/access/config";
import { auditAuth, humanActor } from "@/lib/audit";

// Deliberately unauthenticated privilege escalation. This exists solely so a judge
// evaluating the demo can reach every role in one tap with no credentials to type
// or remember. Re-mints the cookie with the SAME userId and a new role — not a
// re-login as carol/bob, because that would swap userId and every reservation the
// judge just made (filtered by userId) would appear to vanish.
//
// Only in demo mode (3.11.1: opt-in, see demoEnabled() in lib/access/config.ts).
export const dynamic = "force-dynamic";

const Body = z.object({ role: z.enum(["customer", "support", "admin"]) });

export async function POST(req: NextRequest) {
  const refused = cookieWriteRefusal(req);
  if (refused) return refused;
  // Off outside demo mode, and with an IdP (2.11.0: the organisation decides the role).
  const cookieStore = await cookies();
  if (!demoEnabled()) {
    // 3.13.1 (security P10): a signed-in person's attempt is on the record.
    const { user: who, sid: whoSid } = await authenticateSession(cookieStore, requestInfo(req.headers));
    if (who) await auditRouteRefusal({ action: "auth.role_switch", actor: humanActor(who, whoSid), errorCode: "ROLE_SWITCH_DISABLED", ...requestInfo(req.headers) });
    return Response.json(
      { success: false, error: { code: "FORBIDDEN", message: "Role switching is disabled." } },
      { status: 403 }
    );
  }

  const { user, sid } = await authenticateSession(cookieStore, requestInfo(req.headers));

  if (!user) {
    return Response.json(
      { success: false, error: { code: "UNAUTHENTICATED", message: "Login required." } },
      { status: 401 }
    );
  }

  const parsed = Body.safeParse((await readJsonOrEmpty(req)) as unknown);
  if (!parsed.success) {
    return Response.json(
      { success: false, error: { code: "INVALID_INPUT", message: "role must be customer, support, or admin." } },
      { status: 400 }
    );
  }

  const switched = { ...user, role: parsed.data.role };
  // Same session id: a role switch is not a new sign-in.
  cookieStore.set(SESSION_COOKIE, createSession(switched, sid), COOKIE_OPTS);
  // A privilege change: always on the record, with both roles.
  await auditAuth({
    action: "auth.role_switch",
    outcome: "success",
    actor: humanActor(switched, sid),
    ...requestInfo(req.headers),
    target: { type: "session", id: sid },
    detail: { fromRole: user.role, toRole: switched.role },
  });

  return Response.json({
    success: true,
    user: { id: switched.id, username: switched.username, displayName: switched.displayName, role: switched.role },
    agentToken: issueToken(switched, { sid }),
  });
}
