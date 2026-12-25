// Authorization codes, access tokens and refresh tokens (NavWebMcp 2.12.0).
// Server-only.
//
// - The authorization request is validated once, then carried to the consent
//   POST signed, so nothing in it can be changed in between.
// - A code is signed, lives 60 s, is bound to the client, the redirect URI, the
//   PKCE challenge (S256 only) and the resource, and is redeemed once (on any
//   instance).
// - Redeeming it creates an agent client (kind "oauth"), revocable like any
//   other, and issues an access token: our usual signed agent token, audience
//   bound (RFC 8707), with the scope the person approved, for an hour by default.
// - A refresh token is random, stored hashed, and rotated on every use. Using
//   one twice (a sign it was stolen) revokes the agent client, which ends every
//   token of the chain. Revoking the agent client, or the session it came from,
//   ends refresh too.
import crypto from "node:crypto";
import { reserveClientSlot } from "@/lib/management/client-quota";
import { MCP_RESOURCE, claimsForToken, issueToken, newClientId, signTransient, verifyTransient } from "@/lib/auth-tokens";
import { getUserById, type Role, type User } from "@/lib/auth";
import { auditAuth } from "@/lib/audit";
import { getRecord, putRecord, putRecordIfAbsent, StoreUnavailable } from "@/lib/management/records";
import { getEnd, recordClient, revokeRecord } from "@/lib/management/sessions";
import { markOnce } from "@/lib/one-use";
import { resolveUser } from "@/lib/access/resolve";
import { permissionsSource } from "@/lib/access/config";
import { getIdpUser, isIdpUserId } from "@/lib/access/idp-users";
import { normaliseScope, type TokenScope } from "@navwebmcp/server";
import { accessTokenTtlS, claimsMaxAgeS, refreshChainMaxS, refreshTokenTtlS, refreshTokensEnabled, trustedClientHosts } from "./config";
import { ClientError, getOAuthClient, redirectUriMatches, type OAuthClient } from "./clients";

export const SUPPORTED_SCOPES = ["booking:read", "booking:write"] as const;
const CODE_TTL_MS = 60 * 1000;

export class OAuthError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

/** 3.12.2 (security P7): how a session or client ended; when the store can't
 *  say, the grant is refused for now (503), never issued unchecked. */
async function endOf(id: string) {
  try {
    return await getEnd(id);
  } catch (err) {
    if (err instanceof StoreUnavailable) throw new OAuthError("temporarily_unavailable", err.message, 503);
    throw err;
  }
}

/** The resource a token is for: the MCP endpoint, compared without a trailing slash. */
function sameResource(a: string, b: string): boolean {
  const n = (s: string) => s.replace(/\/$/, "").toLowerCase();
  return n(a) === n(b);
}

/** OAuth scopes the client asked for, as a token scope: no booking:write → read only. */
export function scopeFromOAuth(scope: string | undefined): TokenScope | undefined {
  if (!scope) return undefined;
  const parts = scope.split(/\s+/).filter(Boolean);
  if (parts.length && !parts.includes("booking:write")) return { permissions: ["read"] };
  return undefined;
}

/** Intersect the client's request with what the person chose on the consent screen. */
export function combineScopes(requested: TokenScope | undefined, chosen: TokenScope | undefined): TokenScope | undefined {
  if (!requested) return normaliseScope(chosen);
  if (!chosen) return normaliseScope(requested);
  return normaliseScope({ ...chosen, permissions: ["read"] });
}

export interface AuthorizationRequest {
  clientId: string;
  clientName: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  scope?: string;
  resource: string;
}

export type AuthorizeCheck =
  | { ok: true; request: AuthorizationRequest; client: OAuthClient }
  /** `redirect`: the error can go back to the client; otherwise show it to the person. */
  | { ok: false; error: string; description: string; redirect?: string };

export function errorRedirect(redirectUri: string, error: string, description: string, state: string | undefined, iss: string): string {
  const u = new URL(redirectUri);
  u.searchParams.set("error", error);
  u.searchParams.set("error_description", description);
  if (state) u.searchParams.set("state", state);
  u.searchParams.set("iss", iss);
  return u.href;
}

function isLoopback(uri: string): boolean {
  try {
    const h = new URL(uri).hostname;
    return h === "127.0.0.1" || h === "localhost" || h === "[::1]";
  } catch {
    return false;
  }
}

/** Whether an authorization error may be redirected to the client unasked (3.11.2). */
export function mayRedirectErrors(client: OAuthClient, redirectUri: string): boolean {
  return isLoopback(redirectUri) || (client.kind === "cimd" && trustedClientHosts() !== null);
}

