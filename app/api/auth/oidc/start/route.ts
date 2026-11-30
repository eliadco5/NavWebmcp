// GET /api/auth/oidc/start?returnTo=/path — begin an OpenID Connect sign-in
// (NavWebMcp 2.11.0, AUTH_MODE=idp). Redirects to the IdP; the PKCE verifier,
// state and nonce wait in a signed, short-lived cookie for the callback.
import { NextRequest } from "next/server";
import { cookies } from "next/headers";
import { signTransient } from "@/lib/auth-tokens";
import { authMode, oidcSettings } from "@/lib/access/config";
import { startOidc } from "@/lib/access/oidc";
import { appOrigin, loginError, safeReturnTo } from "@/lib/access/signin";

export const dynamic = "force-dynamic";
const OIDC_COOKIE = "nwm_oidc";

export async function GET(req: NextRequest) {
  if (authMode() !== "idp" || !oidcSettings()) return loginError(req, "sso_not_configured");
  const redirectUri = `${appOrigin(req)}/api/auth/oidc/callback`;
  let start;
  try {
    start = await startOidc(redirectUri, safeReturnTo(req.nextUrl.searchParams.get("returnTo")));
  } catch (err) {
    console.warn("[oidc] could not start a sign-in:", (err as Error)?.message ?? err);
    return loginError(req, "idp_unavailable");
  }
  (await cookies()).set(OIDC_COOKIE, signTransient("oidc", start.transaction), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/api/auth/oidc",
    maxAge: 600,
  });
  return Response.redirect(start.url, 302);
}
