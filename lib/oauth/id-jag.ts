// Enterprise-Managed Authorization (NavWebMcp 2.13.0): the JWT bearer grant
// (RFC 7523) that accepts an Identity Assertion JWT Authorization Grant (ID-JAG,
// draft-ietf-oauth-identity-assertion-authz-grant) from the organisation's IdP.
// Server-only.
//
// The MCP client signs the person in at the IdP, exchanges the ID token there
// for an ID-JAG naming this authorization server (the IdP applies its policy
// then), and sends the ID-JAG to our token endpoint. No browser comes here and
// there's no consent screen: the organisation decided.
//
// - Trusted issuers: the OIDC IdP people sign in with (IDP_ISSUER, its keys from
//   discovery), plus any listed in EMA_TRUSTED_ISSUERS. Asymmetric signatures only.
// - Checked (draft §4.4.1): typ oauth-id-jag+jwt, iss trusted, signature, aud =
//   our issuer, client_id = the authenticated client (a confidential client: a
//   secret is required), exp/iat with a capped lifetime, resource (if present)
//   = this MCP server, tenant when the issuer is configured with one.
// - Each ID-JAG is accepted once (by jti, on any instance); the client asks the
//   IdP for a new one when its access token expires, so the IdP's policy is
//   applied again every time. No refresh token is issued (draft: SHOULD NOT).
// - The person: matched by (iss, sub). On first contact, linked to an existing
//   SSO account by email (spec: account linking) only when 3.11.2: the issuer
//   says the email is verified, the operator lets this issuer link that email's
//   domain (link_email_domains), and the account is another issuer's (the same
//   issuer with another subject is another person). Else recorded new. Their
//   role and grants come from lib/access exactly as for SSO sign-in, and when
//   the ID-JAG carries groups, never more than those groups give (3.11.2).
// - Each (client, person) pair is one agent client of kind "oauth", listed and
//   revocable on the Agent tab; the ID-JAG's scope narrows the token.
import { createRemoteJWKSet, customFetch, decodeProtectedHeader, errors as joseErrors, jwtVerify, type JWTPayload } from "jose";
import { reserveClientSlot } from "@/lib/management/client-quota";
import { MCP_RESOURCE, issueToken, newClientId } from "@/lib/auth-tokens";
import type { User } from "@/lib/auth";
import { auditAuth } from "@/lib/audit";
import { getRecord, listRecords, putRecord } from "@/lib/management/records";
import { getEnd, recordClient } from "@/lib/management/sessions";
import { markOnce } from "@/lib/one-use";
import { oidcSettings } from "@/lib/access/config";
import { normaliseGroups } from "@/lib/access/policy";
import { getIdpUser, idpUserId, upsertIdpUser, type IdpUser } from "@/lib/access/idp-users";
import { capToGroups, resolveUser } from "@/lib/access/resolve";
import { ACCESS_CAP_PREFIX } from "./access-cap";
import { normaliseScope, type TokenScope } from "@navwebmcp/server";
import { accessTokenTtlS, issuer, oauthEnabled } from "./config";
import type { OAuthClient } from "./clients";
import { OAuthError, scopeFromOAuth, type TokenResponse } from "./grants";

export const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
export const ID_JAG_PROFILE = "urn:ietf:params:oauth:grant-profile:id-jag";
export const ID_JAG_TYP = "oauth-id-jag+jwt";
export const EMA_EXTENSION_ID = "io.modelcontextprotocol/enterprise-managed-authorization";
/** The longest ID-JAG lifetime (exp − iat) accepted. IdPs issue minutes, not hours. */
export const MAX_ASSERTION_LIFETIME_S = 15 * 60;
const CLOCK_SKEW_S = 60;
const ASYMMETRIC = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];

export interface TrustedIssuer {
  issuer: string;
  /** Where its keys are; unset: from its OpenID / OAuth discovery document. */
  jwksUri?: string;
  algorithms: string[];
  /** Claim holding the person's groups, if the IdP puts them in the ID-JAG. */
  groupsClaim: string;
  /** For a multi-tenant issuer: the tenant that is this organisation. */
  tenant?: string;
  /** 3.11.2: the email domains this issuer may link a new identity to an
   *  existing account by (a verified email only). Empty: it never links. */
  linkEmailDomains: string[];
}

