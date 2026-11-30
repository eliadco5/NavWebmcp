// GET /api/auth/saml/start?returnTo=/path — begin a SAML sign-in (NavWebMcp
// 2.11.0, AUTH_MODE=idp): redirect to the IdP with an AuthnRequest and a signed
// RelayState.
import { NextRequest } from "next/server";
import { signTransient } from "@/lib/auth-tokens";
import { authMode, samlSettings } from "@/lib/access/config";
import { samlClient } from "@/lib/access/saml";
import { appOrigin, loginError, safeReturnTo } from "@/lib/access/signin";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  if (authMode() !== "idp" || !samlSettings()) return loginError(req, "sso_not_configured");
  const origin = appOrigin(req);
  const relay = signTransient("saml", { r: safeReturnTo(req.nextUrl.searchParams.get("returnTo")) });
  try {
    const url = await samlClient(origin).getAuthorizeUrlAsync(relay, new URL(origin).host, {});
    return Response.redirect(url, 302);
  } catch (err) {
    console.warn("[saml] could not start a sign-in:", (err as Error)?.message ?? err);
    return loginError(req, "idp_unavailable");
  }
}
