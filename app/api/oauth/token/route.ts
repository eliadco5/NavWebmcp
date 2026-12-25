// POST /api/oauth/token — the token endpoint (NavWebMcp 2.12.0):
// grant_type=authorization_code (PKCE, exact redirect_uri, resource) and
// grant_type=refresh_token (rotation; reuse revokes the connection), and since
// 2.13.0 the JWT bearer grant with the organisation's ID-JAG (enterprise-managed
// authorization, lib/oauth/id-jag.ts). Since 3.11.0, grant_type=client_credentials
// for service clients, which may also authenticate with a JWT assertion
// (private_key_jwt; lib/oauth/client-credentials.ts).
// Form-encoded, RFC 6749 errors, never cached.
import { NextRequest } from "next/server";
import { requestInfo } from "@/lib/management/auth";
import { withRequestSeen } from "@/lib/audit";
import { auditOAuthRefusal } from "@/lib/audit/refusals";
import { readTextCapped } from "@/lib/http-limits";
import { oauthEnabled } from "@/lib/oauth/config";
import { ClientError, authenticateClient, getOAuthClient, noteClientUsed } from "@/lib/oauth/clients";
import { OAuthError, redeemCode, refresh } from "@/lib/oauth/grants";
import { JWT_BEARER_GRANT, redeemAssertion } from "@/lib/oauth/id-jag";
import {
  CLIENT_ASSERTION_TYPE, CLIENT_CREDENTIALS_GRANT, clientCredentials as grantClientCredentials, verifyClientAssertion,
} from "@/lib/oauth/client-credentials";

/** The client a JWT assertion names (its sub), unverified: only to look the client up. */
function assertionSubject(assertion: string): string {
  try {
    const sub = (JSON.parse(Buffer.from(assertion.split(".")[1] ?? "", "base64url").toString("utf8")) as { sub?: unknown }).sub;
    return typeof sub === "string" ? sub : "";
  } catch {
    return "";
  }
}

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store", Pragma: "no-cache", "Access-Control-Allow-Origin": "*" };

function oauthError(error: string, description: string, status = 400): Response {
  return Response.json({ error, error_description: description }, { status, headers: HEADERS });
}

/** client_id and secret from Basic auth or the form (RFC 6749 §2.3.1). */
function clientCredentials(req: NextRequest, form: URLSearchParams): { id: string; secret?: string } {
  const header = req.headers.get("authorization");
  if (header?.startsWith("Basic ")) {
    const [id, secret] = Buffer.from(header.slice(6), "base64").toString("utf8").split(":");
    return { id: decodeURIComponent(id ?? ""), secret: decodeURIComponent(secret ?? "") };
  }
  return { id: form.get("client_id") ?? "", secret: form.get("client_secret") ?? undefined };
}

export async function POST(req: NextRequest) {
  // 3.13.1 (security P10): every event written while handling it carries the
  // caller's address and user agent; every refusal is on the record (bounded).
  const seen = requestInfo(req.headers);
  return withRequestSeen(seen, () => handle(req, seen));
}

async function handle(req: NextRequest, seen: { ip?: string; userAgent?: string }): Promise<Response> {
  if (!oauthEnabled()) return oauthError("invalid_request", "OAuth is turned off.", 404);
  // 3.11.3: the bytes actually received are counted, not only the declared length.
  const body = await readTextCapped(req, 16 * 1024);
  if (body instanceof Response) return oauthError("invalid_request", "Request too large.", 413);
  const form = new URLSearchParams(body);
  // 3.11.0: a JWT client assertion (RFC 7523 §2.2) names its client in sub.
  const assertion = form.get("client_assertion");
  const assertionType = form.get("client_assertion_type");
  if (assertion !== null && assertionType !== CLIENT_ASSERTION_TYPE) {
    return oauthError("invalid_request", `client_assertion_type must be ${CLIENT_ASSERTION_TYPE}.`);
  }
  const creds = assertion !== null ? { id: form.get("client_id") || assertionSubject(assertion) } : clientCredentials(req, form);
  let serviceName: string | undefined;
  const refused = async (error: string, description: string, status = 400) => {
    await auditOAuthRefusal({ endpoint: "token", error, clientId: creds.id, grantType: form.get("grant_type") ?? undefined, ...(serviceName && { service: serviceName }), ...seen });
    return oauthError(error, description, status);
  };
  let client;
  try {
    client = await getOAuthClient(creds.id, requestInfo(req.headers).ip);
  } catch (err) {
    if (err instanceof ClientError && err.code === "too_many_requests") return refused("invalid_request", err.message, 429);
    return refused("invalid_client", err instanceof ClientError ? err.message : "Unknown client.", 401);
  }

  try {
    if (assertion !== null) await verifyClientAssertion(client, assertion);
    else if (!authenticateClient(client, creds.secret)) return refused("invalid_client", "Client authentication failed.", 401);
    // 3.11.4: a registered client in use is kept; an unused one expires.
    // 3.13.2 (scan 2026-12-25): "in use" means a grant that succeeded (a code
    // redeemed, a refresh), never just naming the client here.
    const used = async <T>(tokens: T): Promise<T> => { await noteClientUsed(client); return tokens; };
    if (client.kind === "service") serviceName = client.service?.id;
    const grant = form.get("grant_type");
    // 3.11.0: a service client gets service tokens, and nothing else.
    if (client.kind === "service" && grant !== CLIENT_CREDENTIALS_GRANT) {
      return refused("unauthorized_client", "A service client may only use grant_type=client_credentials.");
    }
    if (grant === CLIENT_CREDENTIALS_GRANT) {
      const tokens = await grantClientCredentials(client, form.get("scope") ?? undefined, form.get("resource") ?? undefined, {
        ip: req.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? undefined, userAgent: req.headers.get("user-agent") ?? undefined,
      });
      return Response.json(tokens, { headers: HEADERS });
    }
    if (grant === "authorization_code") {
      const tokens = await used(await redeemCode(form.get("code") ?? "", client, form.get("redirect_uri") ?? "", form.get("code_verifier") ?? "", form.get("resource") ?? undefined));
      return Response.json(tokens, { headers: HEADERS });
    }
    if (grant === "refresh_token") {
      return Response.json(await used(await refresh(form.get("refresh_token") ?? "", client)), { headers: HEADERS });
    }
    if (grant === JWT_BEARER_GRANT) {
      const tokens = await used(await redeemAssertion(form.get("assertion") ?? "", client, form.get("scope") ?? undefined, form.get("resource") ?? undefined));
      return Response.json(tokens, { headers: HEADERS });
    }
    return refused("unsupported_grant_type", "Use authorization_code, refresh_token, the JWT bearer grant with an ID-JAG, or client_credentials (service clients).");
  } catch (err) {
    if (err instanceof OAuthError) return refused(err.code, err.message, err.status);
    console.warn("[oauth] token endpoint failed:", err);
    return refused("server_error", "Unexpected failure; try again.", 500);
  }
}

export function OPTIONS() {
  return new Response(null, { headers: { ...HEADERS, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization" } });
}