declare global {
  // eslint-disable-next-line no-var
  var __emaJwks: Map<string, ReturnType<typeof createRemoteJWKSet>> | undefined;
  // eslint-disable-next-line no-var
  var __emaJwksUri: Map<string, Promise<string>> | undefined;
}

function plainHttpAllowed(url: string): boolean {
  return /^http:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(url) || process.env.IDP_ALLOW_HTTP === "true";
}

/**
 * EMA_TRUSTED_ISSUERS: a JSON array of issuers (strings) or objects
 * { issuer, jwks_uri?, algorithms?, groups_claim?, tenant?, link_email_domains? }. The sign-in IdP
 * (IDP_ISSUER) is always trusted when configured. EMA_ENABLED=false turns it off.
 */
export function trustedIssuers(): TrustedIssuer[] {
  if (process.env.EMA_ENABLED === "false" || !oauthEnabled()) return [];
  const out = new Map<string, TrustedIssuer>();
  const oidc = oidcSettings();
  if (oidc) out.set(oidc.issuer, { issuer: oidc.issuer, algorithms: ASYMMETRIC, groupsClaim: oidc.groupsClaim, linkEmailDomains: [] });
  const raw = process.env.EMA_TRUSTED_ISSUERS;
  if (raw) {
    let list: unknown;
    try {
      list = JSON.parse(raw);
    } catch {
      console.warn("[ema] EMA_TRUSTED_ISSUERS is not JSON; ignored");
      list = [];
    }
    for (const item of Array.isArray(list) ? list : []) {
      const o = typeof item === "string" ? { issuer: item } : (item as Record<string, unknown>);
      if (typeof o?.issuer !== "string" || !o.issuer) continue;
      const algs = Array.isArray(o.algorithms) ? o.algorithms.filter((a): a is string => typeof a === "string" && ASYMMETRIC.includes(a)) : [];
      out.set(o.issuer, {
        issuer: o.issuer,
        ...(typeof o.jwks_uri === "string" && { jwksUri: o.jwks_uri }),
        algorithms: algs.length ? algs : ASYMMETRIC,
        groupsClaim: typeof o.groups_claim === "string" ? o.groups_claim : process.env.IDP_ROLES_CLAIM || "groups",
        ...(typeof o.tenant === "string" && { tenant: o.tenant }),
        linkEmailDomains: Array.isArray(o.link_email_domains)
          ? o.link_email_domains.filter((d): d is string => typeof d === "string" && /^[a-z0-9.-]+$/i.test(d)).map((d) => d.toLowerCase())
          : [],
      });
    }
  }
  return [...out.values()].filter((t) => t.issuer.startsWith("https://") || plainHttpAllowed(t.issuer));
}

export function emaEnabled(): boolean {
  return trustedIssuers().length > 0;
}

/** Tests route the IdP's HTTP to an in-process mock through the same hook as OIDC sign-in. */
function fetchImpl(): typeof fetch {
  return (globalThis.__oidcFetch as unknown as typeof fetch | undefined) ?? fetch;
}

async function discoverJwksUri(iss: string): Promise<string> {
  const base = iss.replace(/\/$/, "");
  for (const doc of [`${base}/.well-known/openid-configuration`, `${new URL(base).origin}/.well-known/oauth-authorization-server${new URL(base).pathname.replace(/\/$/, "")}`]) {
    try {
      const res = await fetchImpl()(doc, { redirect: "error", signal: AbortSignal.timeout(5000) });
      if (!res.ok) continue;
      const meta = (await res.json()) as { issuer?: string; jwks_uri?: string };
      if (meta.issuer === iss && typeof meta.jwks_uri === "string") return meta.jwks_uri;
    } catch { /* try the next document */ }
  }
  throw new Error(`no jwks_uri found for ${iss}`);
}

