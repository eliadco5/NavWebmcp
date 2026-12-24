// The client credentials grant for services (NavWebMcp 3.11.0;
// io.modelcontextprotocol/oauth-client-credentials). Server-only.
//
// A service client (lib/oauth/service-clients.ts) authenticates at the token
// endpoint with a JWT assertion (RFC 7523 §2.2, private_key_jwt) or its
// secret, and asks for grant_type=client_credentials. It gets a short-lived
// service token, the same `svc.` token an admin can mint by hand (3.9.0): the
// same claims, revocation, limits and owner approvals. No person is involved
// and no refresh token is issued: the service asks again when it expires.
//
// The token works on /api/service/call (every listed operation, internal ones
// included) and on the MCP endpoint (its listed public operations only).
import { createLocalJWKSet, decodeProtectedHeader, errors as joseErrors, jwtVerify, type JWTPayload, type JSONWebKeySet } from "jose";
import { MCP_RESOURCE, issueServiceToken, claimsForServiceToken, serviceTokensEnabled } from "@/lib/auth-tokens";
import { auditAuth } from "@/lib/audit";
import { markOnce } from "@/lib/one-use";
import { GuardedFetchError, guardedRequest } from "@/lib/net/guarded-fetch";
import { ENDPOINTS, issuer } from "./config";
import type { OAuthClient } from "./clients";
import { OAuthError, type TokenResponse } from "./grants";
import { ASSERTION_ALGORITHMS } from "./service-clients";

export const CLIENT_CREDENTIALS_GRANT = "client_credentials";
export const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
export const CLIENT_CREDENTIALS_EXTENSION_ID = "io.modelcontextprotocol/oauth-client-credentials";
/** The longest a client assertion may live (exp − now, and exp − iat). */
export const MAX_CLIENT_ASSERTION_LIFETIME_S = 5 * 60;
const CLOCK_SKEW_S = 60;
const JWKS_CACHE_MS = 5 * 60 * 1000;

/** The service route's URL, the other resource a service token is for. */
export function serviceRouteResource(): string {
  return `${new URL(MCP_RESOURCE).origin}/api/service/call`;
}

/** OAUTH_SERVICE_TOKEN_TTL_SECONDS: default 15 minutes, 1 minute to 1 hour. */
export function serviceAccessTokenTtlS(): number {
  const n = Number(process.env.OAUTH_SERVICE_TOKEN_TTL_SECONDS);
  return Number.isFinite(n) && process.env.OAUTH_SERVICE_TOKEN_TTL_SECONDS ? Math.min(3600, Math.max(60, Math.floor(n))) : 15 * 60;
}

/** On unless OAUTH_CLIENT_CREDENTIALS=false, and only where service tokens can be signed. */
export function clientCredentialsEnabled(): boolean {
  return process.env.OAUTH_CLIENT_CREDENTIALS !== "false" && serviceTokensEnabled();
}

declare global {
  // eslint-disable-next-line no-var
  var __serviceJwks: Map<string, { at: number; set: ReturnType<typeof createLocalJWKSet> }> | undefined;
}

/** A jwks_uri's keys, through the SSRF-guarded fetch, cached for 5 minutes. */
async function remoteKeys(uri: string, now: number): Promise<ReturnType<typeof createLocalJWKSet>> {
  const cache = (globalThis.__serviceJwks ??= new Map());
  const hit = cache.get(uri);
  if (hit && now - hit.at < JWKS_CACHE_MS) return hit.set;
  let body: JSONWebKeySet;
  try {
    const res = await guardedRequest(new URL(uri), { headers: { Accept: "application/json" }, timeoutMs: 3000 });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    body = JSON.parse(res.body) as JSONWebKeySet;
    if (!Array.isArray(body?.keys)) throw new Error("no keys");
  } catch (err) {
    const why = err instanceof GuardedFetchError ? err.message : (err as Error).message;
    throw new OAuthError("invalid_client", `The client's jwks_uri could not be read (${why}).`, 401);
  }
  const set = createLocalJWKSet(body);
  cache.set(uri, { at: now, set });
  return set;
}

/** The audiences a client assertion may name: the token endpoint, or the issuer. */
function audienceOk(aud: JWTPayload["aud"]): boolean {
  const n = (s: string) => s.replace(/\/$/, "");
  const ok = new Set([n(`${issuer()}${ENDPOINTS.token}`), n(issuer())]);
  const list = Array.isArray(aud) ? aud : aud === undefined ? [] : [aud];
  return list.length > 0 && list.some((a) => ok.has(n(a)));
}

/**
 * Authenticate `client` by its JWT assertion (RFC 7523 §3): iss and sub are
 * its client_id, aud is this token endpoint (or the issuer), signed with one of
 * its keys under an asymmetric algorithm, short-lived, and used once (by jti,
 * on any instance). Throws OAuthError invalid_client.
 */
