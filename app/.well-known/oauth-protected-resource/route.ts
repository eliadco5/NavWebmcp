import { ALL_SCOPES } from "@/lib/auth";
import { MCP_RESOURCE } from "@/lib/auth-tokens";
import { issuer, oauthEnabled } from "@/lib/oauth/config";

/**
 * RFC 9728 Protected Resource Metadata. MCP clients use it to find the
 * authorization server. Since 2.12.0 that is this app itself (see
 * /.well-known/oauth-authorization-server); with OAUTH_ENABLED=false the list is
 * empty and agents use a token pasted from the Agent tab, as before.
 *
 * Also served at /.well-known/oauth-protected-resource/api/mcp (the
 * path-suffixed form for the /api/mcp resource), by the route next to this one.
 */
export function GET() {
  const metadata = {
    resource: MCP_RESOURCE,
    authorization_servers: oauthEnabled() ? [issuer()] : [],
    // RFC 9728: the minimal set for basic use; write is asked for when needed.
    scopes_supported: ALL_SCOPES.filter((s) => s === "booking:read" || s === "booking:write"),
    bearer_methods_supported: ["header"],
    resource_name: "NavWebMcp booking",
    resource_documentation: "https://github.com/anthropics/webmcp",
  };

  return new Response(JSON.stringify(metadata), {
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",  // CORS for MCP clients per spec
      "Cache-Control": "no-store",
    },
  });
}

export function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    },
  });
}
