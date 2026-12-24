// RFC 8414 Authorization Server Metadata (NavWebMcp 2.12.0): how an MCP client
// talks to this app's own authorization server.
import { ENDPOINTS, issuer, oauthEnabled, refreshTokensEnabled } from "@/lib/oauth/config";
import { SUPPORTED_SCOPES } from "@/lib/oauth/grants";
import { EMA_EXTENSION_ID, ID_JAG_PROFILE, JWT_BEARER_GRANT, emaEnabled } from "@/lib/oauth/id-jag";
import { CLIENT_CREDENTIALS_EXTENSION_ID, CLIENT_CREDENTIALS_GRANT, clientCredentialsEnabled } from "@/lib/oauth/client-credentials";
import { ASSERTION_ALGORITHMS } from "@/lib/oauth/service-clients";

export const dynamic = "force-dynamic";

export function GET() {
  if (!oauthEnabled()) return Response.json({ error: "not_found" }, { status: 404 });
  const iss = issuer();
  const ema = emaEnabled();
  // 3.11.0: services get their own tokens (client credentials, io.modelcontextprotocol/oauth-client-credentials).
  const cc = clientCredentialsEnabled();
  const extensions = { ...(ema && { [EMA_EXTENSION_ID]: {} }), ...(cc && { [CLIENT_CREDENTIALS_EXTENSION_ID]: {} }) };
  const metadata = {
    issuer: iss,
    authorization_endpoint: `${iss}${ENDPOINTS.authorize}`,
    token_endpoint: `${iss}${ENDPOINTS.token}`,
    registration_endpoint: `${iss}${ENDPOINTS.register}`,
    revocation_endpoint: `${iss}${ENDPOINTS.revoke}`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: [
      "authorization_code", ...(refreshTokensEnabled() ? ["refresh_token"] : []), ...(ema ? [JWT_BEARER_GRANT] : []), ...(cc ? [CLIENT_CREDENTIALS_GRANT] : []),
    ],
    // 2.13.0: enterprise-managed authorization (draft-ietf-oauth-identity-assertion-authz-grant §7.2).
    ...(ema && { authorization_grant_profiles_supported: [ID_JAG_PROFILE] }),
    ...(Object.keys(extensions).length && { extensions }),
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic", ...(cc ? ["private_key_jwt"] : [])],
    ...(cc && { token_endpoint_auth_signing_alg_values_supported: [...ASSERTION_ALGORITHMS] }),
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [...SUPPORTED_SCOPES],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${iss}/docs/protocol.md`,
  };
  return new Response(JSON.stringify(metadata), {
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" },
  });
}

export function OPTIONS() {
  return new Response(null, { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" } });
}
