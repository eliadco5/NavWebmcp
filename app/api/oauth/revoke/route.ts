// POST /api/oauth/revoke — token revocation (RFC 7009), NavWebMcp 2.12.0.
// Revoking either token ends the connection (the agent client) behind it.
// Unknown or foreign tokens get the same 200, as the RFC asks.
import { NextRequest } from "next/server";
import { requestInfo } from "@/lib/management/auth";
import { readTextCapped } from "@/lib/http-limits";
import { oauthEnabled } from "@/lib/oauth/config";
import { ClientError, authenticateClient, getOAuthClient } from "@/lib/oauth/clients";
import { OAuthError, revokeToken } from "@/lib/oauth/grants";
import { withRequestSeen } from "@/lib/audit";
import { auditOAuthRefusal } from "@/lib/audit/refusals";

export const dynamic = "force-dynamic";
const HEADERS = { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" };

export async function POST(req: NextRequest) {
  if (!oauthEnabled()) return new Response(null, { status: 404 });
  // 3.11.3: read at most 16 KB, whatever the client declares.
  const body = await readTextCapped(req, 16 * 1024);
  if (body instanceof Response) return Response.json({ error: "invalid_request", error_description: "Request too large." }, { status: 413, headers: HEADERS });
  const form = new URLSearchParams(body);
  const header = req.headers.get("authorization");
  const [id, secret] = header?.startsWith("Basic ")
    ? Buffer.from(header.slice(6), "base64").toString("utf8").split(":").map(decodeURIComponent)
    : [form.get("client_id") ?? "", form.get("client_secret") ?? undefined];
  let client;
  try {
    client = await getOAuthClient(id ?? "", requestInfo(req.headers).ip);
  } catch (err) {
    if (err instanceof ClientError && err.code === "too_many_requests") return Response.json({ error: "invalid_request", error_description: err.message }, { status: 429, headers: { ...HEADERS, "Retry-After": "60" } });
    await auditOAuthRefusal({ endpoint: "revoke", error: "invalid_client", clientId: id ?? "", ...requestInfo(req.headers) });
    return Response.json({ error: "invalid_client" }, { status: 401, headers: HEADERS });
  }
  if (!authenticateClient(client, secret)) {
    // 3.13.1 (security P10): a failed client authentication is on the record (bounded).
    await auditOAuthRefusal({ endpoint: "revoke", error: "invalid_client", clientId: id ?? "", ...requestInfo(req.headers) });
    return Response.json({ error: "invalid_client" }, { status: 401, headers: HEADERS });
  }
  try {
    await withRequestSeen(requestInfo(req.headers), () => revokeToken(form.get("token") ?? "", client));
  } catch (err) {
    // 3.12.2 (security P7): not stored yet; RFC 7009 §2.2.1: 503, retry.
    if (err instanceof OAuthError) return Response.json({ error: err.code, error_description: err.message }, { status: err.status, headers: { ...HEADERS, "Retry-After": "5" } });
    throw err;
  }
  return new Response(null, { status: 200, headers: HEADERS });
}