export async function verifyClientAssertion(client: OAuthClient, assertion: string, now = Date.now()): Promise<void> {
  const bad = (why: string) => new OAuthError("invalid_client", why, 401);
  if (client.kind !== "service" || client.authMethod !== "private_key_jwt") throw bad("This client doesn't authenticate with a JWT assertion.");
  let alg: string | undefined;
  try {
    alg = decodeProtectedHeader(assertion).alg;
  } catch {
    throw bad("client_assertion is not a JWT.");
  }
  if (!alg || !(ASSERTION_ALGORITHMS as readonly string[]).includes(alg)) throw bad("client_assertion must be signed with an asymmetric algorithm (RS*, PS*, ES* or EdDSA).");
  const keys = client.jwks ? createLocalJWKSet(client.jwks as JSONWebKeySet) : client.jwksUri ? await remoteKeys(client.jwksUri, now) : undefined;
  if (!keys) throw bad("This client has no keys registered.");
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(assertion, keys, {
      issuer: client.clientId,
      subject: client.clientId,
      algorithms: [...ASSERTION_ALGORITHMS],
      requiredClaims: ["exp", "jti", "aud"],
      clockTolerance: CLOCK_SKEW_S,
      currentDate: new Date(now),
    }));
  } catch (err) {
    if (err instanceof joseErrors.JWTExpired) throw bad("client_assertion expired; sign a new one.");
    if (err instanceof joseErrors.JOSEError) throw bad(`client_assertion was not accepted: ${err.code}.`);
    throw err;
  }
  if (!audienceOk(payload.aud)) throw bad(`client_assertion's aud must be ${issuer()}${ENDPOINTS.token}.`);
  const exp = payload.exp ?? 0;
  if (exp - now / 1000 > MAX_CLIENT_ASSERTION_LIFETIME_S + CLOCK_SKEW_S) throw bad(`client_assertion must expire within ${MAX_CLIENT_ASSERTION_LIFETIME_S} s.`);
  if (payload.iat !== undefined && exp - payload.iat > MAX_CLIENT_ASSERTION_LIFETIME_S) throw bad(`client_assertion lives longer than ${MAX_CLIENT_ASSERTION_LIFETIME_S} s.`);
  if (payload.iat !== undefined && payload.iat > now / 1000 + CLOCK_SKEW_S) throw bad("client_assertion was issued in the future.");
  const ttlMs = Math.max(1000, exp * 1000 - now + CLOCK_SKEW_S * 1000);
  if (!(await markOnce("client-assertion", `${client.clientId}|${payload.jti}`, ttlMs, now))) {
    throw bad("This client_assertion was already used; sign a new one (a fresh jti) for each request.");
  }
}

const sameResource = (a: string, b: string) => a.replace(/\/$/, "").toLowerCase() === b.replace(/\/$/, "").toLowerCase();

/**
 * grant_type=client_credentials for an authenticated service client. `scope`
 * (optional): space-separated operation names, narrowing its list. `resource`
 * (optional): this MCP server or the service route.
 */
export async function clientCredentials(
  client: OAuthClient, scope: string | undefined, resource: string | undefined, info: { ip?: string; userAgent?: string } = {},
): Promise<TokenResponse> {
  const service = client.service;
  const actor = { type: "system" as const, userId: `service:${service?.id ?? client.clientId}`, role: "customer" as const, assurance: "verified" as const, ...(service && { service: { id: service.id } }) };
  const refuse = async (err: OAuthError) => {
    await auditAuth({
      action: "auth.service_token_issued", outcome: "denied", errorCode: err.code, actor, channel: "service",
      ip: info.ip, userAgent: info.userAgent, target: { type: "service", id: service?.id ?? client.clientId },
      detail: { oauthClientId: client.clientId, reason: err.message },
    });
    return err;
  };
  if (client.kind !== "service" || !service) throw await refuse(new OAuthError("unauthorized_client", "Only a service client registered by an admin may use client_credentials."));
  if (!clientCredentialsEnabled()) throw await refuse(new OAuthError("unsupported_grant_type", "The client credentials grant is turned off on this server."));
  if (resource && !sameResource(resource, MCP_RESOURCE) && !sameResource(resource, serviceRouteResource())) {
    throw await refuse(new OAuthError("invalid_target", `This server issues service tokens for ${MCP_RESOURCE} and ${serviceRouteResource()} only.`));
  }
  let operations = service.operations;
  if (scope && scope.trim()) {
    const asked = [...new Set(scope.trim().split(/\s+/))];
    const outside = asked.filter((o) => !service.operations.includes(o));
    if (outside.length) throw await refuse(new OAuthError("invalid_scope", `Not on this client's list: ${outside.join(", ")}. Its scope is the operation names it may call.`));
    operations = asked.sort();
  }
  const ttl = serviceAccessTokenTtlS();
  const token = issueServiceToken(service.id, operations, { expiresInS: ttl, owner: service.owner });
  const claims = claimsForServiceToken(token)!;
  await auditAuth({
    action: "auth.service_token_issued", outcome: "success", actor, channel: "service",
    ip: info.ip, userAgent: info.userAgent, target: { type: "service", id: service.id },
    detail: { oauthClientId: client.clientId, authMethod: client.authMethod, operations, expiresAt: new Date(claims.exp).toISOString() },
  });
  return { access_token: token, token_type: "Bearer", expires_in: ttl, scope: operations.join(" ") };
}
