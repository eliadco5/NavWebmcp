// POST /api/auth/saml/acs — the assertion consumer service (NavWebMcp 2.11.0).
// The IdP posts the signed SAMLResponse and our RelayState here; a valid,
// first-use assertion starts an app session, in the browser that started the
// sign-in (3.11.2).
import { NextRequest } from "next/server";
import { readTextCapped } from "@/lib/http-limits";
import { cookies } from "next/headers";
import { verifyTransient } from "@/lib/auth-tokens";
import { auditAuth } from "@/lib/audit";
import { requestInfo } from "@/lib/management/auth";
import { authMode } from "@/lib/access/config";
import { SAML_BROWSER_COOKIE, finishSaml, sameBrowser } from "@/lib/access/saml";
import { markOnce } from "@/lib/one-use";
import { appOrigin, completeSignIn, loginError } from "@/lib/access/signin";

export const dynamic = "force-dynamic";
const MAX_FORM_BYTES = 256 * 1024;

export async function POST(req: NextRequest) {
  if (authMode() !== "idp") return loginError(req, "sso_not_configured");
  // 3.11.3: the bytes actually received are capped, before the form is parsed.
  const raw = await readTextCapped(req, MAX_FORM_BYTES);
  if (raw instanceof Response) return loginError(req, "sso_invalid");
  const form = new URLSearchParams(raw);
  const relay = verifyTransient<{ r: string; n?: string }>("saml", String(form.get("RelayState") ?? ""));
  if (!relay) return loginError(req, "sso_expired");
  // 3.11.2: only the browser that started this sign-in may finish it (login
  // CSRF), and each RelayState finishes one sign-in.
  const store = await cookies();
  const nonce = store.get(SAML_BROWSER_COOKIE)?.value;
  store.delete(SAML_BROWSER_COOKIE);
  if (!sameBrowser(nonce, relay.n)) return loginError(req, "sso_expired");
  if (!(await markOnce("saml-relay", relay.n!, 20 * 60 * 1000))) return loginError(req, "sso_expired");
  const samlResponse = form.get("SAMLResponse");
  if (typeof samlResponse !== "string" || !samlResponse || samlResponse.length > MAX_FORM_BYTES) return loginError(req, "sso_invalid");
  let who;
  try {
    who = await finishSaml(appOrigin(req), samlResponse);
  } catch (err) {
    await auditAuth({
      action: "auth.login",
      outcome: "denied",
      errorCode: "SSO_INVALID",
      actor: { type: "human", userId: "anonymous", role: "customer", assurance: "asserted" },
      ...requestInfo(req.headers),
      detail: { protocol: "saml", why: String((err as Error)?.message ?? err).slice(0, 200) },
    });
    return loginError(req, "sso_invalid");
  }
  return completeSignIn(req, who, relay.r);
}