async function keysFor(t: TrustedIssuer): Promise<ReturnType<typeof createRemoteJWKSet>> {
  let uri: string;
  if (t.jwksUri) uri = t.jwksUri;
  else {
    const cache = (globalThis.__emaJwksUri ??= new Map());
    if (!cache.has(t.issuer)) {
      const p = discoverJwksUri(t.issuer);
      p.catch(() => cache.delete(t.issuer)); // a failed discovery is tried again next time
      cache.set(t.issuer, p);
    }
    uri = await cache.get(t.issuer)!;
  }
  const sets = (globalThis.__emaJwks ??= new Map());
  if (!sets.has(uri)) sets.set(uri, createRemoteJWKSet(new URL(uri), { [customFetch]: fetchImpl() }));
  return sets.get(uri)!;
}

function audienceOk(aud: JWTPayload["aud"], iss: string): boolean {
  const list = Array.isArray(aud) ? aud : aud === undefined ? [] : [aud];
  return list.length === 1 && list[0].replace(/\/$/, "") === iss;
}

function sameResource(a: string, b: string): boolean {
  const n = (s: string) => s.replace(/\/$/, "").toLowerCase();
  return n(a) === n(b);
}

export interface VerifiedAssertion {
  issuer: TrustedIssuer;
  claims: JWTPayload & { client_id: string; sub: string; jti: string; email?: unknown; scope?: unknown; resource?: unknown; tenant?: unknown };
}

/** Validate an ID-JAG for `client` (draft §4.4.1). Throws OAuthError invalid_grant. */
export async function verifyAssertion(assertion: string, client: OAuthClient, now = Date.now()): Promise<VerifiedAssertion> {
  const bad = (why: string) => new OAuthError("invalid_grant", why);
  let header;
  try {
    header = decodeProtectedHeader(assertion);
  } catch {
    throw bad("The assertion is not a JWT.");
  }
  if (header.typ?.toLowerCase() !== ID_JAG_TYP) throw bad(`The assertion's typ must be ${ID_JAG_TYP}.`);
  let unverifiedIss: string | undefined;
  try {
    const part = assertion.split(".")[1] ?? "";
    unverifiedIss = (JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as JWTPayload).iss;
  } catch {
    throw bad("The assertion's payload is unreadable.");
  }
  const trusted = trustedIssuers().find((t) => t.issuer === unverifiedIss);
  if (!trusted) throw bad("The assertion's issuer is not an identity provider this server trusts.");

  let payload: JWTPayload;
  try {
    const keys = await keysFor(trusted);
    ({ payload } = await jwtVerify(assertion, keys, {
      issuer: trusted.issuer,
      algorithms: trusted.algorithms,
      typ: ID_JAG_TYP,
      requiredClaims: ["sub", "aud", "client_id", "jti", "exp", "iat"],
      clockTolerance: CLOCK_SKEW_S,
      currentDate: new Date(now),
    }));
  } catch (err) {
    if (err instanceof joseErrors.JWTExpired) throw bad("The assertion expired; ask the identity provider for a new one.");
    if (err instanceof joseErrors.JOSEError) throw bad(`The assertion was not accepted: ${err.code}.`);
    console.warn("[ema] could not get the identity provider's keys:", err);
    throw new OAuthError("temporarily_unavailable", "The identity provider's keys could not be fetched; try again shortly.", 503);
  }
  const claims = payload as VerifiedAssertion["claims"];
  if (!audienceOk(claims.aud, issuer())) throw bad("The assertion's aud is not this authorization server.");
  if (typeof claims.client_id !== "string" || claims.client_id !== client.clientId) throw bad("The assertion's client_id is not the authenticated client.");
  if ((claims.exp ?? 0) - (claims.iat ?? 0) > MAX_ASSERTION_LIFETIME_S) throw bad(`The assertion lives longer than ${MAX_ASSERTION_LIFETIME_S} s.`);
  if ((claims.iat ?? 0) > now / 1000 + CLOCK_SKEW_S) throw bad("The assertion was issued in the future.");
  if (claims.resource !== undefined) {
    const list = Array.isArray(claims.resource) ? claims.resource : [claims.resource];
    if (!list.length || !list.every((r) => typeof r === "string" && sameResource(r, MCP_RESOURCE))) {
      throw bad(`The assertion's resource is not this MCP server (${MCP_RESOURCE}).`);
    }
  }
  if (trusted.tenant !== undefined && claims.tenant !== trusted.tenant) throw bad("The assertion's tenant is not this organisation.");
  return { issuer: trusted, claims };
}