/** Validate GET /oauth/authorize's parameters (OAuth 2.1 §4.1.1, RFC 8707). */
export async function checkAuthorizeRequest(params: URLSearchParams, iss: string, source?: string): Promise<AuthorizeCheck> {
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  let client: OAuthClient;
  try {
    client = await getOAuthClient(clientId, source);
  } catch (err) {
    return { ok: false, error: "invalid_client", description: err instanceof ClientError ? err.message : "Unknown client." };
  }
  // Until the redirect URI is known to be the client's, errors stay on our page.
  if (!redirectUri || !redirectUriMatches(client.redirectUris, redirectUri)) {
    return { ok: false, error: "invalid_request", description: "redirect_uri is not one this client registered." };
  }
  const state = params.get("state") ?? undefined;
  // 3.11.2: an error goes back to the client automatically only where that
  // can't send a visitor somewhere untrusted: a loopback redirect, or a client
  // an operator vouched for (a CIMD client under OAUTH_TRUSTED_CLIENT_HOSTS).
  // Anyone can register a client, so otherwise the error stays on our page.
  const back = mayRedirectErrors(client, redirectUri);
  const fail = (error: string, description: string): AuthorizeCheck =>
    ({ ok: false, error, description, ...(back && { redirect: errorRedirect(redirectUri, error, description, state, iss) }) });
  if (params.get("response_type") !== "code") return fail("unsupported_response_type", "Only response_type=code is supported.");
  const challenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
    return fail("invalid_request", "PKCE with code_challenge_method=S256 is required.");
  }
  const resource = params.get("resource") ?? MCP_RESOURCE;
  if (!sameResource(resource, MCP_RESOURCE)) return fail("invalid_target", `This server issues tokens for ${MCP_RESOURCE} only.`);
  const scope = params.get("scope") ?? undefined;
  if (scope) {
    const unknown = scope.split(/\s+/).filter((s) => s && !(SUPPORTED_SCOPES as readonly string[]).includes(s) && s !== "offline_access");
    if (unknown.length) return fail("invalid_scope", `Unknown scope: ${unknown.join(" ")}.`);
  }
  if (state && state.length > 500) return fail("invalid_request", "state is too long.");
  return {
    ok: true,
    client,
    request: { clientId, clientName: client.name, redirectUri, ...(state && { state }), codeChallenge: challenge, ...(scope && { scope }), resource: MCP_RESOURCE },
  };
}

/** The validated request, signed for the consent POST (10 minutes). */
export function sealRequest(request: AuthorizationRequest): string {
  return signTransient("oauthreq", { q: request });
}

export function openRequest(sealed: string): AuthorizationRequest | null {
  return verifyTransient<{ q: AuthorizationRequest }>("oauthreq", sealed)?.q ?? null;
}

interface CodeBody {
  c: string; // client_id
  u: string; // redirect_uri
  p: string; // code_challenge
  r: string; // resource
  i: string; // user id
  o: Role; // role at consent (built-in users; IdP users are re-resolved)
  s?: string; // session id
  x?: TokenScope; // approved scope
  j: string; // one-use id
}

export function mintCode(request: AuthorizationRequest, user: User, sid: string | undefined, scope: TokenScope | undefined): string {
  const body: CodeBody = {
    c: request.clientId, u: request.redirectUri, p: request.codeChallenge, r: request.resource,
    i: user.id, o: user.role, ...(sid && { s: sid }), ...(scope && { x: scope }), j: crypto.randomUUID(),
  };
  return signTransient("code", body as unknown as Record<string, unknown>, CODE_TTL_MS);
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token?: string;
  scope: string;
}

/** 3.11.2: with the claims source, the groups behind an SSO user's refresh
 *  were sent at their last sign-in; past claimsMaxAgeS() they no longer count,
 *  and the person signs in through the IdP again. The platform source asks the
 *  organisation on every request, so it needs no limit. */
async function requireFreshClaims(userId: string, now: number): Promise<void> {
  if (!isIdpUserId(userId) || permissionsSource() !== "claims") return;
  const record = await getIdpUser(userId);
  const at = record ? Date.parse(record.lastSignInAt) : NaN;
  if (!Number.isFinite(at) || now - at > claimsMaxAgeS() * 1000) {
    throw new OAuthError("invalid_grant", "Your organisation's sign-in is too old to renew this connection; sign in again.");
  }
}

/** The person behind a grant, as they are now. */
async function currentUser(userId: string, role: Role): Promise<User> {
  const base: User = getUserById(userId) ? { ...getUserById(userId)!, role } : { id: userId, username: userId, displayName: "SSO user", role };
  const resolved = await resolveUser(base);
  if (!resolved.ok) throw new OAuthError("invalid_grant", resolved.message);
  return resolved.user;
}

function oauthScopeString(scope: TokenScope | undefined): string {
  return scope?.permissions && !scope.permissions.includes("write") ? "booking:read" : "booking:read booking:write";
}

