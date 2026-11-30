// GET /api/auth/saml/metadata — this app's SAML service provider metadata
// (NavWebMcp 2.11.0): its entity id and ACS URL, for the IdP's administrator.
import { NextRequest } from "next/server";
import { samlSettings } from "@/lib/access/config";
import { samlClient } from "@/lib/access/saml";
import { appOrigin } from "@/lib/access/signin";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  if (!samlSettings()) return Response.json({ error: "SAML is not configured." }, { status: 404 });
  const xml = samlClient(appOrigin(req)).generateServiceProviderMetadata(null, null);
  return new Response(xml, { headers: { "Content-Type": "application/samlmetadata+xml; charset=utf-8" } });
}