/** The person behind an ID-JAG: by (iss, sub); on first contact, an SSO account
 *  this issuer may link to by verified email (3.11.2). `groups`: what the
 *  ID-JAG asserts, when it carries a groups claim. */
async function personFor(v: VerifiedAssertion): Promise<{ record: IdpUser; linkedBy: "subject" | "email" | "new"; groups?: string[] }> {
  const { issuer: t, claims } = v;
  const email = typeof claims.email === "string" ? claims.email : undefined;
  const raw = (claims as Record<string, unknown>)[t.groupsClaim];
  const groups = raw === undefined ? undefined : normaliseGroups(raw);
  const ownId = idpUserId(t.issuer, claims.sub);

  const link = await getRecord<{ userId: string }>("idpLinks", ownId);
  const existing = (link && (await getIdpUser(link.userId))) || (await getIdpUser(ownId));
  if (existing) {
    // Groups in the ID-JAG are the IdP's current word; without them, keep the last sign-in's.
    if (groups && existing.userId === ownId) {
      return { record: await upsertIdpUser({ protocol: existing.protocol, issuer: existing.issuer, subject: existing.subject, ...(existing.email && { email: existing.email }), displayName: existing.displayName, groups }), linkedBy: "subject", groups };
    }
    return { record: existing, linkedBy: link ? "email" : "subject", ...(groups && { groups }) };
  }
  const domain = email?.split("@")[1]?.toLowerCase();
  if (email && claims.email_verified === true && domain && t.linkEmailDomains.includes(domain)) {
    // Another issuer's account only: the same issuer with another subject is another person.
    const matches = (await listRecords<IdpUser>("idpUsers")).filter((u) => u.email?.toLowerCase() === email.toLowerCase() && u.issuer !== t.issuer);
    if (matches.length === 1) {
      await putRecord("idpLinks", ownId, { userId: matches[0].userId, issuer: t.issuer, subject: claims.sub, at: new Date().toISOString() });
      return { record: matches[0], linkedBy: "email", ...(groups && { groups }) };
    }
  }
  const record = await upsertIdpUser({ protocol: "id-jag", issuer: t.issuer, subject: claims.sub, ...(email && { email }), displayName: email ?? claims.sub, groups: groups ?? [] });
  return { record, linkedBy: "new", ...(groups && { groups }) };
}

function oauthScopeString(scope: TokenScope | undefined): string {
  return scope?.permissions && !scope.permissions.includes("write") ? "booking:read" : "booking:read booking:write";
}

/** One agent client per (OAuth client, person, cap), until it is revoked. A
 *  capped one (3.11.2) gets an id with ACCESS_CAP_PREFIX, so only its requests
 *  look the cap up. */
async function agentClientFor(client: OAuthClient, user: User, scope: TokenScope | undefined, capped: boolean): Promise<string> {
  const key = `${client.clientId}|${user.id}${capped ? "|cap" : ""}`;
  const known = await getRecord<{ agentClientId: string; scope?: TokenScope }>("emaClients", key);
  // 3.12.2: when it can't be read whether it was revoked, a new client (never the old one unchecked).
  const ended = known ? await getEnd(known.agentClientId).catch(() => "unknown" as const) : null;
  if (known && !ended && JSON.stringify(known.scope ?? null) === JSON.stringify(scope ?? null)) return known.agentClientId;
  // 3.11.4: a new agent client: one person may hold only so many.
  // 3.13.2: reserved atomically, given back once the client is recorded.
  const slot = await reserveClientSlot(user.id);
  if (slot.refusal !== undefined) throw new OAuthError("access_denied", slot.refusal);
  const agentClientId = capped ? `${ACCESS_CAP_PREFIX}${newClientId().slice(2)}` : newClientId();
  try {
    await recordClient({
      clientId: agentClientId,
      userId: user.id,
      role: user.role,
      kind: "oauth",
      label: client.name,
      oauthClientId: client.clientId,
      grant: "id-jag",
      createdAt: new Date().toISOString(),
      ...(scope && { scope }),
    });
  } finally {
    await slot.release();
  }
  await putRecord("emaClients", key, { agentClientId, ...(scope && { scope }) });
  return agentClientId;
}

/** grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer with an ID-JAG. */
export async function redeemAssertion(assertion: string, client: OAuthClient, requestedScope: string | undefined, resource: string | undefined, now = Date.now()): Promise<TokenResponse> {
  if (!emaEnabled()) throw new OAuthError("unsupported_grant_type", "Enterprise-managed authorization is not configured on this server.");
  // Draft §4.4.1: client authentication SHOULD be required; we require it.
  if (client.authMethod === "none") throw new OAuthError("invalid_client", "The ID-JAG grant needs a confidential client (a client secret).", 401);
  if (resource && !sameResource(resource, MCP_RESOURCE)) throw new OAuthError("invalid_target", `This server issues tokens for ${MCP_RESOURCE} only.`);
  if (!assertion) throw new OAuthError("invalid_request", "assertion is required.");

  const v = await verifyAssertion(assertion, client, now);
  const { claims } = v;
  const ttlMs = Math.max(1, (claims.exp ?? 0) * 1000 - now) + CLOCK_SKEW_S * 1000;
  if (!(await markOnce("id-jag", `${v.issuer.issuer}|${claims.jti}`, ttlMs))) {
    throw new OAuthError("invalid_grant", "This assertion was already used; ask the identity provider for a new one.");
  }

  const { record, linkedBy, groups } = await personFor(v);
  let resolved = await resolveUser({ id: record.userId, username: record.email ?? record.subject, displayName: record.displayName, role: "customer" });
  // 3.11.2: the groups this ID-JAG carries are the IdP's word now. For a linked
  // account (whose stored groups may be another sign-in's, and higher), they cap
  // what the token may do, here and on every later request (accessCaps).
  const capped = Boolean(groups) && linkedBy === "email";
  if (resolved.ok && capped) {
    const user = capToGroups(resolved.user, groups!);
    resolved = user ? { ok: true, user } : { ok: false, reason: "NO_ACCESS", message: "None of the groups in this assertion gives access to this app." };
  }
  const actorBase = { type: "agent" as const, userId: record.userId, assurance: "verified" as const };
  const detail = { issuer: v.issuer.issuer, subject: claims.sub, oauthClientId: client.clientId, linkedBy };
  if (!resolved.ok) {
    await auditAuth({ action: "auth.ema_token_issued", outcome: "denied", errorCode: resolved.reason, actor: { ...actorBase, role: "customer" }, detail });
    if (resolved.reason === "UNAVAILABLE") throw new OAuthError("temporarily_unavailable", resolved.message, 503);
    throw new OAuthError("access_denied", resolved.message);
  }
  const user = resolved.user;
  // The ID-JAG's scope (the IdP's decision), narrowed further by the request's.
  const granted = scopeFromOAuth(typeof claims.scope === "string" ? claims.scope : undefined);
  const scope = normaliseScope(granted ?? scopeFromOAuth(requestedScope));
  const agentClientId = await agentClientFor(client, user, scope, capped);
  if (capped) await putRecord("accessCaps", agentClientId, { groups, at: new Date(now).toISOString() });
  await auditAuth({
    action: "auth.ema_token_issued",
    outcome: "success",
    actor: { ...actorBase, role: user.role, agent: { clientId: agentClientId, name: client.name } },
    target: { type: "agentClient", id: agentClientId },
    detail: { ...detail, ...(scope && { scope }) },
  });
  const ttl = accessTokenTtlS();
  const access = issueToken(user, { clientId: agentClientId, scope, expiresInS: ttl });
  return { access_token: access, token_type: "Bearer", expires_in: ttl, scope: oauthScopeString(scope) };
}
