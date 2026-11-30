import { NextRequest } from "next/server";
import { cookies } from "next/headers";
import { verifyCredentials, SESSION_COOKIE } from "@/lib/auth";
import { createSession, issueToken, newSessionId, COOKIE_OPTS } from "@/lib/auth-tokens";
import { requestInfo, startSession } from "@/lib/management/auth";
import { auditAuth, humanActor } from "@/lib/audit";
import { loginBlockedFor, noteLoginFailure } from "@/lib/login-throttle";
import { readJsonCapped } from "@/lib/http-limits";
import { authMode } from "@/lib/access/config";

export async function POST(req: NextRequest) {
  const info = requestInfo(req.headers);
  // 2.11.0: with an IdP, people sign in through it; there are no app passwords.
  if (authMode() === "idp") {
    return Response.json(
      { success: false, error: { code: "SSO_REQUIRED", message: "Sign in with your organisation's single sign-on.", retryable: false } },
      { status: 403 }
    );
  }
  const body = await readJsonCapped(req, 4096);
  if (body instanceof Response) return body;
  const { username: rawUser, password } = (body ?? {}) as { username?: unknown; password?: unknown };
  const username = String(rawUser ?? "");

  const blockedMs = await loginBlockedFor(info.ip, username);
  if (blockedMs !== null) {
    await auditAuth({
      action: "auth.login",
      outcome: "denied",
      errorCode: "TOO_MANY_ATTEMPTS",
      actor: { type: "human", userId: "anonymous", role: "customer", assurance: "asserted" },
      ...info,
      detail: { username: username.slice(0, 64) },
    });
    const retryS = Math.max(1, Math.ceil(blockedMs / 1000));
    return Response.json(
      { success: false, error: { code: "TOO_MANY_ATTEMPTS", message: `Too many failed sign-ins. Try again in ${retryS} s.` } },
      { status: 429, headers: { "Retry-After": String(retryS) } }
    );
  }

  const user = verifyCredentials(username, String(password ?? ""));
  if (!user) {
    await noteLoginFailure(info.ip, username);
    // Failed sign-ins are what brute-force monitoring looks for (SOC2 CC7.2).
    await auditAuth({
      action: "auth.login",
      outcome: "denied",
      errorCode: "INVALID_CREDENTIALS",
      actor: { type: "human", userId: "anonymous", role: "customer", assurance: "asserted" },
      ...info,
      detail: { username: String(username ?? "").slice(0, 64) },
    });
    return Response.json(
      { success: false, error: { code: "INVALID_CREDENTIALS", message: "Invalid username or password." } },
      { status: 401 }
    );
  }

  // Each sign-in is its own session: monitored, and revocable on its own.
  const sid = newSessionId();
  await startSession(sid, user, info);
  const agentToken = issueToken(user, { sid });
  await auditAuth({
    action: "auth.login",
    outcome: "success",
    actor: humanActor(user, sid),
    ...info,
    target: { type: "session", id: sid },
  });

  const cookieStore = await cookies();
  cookieStore.set(SESSION_COOKIE, createSession(user, sid), COOKIE_OPTS);

  return Response.json({
    success: true,
    user: { id: user.id, username: user.username, displayName: user.displayName, role: user.role },
    agentToken,
  });
}