interface RefreshRecord {
  id: string;
  secretHash: string;
  agentClientId: string;
  oauthClientId: string;
  userId: string;
  role: Role;
  sid?: string;
  scope?: TokenScope;
  exp: number;
  /** 3.11.2: when the chain began (ms): the consent behind it. Carried through
   *  every rotation; past refreshChainMaxS() the chain ends. */
  chainStartedAt?: number;
}

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

async function newRefreshToken(base: Omit<RefreshRecord, "id" | "secretHash" | "exp">, now = Date.now()): Promise<string> {
  const id = crypto.randomBytes(12).toString("base64url").replace(/[-_]/g, "x");
  const secret = crypto.randomBytes(32).toString("base64url");
  await putRecord<RefreshRecord>("refreshTokens", id, { ...base, id, secretHash: sha(secret), exp: now + refreshTokenTtlS() * 1000 });
  return `rt1.${id}.${secret}`;
}

async function issue(user: User, agentClientId: string, oauthClientId: string, sid: string | undefined, scope: TokenScope | undefined, chainStartedAt = Date.now()): Promise<TokenResponse> {
  const ttl = accessTokenTtlS();
  const access = issueToken(user, { clientId: agentClientId, sid, scope, expiresInS: ttl });
  const refresh = refreshTokensEnabled()
    ? await newRefreshToken({ agentClientId, oauthClientId, userId: user.id, role: user.role, ...(sid && { sid }), ...(scope && { scope }), chainStartedAt })
    : undefined;
  return { access_token: access, token_type: "Bearer", expires_in: ttl, ...(refresh && { refresh_token: refresh }), scope: oauthScopeString(scope) };
}

/** grant_type=authorization_code */
export async function redeemCode(
  code: string,
  client: OAuthClient,
  redirectUri: string,
  verifier: string,
  resource: string | undefined
): Promise<TokenResponse> {
  const body = verifyTransient<CodeBody & Record<string, unknown>>("code", code);
  if (!body) throw new OAuthError("invalid_grant", "The authorization code is invalid or expired.");
  if (body.c !== client.clientId) throw new OAuthError("invalid_grant", "The code was issued to another client.");
  if (body.u !== redirectUri) throw new OAuthError("invalid_grant", "redirect_uri doesn't match the authorization request.");
  if (resource && !sameResource(resource, body.r)) throw new OAuthError("invalid_target", "resource doesn't match the authorization request.");
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || crypto.createHash("sha256").update(verifier).digest("base64url") !== body.p) {
    throw new OAuthError("invalid_grant", "The PKCE code_verifier doesn't match.");
  }
  if (!(await markOnce("oauth-code", body.j, CODE_TTL_MS * 2))) throw new OAuthError("invalid_grant", "The authorization code was already used.");
  if (body.s && (await endOf(body.s))?.reason === "revoked") throw new OAuthError("invalid_grant", "The session that approved this was revoked.");

  const user = await currentUser(body.i, body.o);
  // 3.11.4: each code makes a new agent client; one person may hold only so many.
  // 3.13.2: reserved atomically, given back once the client is recorded.
  const slot = await reserveClientSlot(user.id);
  if (slot.refusal !== undefined) throw new OAuthError("access_denied", slot.refusal);
  const agentClientId = newClientId();
  try {
    await recordClient({
      clientId: agentClientId,
      userId: user.id,
      role: user.role,
      kind: "oauth",
      label: client.name,
      oauthClientId: client.clientId,
      ...(body.s && { sid: body.s }),
      createdAt: new Date().toISOString(),
      ...(body.x && { scope: body.x }),
    });
  } finally {
    await slot.release();
  }
  await auditAuth({
    action: "auth.oauth_token_issued",
    outcome: "success",
    actor: { type: "agent", userId: user.id, role: user.role, assurance: "verified", sessionId: body.s, agent: { clientId: agentClientId, name: client.name } },
    target: { type: "agentClient", id: agentClientId },
    detail: { oauthClientId: client.clientId, clientKind: client.kind, ...(body.x && { scope: body.x }) },
  });
  return issue(user, agentClientId, client.clientId, body.s, body.x);
}

