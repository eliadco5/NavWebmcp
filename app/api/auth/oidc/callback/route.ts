// GET /api/auth/oidc/callback — where the IdP sends the person back (NavWebMcp
// 2.11.0). Checks state, nonce and PKCE against the signed cookie set by
// /start, verifies the ID token, then starts an app session.
import { NextRequest } from "next/server";
import { cookies } from "next/headers";
import { verifyTransient } from "@/lib/auth-tokens";
import { auditAuth } from "@/lib/audit";
import { requestInfo } from "@/lib/management/auth";
import { authMode } from "@/lib/access/config";
import { finishOidc } from "@/lib/access/oidc";
import { markOnce } from "@/lib/one-use";
import { appOrigin, completeSignIn, loginError } from "@/lib/access/signin";

export const dynamic = "force-dynamic";
const OIDC_COOKIE = "nwm_oidc";

export async function GET(req: NextRequest) {
  if (authMode() !== "idp") return loginError(req, "sso_not_configured");
  const store = await cookies();
  const raw = store.get(OIDC_COOKIE)?.value;
  store.delete(OIDC_COOKIE);
  const txn = raw ? verifyTransient<{ v: string; s: string; n: string; r: string }>("oidc", raw) : null;
  if (!txn) return loginError(req, "sso_expired");
  // 3.11.2: each sign-in transaction finishes once, even if its cookie is replayed.
  if (!(await markOnce("oidc-txn", txn.s, 20 * 60 * 1000))) return loginError(req, "sso_expired");
  if (req.nextUrl.searchParams.has("error")) {
    // The person cancelled, or the IdP refused them.
    return loginError(req, "sso_refused");
  }
  let who;
  try {
    who = await finishOidc(req.nextUrl, txn, `${appOrigin(req)}/api/auth/oidc/callback`);
  } catch (err) {
    await auditAuth({
      action: "auth.login",
      outcome: "denied",
      errorCode: "SSO_INVALID",
      actor: { type: "human", userId: "anonymous", role: "customer", assurance: "asserted" },
      ...requestInfo(req.headers),
      detail: { protocol: "oidc", why: String((err as Error)?.message ?? err).slice(0, 200) },
    });
    return loginError(req, "sso_invalid");
  }
  return completeSignIn(req, who, txn.r);
}
