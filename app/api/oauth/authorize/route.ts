// POST /api/oauth/authorize — the person's decision on the consent screen
// (NavWebMcp 2.12.0). Answers { redirect } with the code (and state, iss), or
// with access_denied. Same-origin only; the request it acts on was sealed by
// GET /oauth/authorize.
import { NextRequest } from "next/server";
import { nonJsonRefusal } from "@/lib/http-origin";
import { cookies } from "next/headers";
import { z } from "zod";
import { readJsonCapped } from "@/lib/http-limits";
import { authenticateSession, requestInfo } from "@/lib/management/auth";
import { registry } from "@/lib/operations";
import { MODULE_DEFS } from "@/lib/modules";
import { TokenScopeSchema, accessOf, checkScope } from "@navwebmcp/server";
import { auditAuth, humanActor } from "@/lib/audit";
import { issuer, oauthEnabled } from "@/lib/oauth/config";
import { combineScopes, errorRedirect, mintCode, openRequest, scopeFromOAuth } from "@/lib/oauth/grants";
import { appOrigin } from "@/lib/access/signin";

export const dynamic = "force-dynamic";

const Body = z.object({ req: z.string().min(1).max(8000), approve: z.boolean(), scope: TokenScopeSchema.optional() }).strict();

const bad = (description: string, status = 400) => Response.json({ error: "invalid_request", error_description: description }, { status });

export async function POST(req: NextRequest) {
  if (!oauthEnabled()) return bad("OAuth is turned off.", 404);
  // A cross-site page must not be able to approve on the person's behalf
  // (3.11.2: nor send the decision as a simple, unpreflighted request).
  const origin = req.headers.get("origin");
  if (origin && origin !== appOrigin(req)) return bad("Cross-origin request.", 403);
  if (nonJsonRefusal(req)) return bad("Send the decision as application/json.", 415);

  const auth = await authenticateSession(await cookies(), requestInfo(req.headers));
  if (!auth.user) return bad("Sign in first.", 401);
  const raw = await readJsonCapped(req, 16 * 1024);
  if (raw instanceof Response) return raw;
  const parsed = Body.safeParse(raw);
  if (!parsed.success) return bad("Malformed decision.");
  const request = openRequest(parsed.data.req);
  if (!request) return bad("This request expired; start connecting the agent again.");

  const iss = issuer();
  const actor = humanActor(auth.user, auth.sid);
  if (!parsed.data.approve) {
    await auditAuth({ action: "auth.oauth_consent", outcome: "denied", errorCode: "access_denied", actor, ...requestInfo(req.headers), detail: { oauthClientId: request.clientId } });
    return Response.json({ redirect: errorRedirect(request.redirectUri, "access_denied", "The user declined.", request.state, iss) });
  }
  const scope = combineScopes(scopeFromOAuth(request.scope), parsed.data.scope);
  if (scope) {
    const problems = checkScope(scope, accessOf({ role: auth.user.role, principal: auth.user.principal }), registry, MODULE_DEFS.map((m) => m.path));
    if (problems.length) return bad(problems.map((p) => p.message).join(" "));
  }
  const code = mintCode(request, auth.user, auth.sid, scope);
  await auditAuth({ action: "auth.oauth_consent", outcome: "success", actor, ...requestInfo(req.headers), detail: { oauthClientId: request.clientId, ...(scope && { scope }) } });
  const back = new URL(request.redirectUri);
  back.searchParams.set("code", code);
  if (request.state) back.searchParams.set("state", request.state);
  back.searchParams.set("iss", iss);
  return Response.json({ redirect: back.href });
}
