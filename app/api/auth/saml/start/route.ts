// GET /api/auth/saml/start?returnTo=/path — begin a SAML sign-in (NavWebMcp
// 2.11.0, AUTH_MODE=idp): redirect to the IdP with an AuthnRequest and a signed
// RelayState. 3.11.2: the RelayState is bound to this browser: a random nonce in
// a cookie here, its hash in the RelayState, checked by the ACS (login CSRF).
import { NextRequest } from "next/server";
import { cookies } from "next/headers";
import { signTransient } from "@/lib/auth-tokens";
import { authMode, samlSettings } from "@/lib/access/config";
import { SAML_BROWSER_COOKIE, newBrowserNonce, samlClient } from "@/lib/access/saml";
import { appOrigin, loginError, safeReturnTo } from "@/lib/access/signin";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  if (authMode() !== "idp" || !samlSettings()) return loginError(req, "sso_not_configured");
  const origin = appOrigin(req);
  const { nonce, hash } = newBrowserNonce();
  const relay = signTransient("saml", { r: safeReturnTo(req.nextUrl.searchParams.get("returnTo")), n: hash });
  try {
    const url = await samlClient(origin).getAuthorizeUrlAsync(relay, new URL(origin).host, {});
    // SameSite=None: the IdP posts back cross-site, and a Lax cookie wouldn't come
    // with it. Secure is required for that (browsers allow it on http://localhost).
    (await cookies()).set(SAML_BROWSER_COOKIE, nonce, { httpOnly: true, secure: true, sameSite: "none", path: "/api/auth/saml", maxAge: 600 });
    return Response.redirect(url, 302);
  } catch (err) {
    console.warn("[saml] could not start a sign-in:", (err as Error)?.message ?? err);
    return loginError(req, "idp_unavailable");
  }
}
