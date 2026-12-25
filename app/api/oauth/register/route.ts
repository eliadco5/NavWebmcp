// POST /api/oauth/register — OAuth 2.0 Dynamic Client Registration (RFC 7591),
// NavWebMcp 2.12.0. Deprecated by MCP 2026-07-28 in favour of Client ID
// Metadata Documents, and kept because many MCP clients still register this
// way. Open (no initial access token), so it is throttled per IP.
import { NextRequest } from "next/server";
import { readJsonCapped } from "@/lib/http-limits";
import { requestInfo } from "@/lib/management/auth";
import { consumeRateLimit } from "@/lib/rate-limit";
import { oauthEnabled } from "@/lib/oauth/config";
import { ClientError, RegistrationRequest, registerClient } from "@/lib/oauth/clients";

export const dynamic = "force-dynamic";
const HEADERS = { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" };

export async function POST(req: NextRequest) {
  if (!oauthEnabled()) return Response.json({ error: "invalid_request", error_description: "OAuth is turned off." }, { status: 404, headers: HEADERS });
  // 3.11.4: one atomic count per registration, so parallel requests from one
  // address can't all pass a check made before counting; and a global bound,
  // so unused registrations (which expire on their own) stay few.
  const ip = requestInfo(req.headers).ip;
  for (const [key, max] of [[`dcr:${ip ?? "unknown"}`, 10], ["dcr:all", 500]] as const) {
    const r = await consumeRateLimit(key, max, 3600);
    if (!r.allowed) {
      return Response.json({ error: "invalid_request", error_description: "Too many registrations; try again later." },
        { status: 429, headers: { ...HEADERS, "Retry-After": String(Math.ceil(r.retryAfterMs / 1000)) } });
    }
  }
  const raw = await readJsonCapped(req, 8 * 1024);
  if (raw instanceof Response) return raw;
  const parsed = RegistrationRequest.safeParse(raw);
  if (!parsed.success) {
    return Response.json({ error: "invalid_client_metadata", error_description: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }, { status: 400, headers: HEADERS });
  }
  try {
    const { client, secret } = await registerClient(parsed.data);
    return Response.json({
      client_id: client.clientId,
      ...(secret && { client_secret: secret, client_secret_expires_at: 0 }),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: client.name,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: client.authMethod,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }, { status: 201, headers: HEADERS });
  } catch (err) {
    if (err instanceof ClientError) return Response.json({ error: err.code, error_description: err.message }, { status: 400, headers: HEADERS });
    throw err;
  }
}

export function OPTIONS() {
  return new Response(null, { headers: { ...HEADERS, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" } });
}
