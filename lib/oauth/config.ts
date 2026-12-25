// The app's own OAuth 2.1 authorization server (NavWebMcp 2.12.0). Settings,
// read at call time.
//
// MCP clients that connect without a token discover it through the protected
// resource metadata, sign the person in in a browser (PKCE), and get a short
// access token plus, optionally, a rotating refresh token. Pasted tokens from
// the Agent tab keep working alongside.
import { MCP_RESOURCE } from "@/lib/auth-tokens";
import { TOKEN_TTL_S } from "@navwebmcp/server";

function int(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
}

/** OAUTH_ENABLED=false turns the authorization server off (pasted tokens only, as before 2.12.0). */
export function oauthEnabled(): boolean {
  return process.env.OAUTH_ENABLED !== "false";
}

/** The issuer: this app's origin (the MCP resource's), or OAUTH_ISSUER. Stable
 *  across instances and deployments, like MCP_RESOURCE. */
export function issuer(): string {
  return (process.env.OAUTH_ISSUER || new URL(MCP_RESOURCE).origin).replace(/\/$/, "");
}

/** Access token lifetime: OAUTH_ACCESS_TOKEN_TTL_SECONDS, default 1 hour, 15 min to 8 h. */
export function accessTokenTtlS(): number {
  return int("OAUTH_ACCESS_TOKEN_TTL_SECONDS", 60 * 60, TOKEN_TTL_S.min, TOKEN_TTL_S.max);
}

/** Refresh tokens: on unless OAUTH_REFRESH_TOKENS=false. */
export function refreshTokensEnabled(): boolean {
  return process.env.OAUTH_REFRESH_TOKENS !== "false";
}

/** How long a refresh token lives unused: OAUTH_REFRESH_TOKEN_TTL_SECONDS,
 *  default 30 days, 1 hour to 90 days. Each use issues a new one. */
export function refreshTokenTtlS(): number {
  return int("OAUTH_REFRESH_TOKEN_TTL_SECONDS", 30 * 24 * 60 * 60, 60 * 60, 90 * 24 * 60 * 60);
}

/** 3.11.2: how long a refresh chain lives at most, from the consent (or the
 *  sign-in) behind it, however often it is refreshed:
 *  OAUTH_REFRESH_CHAIN_MAX_SECONDS, default 90 days, 1 hour to 365 days. */
export function refreshChainMaxS(): number {
  return int("OAUTH_REFRESH_CHAIN_MAX_SECONDS", 90 * 24 * 60 * 60, 60 * 60, 365 * 24 * 60 * 60);
}

/** 3.11.2: with IDP_PERMISSIONS_SOURCE=claims, how old the groups from a
 *  person's last SSO sign-in may be and still authorise a refresh:
 *  IDP_CLAIMS_MAX_AGE_SECONDS, default 7 days, 1 hour to 90 days. Older, the
 *  person signs in through the IdP again first. */
export function claimsMaxAgeS(): number {
  return int("IDP_CLAIMS_MAX_AGE_SECONDS", 7 * 24 * 60 * 60, 60 * 60, 90 * 24 * 60 * 60);
}

/** OAUTH_TRUSTED_CLIENT_HOSTS (optional): only these hosts may be CIMD client
 *  ids. Unset: any https host that passes the SSRF checks. */
export function trustedClientHosts(): string[] | null {
  const raw = process.env.OAUTH_TRUSTED_CLIENT_HOSTS;
  if (!raw) return null;
  return raw.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
}

export const ENDPOINTS = {
  authorize: "/oauth/authorize",
  token: "/api/oauth/token",
  register: "/api/oauth/register",
  revoke: "/api/oauth/revoke",
} as const;
