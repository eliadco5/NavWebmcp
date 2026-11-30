// POST /api/oauth/token — the token endpoint (NavWebMcp 2.12.0):
// grant_type=authorization_code (PKCE, exact redirect_uri, resource) and
// grant_type=refresh_token (rotation; reuse revokes the connection), and since
// 2.13.0 the JWT bearer grant with the organisation's ID-JAG (enterprise-managed
// authorization, lib/oauth/id-jag.ts).
// Form-encoded, RFC 6749 errors, never cached.
import { NextRequest } from "next/server";
import { oauthEnabled } from "@/lib/oauth/config";
import { ClientError, authenticateClient, getOAuthClient } from "@/lib/oauth/clients";
import { OAuthError, redeemCode, refresh } from "@/lib/oauth/grants";
import { JWT_BEARER_GRANT, redeemAssertion } from "@/lib/oauth/id-jag";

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
  if (!oauthEnabled()) return oauthError("invalid_request", "OAuth is turned off.", 404);
  if (Number(req.headers.get("content-length") ?? 0) > 16 * 1024) return oauthError("invalid_request", "Request too large.");
  const form = new URLSearchParams(await req.text());
  const creds = clientCredentials(req, form);
  let client;
  try {
    client = await getOAuthClient(creds.id);
  } catch (err) {
    return oauthError("invalid_client", err instanceof ClientError ? err.message : "Unknown client.", 401);
  }
  if (!authenticateClient(client, creds.secret)) return oauthError("invalid_client", "Client authentication failed.", 401);

  try {
    const grant = form.get("grant_type");
    if (grant === "authorization_code") {
      const tokens = await redeemCode(form.get("code") ?? "", client, form.get("redirect_uri") ?? "", form.get("code_verifier") ?? "", form.get("resource") ?? undefined);
      return Response.json(tokens, { headers: HEADERS });
    }
    if (grant === "refresh_token") {
      return Response.json(await refresh(form.get("refresh_token") ?? "", client), { headers: HEADERS });
    }
    if (grant === JWT_BEARER_GRANT) {
      const tokens = await redeemAssertion(form.get("assertion") ?? "", client, form.get("scope") ?? undefined, form.get("resource") ?? undefined);
      return Response.json(tokens, { headers: HEADERS });
    }
    return oauthError("unsupported_grant_type", "Use authorization_code, refresh_token or the JWT bearer grant with an ID-JAG.");
  } catch (err) {
    if (err instanceof OAuthError) return oauthError(err.code, err.message, err.status);
    console.warn("[oauth] token endpoint failed:", err);
    return oauthError("server_error", "Unexpected failure; try again.", 500);
  }
}

export function OPTIONS() {
  return new Response(null, { headers: { ...HEADERS, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization" } });
}
