// GET /oauth/authorize — the OAuth authorization endpoint (NavWebMcp 2.12.0).
//
// Validates the request (client, exact redirect URI, PKCE S256, resource),
// sends a person who isn't signed in to /login and back here, then shows the
// consent screen with the validated request sealed so it can't be altered.
// Errors that can't safely go back to the client are shown on our own page.
import { NextRequest } from "next/server";
import { requestInfo } from "@/lib/management/auth";
import { cookies } from "next/headers";
import { SESSION_COOKIE } from "@/lib/constants";
import { sessionForCookie } from "@/lib/auth-tokens";
import { issuer, oauthEnabled } from "@/lib/oauth/config";
import { checkAuthorizeRequest, sealRequest } from "@/lib/oauth/grants";
import { appOrigin } from "@/lib/access/signin";

export const dynamic = "force-dynamic";

function errorPage(description: string, status = 400): Response {
  const esc = description.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Can't connect</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;color:#111"><h1 style="font-size:1.2rem">This agent can't connect</h1><p>${esc}</p><p style="color:#6b7280">Nothing was shared. You can close this tab.</p></body>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
  );
}

export async function GET(req: NextRequest) {
  if (!oauthEnabled()) return errorPage("Sign-in for agents is turned off on this server.", 404);
  const check = await checkAuthorizeRequest(req.nextUrl.searchParams, issuer(), requestInfo(req.headers).ip);
  if (!check.ok) return check.redirect ? Response.redirect(check.redirect, 302) : errorPage(check.description);

  const raw = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!raw || !sessionForCookie(raw)) {
    const back = `${req.nextUrl.pathname}${req.nextUrl.search}`;
    return Response.redirect(`${appOrigin(req)}/login?returnTo=${encodeURIComponent(back)}`, 302);
  }
  const consent = new URL("/oauth/consent", appOrigin(req));
  consent.searchParams.set("req", sealRequest(check.request));
  return Response.redirect(consent, 302);
}