/** grant_type=refresh_token, with rotation and reuse detection. */
export async function refresh(token: string, client: OAuthClient, now = Date.now()): Promise<TokenResponse> {
  if (!refreshTokensEnabled()) throw new OAuthError("unsupported_grant_type", "Refresh tokens are turned off on this server.");
  const m = /^rt1\.([A-Za-z0-9]+)\.([A-Za-z0-9_-]+)$/.exec(token);
  if (!m) throw new OAuthError("invalid_grant", "Malformed refresh token.");
  const rec = await getRecord<RefreshRecord>("refreshTokens", m[1]);
  if (!rec || rec.secretHash !== sha(m[2])) throw new OAuthError("invalid_grant", "Unknown refresh token.");
  if (rec.oauthClientId !== client.clientId) throw new OAuthError("invalid_grant", "The refresh token was issued to another client.");
  if (rec.exp <= now) throw new OAuthError("invalid_grant", "The refresh token expired; sign in again.");
  if (!(await putRecordIfAbsent("refreshUsed", rec.id, { at: new Date(now).toISOString() }))) {
    // Used before: someone holds a copy. End the whole chain.
    // Refused either way; a revocation the store didn't take is retried by the next use.
    await revokeRecord(rec.agentClientId, "oauth-refresh-reuse").catch((err) => console.warn("[oauth] revoking a reused chain failed:", err?.message ?? err));
    await auditAuth({
      action: "auth.oauth_refresh_reused",
      outcome: "denied",
      errorCode: "invalid_grant",
      actor: { type: "agent", userId: rec.userId, role: rec.role, assurance: "verified", sessionId: rec.sid, agent: { clientId: rec.agentClientId } },
      target: { type: "agentClient", id: rec.agentClientId },
    });
    throw new OAuthError("invalid_grant", "This refresh token was already used; the connection has been revoked.");
  }
  const [clientEnd, sessionEnd] = await Promise.all([endOf(rec.agentClientId), rec.sid ? endOf(rec.sid) : Promise.resolve(null)]);
  if (clientEnd) throw new OAuthError("invalid_grant", "This connection was revoked.");
  if (sessionEnd?.reason === "revoked") throw new OAuthError("invalid_grant", "The session that approved this was revoked.");
  // 3.11.2: an absolute lifetime. A record from before it has no start: count
  // from when it was written (its expiry less the idle lifetime), never unlimited.
  const chainStartedAt = rec.chainStartedAt ?? rec.exp - refreshTokenTtlS() * 1000;
  if (now - chainStartedAt > refreshChainMaxS() * 1000) {
    throw new OAuthError("invalid_grant", "This connection has reached its maximum age; sign in again.");
  }
  await requireFreshClaims(rec.userId, now);
  const user = await currentUser(rec.userId, rec.role);
  const issued = await issue(user, rec.agentClientId, rec.oauthClientId, rec.sid, rec.scope, chainStartedAt);
  // 3.13.1 (security P10): a refresh hands out a live credential: on the record.
  await auditAuth({
    action: "auth.oauth_token_refreshed",
    outcome: "success",
    actor: { type: "agent", userId: user.id, role: user.role, assurance: "verified", ...(rec.sid && { sessionId: rec.sid }), agent: { clientId: rec.agentClientId } },
    target: { type: "agentClient", id: rec.agentClientId },
    detail: { oauthClientId: rec.oauthClientId },
  });
  return issued;
}

/** RFC 7009: revoke a refresh or access token; the agent client behind it ends. */
export async function revokeToken(token: string, client: OAuthClient): Promise<void> {
  let agentClientId: string | undefined;
  const m = /^rt1\.([A-Za-z0-9]+)\.([A-Za-z0-9_-]+)$/.exec(token);
  if (m) {
    const rec = await getRecord<RefreshRecord>("refreshTokens", m[1]);
    if (rec && rec.secretHash === sha(m[2]) && rec.oauthClientId === client.clientId) agentClientId = rec.agentClientId;
  } else {
    const claims = claimsForToken(token);
    if (claims) {
      const agent = await getRecord<{ oauthClientId?: string }>("clients", claims.clientId);
      if (agent?.oauthClientId === client.clientId) agentClientId = claims.clientId;
    }
  }
  // RFC 7009 §2.2: an unknown or foreign token is answered the same, 200.
  // 3.12.2 (security P7): not stored is an error (RFC 7009 §2.2.1: 503), never a silent 200.
  if (agentClientId) {
    try {
      await revokeRecord(agentClientId, "oauth-revoke");
    } catch (err) {
      if (err instanceof StoreUnavailable) throw new OAuthError("temporarily_unavailable", err.message, 503);
      throw err;
    }
    // 3.13.1 (security P10): a connection ended: on the record (an unknown or
    // foreign token ends nothing and is still answered 200, RFC 7009).
    const agent = await getRecord<{ userId?: string; role?: Role }>("clients", agentClientId);
    await auditAuth({
      action: "auth.oauth_revoked",
      outcome: "success",
      actor: { type: "agent", userId: agent?.userId ?? "unknown", role: agent?.role ?? "customer", assurance: "verified", agent: { clientId: agentClientId } },
      target: { type: "agentClient", id: agentClientId },
      detail: { oauthClientId: client.clientId },
    });
  }
}
