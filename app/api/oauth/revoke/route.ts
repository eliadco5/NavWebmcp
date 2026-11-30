// POST /api/oauth/revoke — token revocation (RFC 7009), NavWebMcp 2.12.0.
// Revoking either token ends the connection (the agent client) behind it.
// Unknown or foreign tokens get the same 200, as the RFC asks.
import { NextRequest } from "next/server";
import { oauthEnabled } from "@/lib/oauth/config";
import { authenticateClient, getOAuthClient } from "@/lib/oauth/clients";
import { revokeToken } from "@/lib/oauth/grants";

export const dynamic = "force-dynamic";
const HEADERS = { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" };

export async function POST(req: NextRequest) {
  if (!oauthEnabled()) return new Response(null, { status: 404 });
  const form = new URLSearchParams(await req.text());
  const header = req.headers.get("authorization");
  const [id, secret] = header?.startsWith("Basic ")
    ? Buffer.from(header.slice(6), "base64").toString("utf8").split(":").map(decodeURIComponent)
    : [form.get("client_id") ?? "", form.get("client_secret") ?? undefined];
  let client;
  try {
    client = await getOAuthClient(id ?? "");
  } catch {
    return Response.json({ error: "invalid_client" }, { status: 401, headers: HEADERS });
  }
  if (!authenticateClient(client, secret)) return Response.json({ error: "invalid_client" }, { status: 401, headers: HEADERS });
  await revokeToken(form.get("token") ?? "", client);
  return new Response(null, { status: 200, headers: HEADERS });
}
