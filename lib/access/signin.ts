// Finishing an SSO sign-in, whichever protocol brought it (NavWebMcp 2.11.0).
// Server-only.
//
// The IdP has vouched for who the person is. Here we record them, work out what
// their groups give them (or ask the permissions platform), and start an app
// session exactly like a password sign-in: a session cookie, a monitored and
// revocable session record, and an audit event carrying the IdP identity.
import { cookies } from "next/headers";
import { SESSION_COOKIE } from "@/lib/constants";
import { COOKIE_OPTS, createSession, newSessionId } from "@/lib/auth-tokens";
import { auditAuth, humanActor } from "@/lib/audit";
import { requestInfo, startSession } from "@/lib/management/auth";
import { upsertIdpUser } from "./idp-users";
import { resolveUser } from "./resolve";
import type { IdpProtocol } from "@navwebmcp/server";

export interface SignedInIdentity {
  protocol: IdpProtocol;
  issuer: string;
  subject: string;
  email?: string;
  displayName?: string;
  groups: string[];
}

/** Where the app is reached, for redirect and callback URLs. APP_BASE_URL wins;
 *  else the forwarded host (Vercel), else the request's own origin. */
export function appOrigin(req: Request): string {
  if (process.env.APP_BASE_URL) return process.env.APP_BASE_URL.replace(/\/$/, "");
  const h = req.headers;
  const host = h.get("x-forwarded-host") ?? h.get("host");
  if (host) return `${h.get("x-forwarded-proto") ?? new URL(req.url).protocol.replace(":", "")}://${host}`;
  return new URL(req.url).origin;
}

/** Only same-app paths, so a crafted returnTo can't bounce the user elsewhere. */
export function safeReturnTo(value: unknown): string {
  return typeof value === "string" && /^\/(?!\/)[^\s\\]*$/.test(value) ? value : "/";
}

function loginError(req: Request, code: string): Response {
  return Response.redirect(`${appOrigin(req)}/login?error=${encodeURIComponent(code)}`, 303);
}

export async function completeSignIn(req: Request, who: SignedInIdentity, returnTo: string): Promise<Response> {
  const info = requestInfo(req.headers);
  const record = await upsertIdpUser({
    protocol: who.protocol,
    issuer: who.issuer,
    subject: who.subject,
    ...(who.email && { email: who.email }),
    displayName: who.displayName || who.email || who.subject,
    groups: who.groups,
  });
  const resolved = await resolveUser({ id: record.userId, username: record.email ?? record.subject, displayName: record.displayName, role: "customer" });
  if (!resolved.ok) {
    await auditAuth({
      action: "auth.login",
      outcome: "denied",
      errorCode: resolved.reason,
      actor: { type: "human", userId: record.userId, role: "customer", assurance: "verified" },
      ...info,
      detail: { protocol: who.protocol, issuer: who.issuer, groups: who.groups },
    });
    return loginError(req, resolved.reason === "UNAVAILABLE" ? "idp_unavailable" : "no_access");
  }
  const user = resolved.user;
  const sid = newSessionId();
  await startSession(sid, user, info);
  await auditAuth({
    action: "auth.login",
    outcome: "success",
    actor: humanActor(user, sid),
    ...info,
    target: { type: "session", id: sid },
    detail: { protocol: who.protocol },
  });
  (await cookies()).set(SESSION_COOKIE, createSession(user, sid), COOKIE_OPTS);
  return Response.redirect(`${appOrigin(req)}${safeReturnTo(returnTo)}`, 303);
}

export { loginError };
