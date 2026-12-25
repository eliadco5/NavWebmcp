// Split out of lib/auth.ts because it imports node:crypto. app/providers.tsx (a
// client component) imports lib/operations/index.ts for the operation registry,
// which transitively imported lib/auth.ts for the Role type + roleSatisfies() —
// and webpack refuses to bundle node:crypto for the browser ("Reading from
// node:crypto is not handled by plugins"). Keeping every crypto-dependent export
// in its own module means lib/auth.ts stays safe to import from client code, and
// only server-only route handlers (and lib/adapters/mcp.ts) reach into this file.
import crypto from "node:crypto";
import { SESSION_COOKIE, AGENT_TOKEN_PREFIX } from "@/lib/constants";
import { getUserById, type User, type Role } from "@/lib/auth";
import { TOKEN_TTL_S, TokenScopeSchema, normaliseScope, type TokenScope } from "@navwebmcp/server";
import { demoAutoSignIn, demoEnabled } from "@/lib/access/config";
import { requireSecret, secretFor } from "@/lib/secrets";

// The canonical resource URI this server is the audience for (RFC 8707).
// Must match the URL callers use to reach the MCP endpoint.
//
// VERCEL_PROJECT_PRODUCTION_URL (not VERCEL_URL — that's per-deployment and would
// rotate the audience, and therefore every already-issued token, on every push).
export const MCP_RESOURCE =
  process.env.MCP_RESOURCE_URL ??
  (process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}/api/mcp`
    : "http://localhost:3000/api/mcp");

const VALID_ROLES = ["customer", "support", "admin"] as const;
function isRole(value: string): value is Role {
  return (VALID_ROLES as readonly string[]).includes(value);
}

// ── Stateless signing ─────────────────────────────────────────────────────────
//
// Sessions and agent tokens are HMAC-signed strings, not server-side lookups.
// This is the deploy fix for Vercel: a session/token minted by one serverless
// instance must verify on every other instance, since there is no shared Map.
//
// The key is AUTH_SECRET (lib/secrets.ts). Outside production a missing one
// falls back to a built-in development key, deterministic so every instance
// agrees. In production it never does (3.11.1): the built-in key is in this
// repository, so anything it signed could be forged. Without AUTH_SECRET there,
// signing throws MissingSecretError and verifying accepts nothing.

// Two independent HMAC "domains" so a session cookie can never be replayed as a
// bearer token (or vice versa) even though both are otherwise the same scheme.
const DOMAIN_SESSION = "s:";
const DOMAIN_TOKEN = "t:";

function sign(domain: string, payload: string, secret = requireSecret("auth")): string {
  return crypto.createHmac("sha256", secret).update(domain + payload).digest("base64url");
}

/** False in production without AUTH_SECRET: nothing can be signed or verified. */
export function signingEnabled(): boolean {
  return secretFor("auth") !== null;
}

/** payload -> "<base64url(payload)>.<base64url(hmac)>" */
function signPayload(domain: string, payload: string): string {
  return `${Buffer.from(payload, "utf8").toString("base64url")}.${sign(domain, payload)}`;
}

const DOMAIN_UPLOAD = "u:";
const UPLOAD_TTL_MS = 10 * 60 * 1000;

/** Short-lived capability to upload attachments for one bug report — lets the
 *  reporter (any role) add files to the report they just created, and nothing else. */
export function signUploadToken(reportId: string, now = Date.now()): string {
  return signPayload(DOMAIN_UPLOAD, JSON.stringify({ r: reportId, e: now + UPLOAD_TTL_MS }));
}

export function verifyUploadToken(token: string, reportId: string, now = Date.now()): boolean {
  const payload = verifySigned(DOMAIN_UPLOAD, token);
  if (!payload) return false;
  try {
    const { r, e } = JSON.parse(payload) as { r?: string; e?: number };
    return r === reportId && typeof e === "number" && e > now;
  } catch {
    return false;
  }
}

// ── Short-lived sign-in state (2.11.0) ───────────────────────────────────────
//
// What an SSO round trip must carry across the redirect to the IdP and back:
// the PKCE verifier, state and nonce (OIDC, in a cookie), or the RelayState
// (SAML, posted back by the IdP: a cross-site POST carries no Lax cookie).
// HMAC'd with the app secret in their own domains, and expiring.

// 2.12.0 adds the OAuth authorization server's own: a validated authorization
// request carried to the consent POST, and the authorization code itself.
const TRANSIENT_DOMAINS = { oidc: "o:", saml: "r:", oauthreq: "q:", code: "k:" } as const;
export type TransientKind = keyof typeof TRANSIENT_DOMAINS;

export function signTransient(kind: TransientKind, data: Record<string, unknown>, ttlMs = 10 * 60 * 1000, now = Date.now()): string {
  return signPayload(TRANSIENT_DOMAINS[kind], JSON.stringify({ ...data, e: now + ttlMs }));
}

export function verifyTransient<T extends Record<string, unknown>>(kind: TransientKind, token: string, now = Date.now()): T | null {
  const payload = verifySigned(TRANSIENT_DOMAINS[kind], token);
  if (!payload) return null;
  try {
    const data = JSON.parse(payload) as T & { e?: number };
    return typeof data.e === "number" && data.e > now ? data : null;
  } catch {
    return null;
  }
}

/** Verify + decode. Returns the original payload string, or null if malformed/tampered. */
function verifySigned(domain: string, value: string): string | null {
  const secret = secretFor("auth");
  if (secret === null) return null;
  const dot = value.indexOf(".");
  if (dot === -1) return null;
  const payloadB64 = value.slice(0, dot);
  const sig = value.slice(dot + 1);

  let payload: string;
  try {
    payload = Buffer.from(payloadB64, "base64url").toString("utf8");
  } catch {
    return null;
  }
  // 3.11.4: only the exact form this server issues. Base64url decoding is
  // lenient (stray characters, changed trailing bits), so one token could be
  // presented as many different strings, each keying its own state.
  if (Buffer.from(payload, "utf8").toString("base64url") !== payloadB64) return null;

  const expected = sign(domain, payload, secret);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return payload;
}

/**
 * Round the expiry to a fixed bucket so re-issuing the same user+role within the
 * same bucket produces a byte-identical string. This isn't a nicety — three routes
 * (/api/me, /api/audit, /api/switch-role) can all auto-provision a fresh session in
 * parallel on first load; without bucketing they'd each mint a different value and
 * race on Set-Cookie. It's also why a copy-pasted agent token doesn't change out
 * from under an MCP client mid-session.
 */
function bucketedExpiry(ttlMs: number, bucketMs: number): number {
  return Math.ceil((Date.now() + ttlMs) / bucketMs) * bucketMs;
}

function djb2(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h) ^ s.charCodeAt(i);
    h >>>= 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** The user a signed payload names. A built-in user from the table, only while
 *  demo mode is on (3.11.1: off, their sessions and tokens stop working too);
 *  a person who signed in through the IdP (2.11.0) gets a stand-in here, which
 *  lib/access/resolve.ts replaces with their record and resolved access on
 *  every request. */
function baseUser(userId: string, role: Role): User | null {
  const known = getUserById(userId);
  if (known) return demoEnabled() ? known : null;
  if (userId.startsWith("idp_")) return { id: userId, username: userId, displayName: "SSO user", role };
  return null;
}

// ── UI sessions ───────────────────────────────────────────────────────────────

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;    // 7 days
const SESSION_BUCKET_MS = 24 * 60 * 60 * 1000;     // 1 day

/** A fresh, unguessable session id (no dots — it lives inside a dotted payload). */
export function newSessionId(): string {
  return `s_${crypto.randomBytes(12).toString("base64url").replace(/[-_]/g, "x")}`;
}

/** Deterministic fallback id for callers that don't pass one (tests, and
 *  cookies minted before session ids existed). Same user+role+expiry bucket →
 *  same id, preserving createSession()'s byte-identical re-issue property. */
function derivedSessionId(userId: string, role: string, exp: number): string {
  return `s_d${djb2(`${userId}.${role}.${exp}`)}`;
}

/**
 * Mint a session cookie. `sid` identifies the human session for monitoring and
 * revocation (lib/management/sessions.ts): /api/login passes a fresh one,
 * /api/switch-role carries the existing one over so a role change is the same
 * session, not a new login.
 */
export function createSession(user: User, sid?: string): string {
  const exp = bucketedExpiry(SESSION_TTL_MS, SESSION_BUCKET_MS);
  const id = sid ?? derivedSessionId(user.id, user.role, exp);
  return signPayload(DOMAIN_SESSION, `${user.id}.${user.role}.${exp}.${id}`);
}

export interface SessionClaims {
  user: User;
  sid: string;
  exp: number;
}

/** Decode + verify a session cookie, returning the user and the session id. */
export function sessionForCookie(cookieValue: string): SessionClaims | null {
  const payload = verifySigned(DOMAIN_SESSION, cookieValue);
  if (!payload) return null;

  const [userId, role, expStr, sid] = payload.split(".");
  const exp = Number(expStr);
  if (!userId || !role || !isRole(role) || !Number.isFinite(exp) || exp <= Date.now()) return null;

  const base = baseUser(userId, role);
  if (!base) return null;
  return { user: { ...base, role }, sid: sid || derivedSessionId(userId, role, exp), exp };
}

/** Decode + verify a session cookie. The returned user's role comes from the signed
 *  payload, not from the USERS table — that's what lets /api/switch-role change a
 *  caller's effective role without any server-side mutation. */
export function userForSession(cookieValue: string): User | null {
  return sessionForCookie(cookieValue)?.user ?? null;
}

// ── Agent tokens (RFC 8707 audience-bound, expiring) ─────────────────────────

const TOKEN_TTL_MS = 8 * 60 * 60 * 1000;   // 8 hours
const TOKEN_BUCKET_MS = 60 * 60 * 1000;    // 1 hour

/** A fresh client id for an explicitly connected agent (no dots). */
export function newClientId(): string {
  return `c_${crypto.randomBytes(9).toString("base64url").replace(/[-_]/g, "x")}`;
}

/** The default agent client of a session: one per session + role, stable for
 *  the session's lifetime, so the token /api/me hands out keeps identifying the
 *  same client across page loads. */
export function defaultClientId(sid: string, role: Role): string {
  return `c_d${djb2(`${sid}.${role}`)}`;
}

export interface IssueTokenOptions {
  /** Agent client this token identifies (lib/management/clients.ts). */
  clientId?: string;
  /** Human session that authorised it, if any. */
  sid?: string;
  /** What the token may do, narrower than the role (NavWebMcp 2.10.0). */
  scope?: TokenScope;
  /** Lifetime in seconds, at most the default 8 hours (TOKEN_TTL_S). */
  expiresInS?: number;
}

/** The scope inside the signed payload: base64url JSON, since the payload's
 *  fields are dot-separated and module paths contain dots. */
function encodeScope(scope: TokenScope | undefined): string {
  return scope ? Buffer.from(JSON.stringify(scope), "utf8").toString("base64url") : "";
}

function decodeScope(field: string | undefined): TokenScope | undefined | null {
  if (!field) return undefined;
  try {
    const parsed = TokenScopeSchema.safeParse(JSON.parse(Buffer.from(field, "base64url").toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Mint an agent bearer token. Each token names an agent client (`cid`), so two
 * agents of the same user are distinguishable in the audit trail and each can
 * be revoked on its own. Same user+role+client within an hour bucket still
 * re-issues a byte-identical token.
 *
 * A scoped or shortened token (2.10.0) carries its scope as a 7th field and an
 * exact expiry: rounding a 15-minute token up to the hour bucket would let it
 * outlive what the user chose. Tokens without one keep the 6-field form, so
 * every token minted before 2.10.0 still verifies.
 */
export function issueToken(user: User, options: IssueTokenOptions = {}): string {
  const scope = normaliseScope(options.scope);
  const ttlS = options.expiresInS === undefined
    ? undefined
    : Math.min(TOKEN_TTL_S.max, Math.max(TOKEN_TTL_S.min, Math.floor(options.expiresInS)));
  const exp = ttlS !== undefined ? Date.now() + ttlS * 1000 : bucketedExpiry(TOKEN_TTL_MS, TOKEN_BUCKET_MS);
  const audHash = djb2(MCP_RESOURCE);
  const cid = options.clientId ?? (options.sid ? defaultClientId(options.sid, user.role) : `legacy-${user.id}`);
  const sid = options.sid ?? "";
  const fields = [user.id, user.role, exp, audHash, cid, sid];
  if (scope) fields.push(encodeScope(scope));
  const signed = signPayload(DOMAIN_TOKEN, fields.join("."));
  return `${AGENT_TOKEN_PREFIX}.${signed}`;
}

export interface TokenClaims {
  user: User;
  clientId: string;
  sid?: string;
  exp: number;
  /** Present on a scoped token (2.10.0); absent means the role's full reach. */
  scope?: TokenScope;
  /** Set by lib/management/auth.ts when the IdP user's permissions can't be
   *  worked out right now (2.11.0): refuse the call as retryable, never widen. */
  unavailable?: string;
}

/** Decode + verify a bearer token, enforcing audience binding (RFC 8707) and
 *  expiry. Does NOT check revocation — that needs the management store, see
 *  lib/management/auth.ts. */
export function claimsForToken(token: string): TokenClaims | null {
  const prefix = `${AGENT_TOKEN_PREFIX}.`;
  if (!token.startsWith(prefix)) return null;

  const payload = verifySigned(DOMAIN_TOKEN, token.slice(prefix.length));
  if (!payload) return null;

  const [userId, role, expStr, audHash, cid, sid, scopeField] = payload.split(".");
  const exp = Number(expStr);
  if (!userId || !role || !isRole(role) || !Number.isFinite(exp) || exp <= Date.now()) return null;
  if (audHash !== djb2(MCP_RESOURCE)) return null;
  // A scope that doesn't parse can only be our own bug; refusing the token is
  // the safe answer (treating it as unscoped would widen it).
  const scope = decodeScope(scopeField);
  if (scope === null) return null;

  const base = baseUser(userId, role);
  if (!base) return null;
  return {
    user: { ...base, role },
    clientId: cid || `legacy-${userId}`,
    sid: sid || undefined,
    exp,
    ...(scope && { scope }),
  };
}

/** Like userForSession, the role comes from the payload, not the USERS table. */
export function userForToken(token: string): User | null {
  return claimsForToken(token)?.user ?? null;
}

// ── Service tokens (NavWebMcp 3.9.0) ──────────────────────────────────────────
//
// Another service calling this one over /api/service/call. A service token
// names the service and the operations it may call (internal or public); it is
// no user's and no agent's, and has its own HMAC domain and prefix, so it is
// never accepted as a session or an agent token, nor they as it.

const DOMAIN_SERVICE = "v:";
export const SERVICE_TOKEN_PREFIX = "svc";
export const SERVICE_TOKEN_TTL_S = { default: 60 * 60, max: 24 * 60 * 60 } as const;
const SERVICE_ID = /^[a-z][a-z0-9-]{0,47}$/;
const OP_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export interface ServiceClaims {
  id: string;
  operations: string[];
  exp: number;
  /** When it was issued (ms): a revocation of the service refuses tokens issued before it. */
  iat: number;
  /** 3.10.0: the person (userId) who approves its confirmed writes. */
  owner?: string;
}

/** False in production without AUTH_SECRET: the built-in development key is
 *  public, and a service token signed with it could list any operation. */
export function serviceTokensEnabled(): boolean {
  return signingEnabled();
}

/** Problems with a service id and operation list, as messages (empty: fine). */
export function serviceTokenProblems(id: unknown, operations: unknown): string[] {
  const problems: string[] = [];
  if (typeof id !== "string" || !SERVICE_ID.test(id)) problems.push("id: lowercase letters, digits and dashes, starting with a letter (at most 48).");
  if (!Array.isArray(operations) || operations.length === 0 || operations.length > 100) problems.push("operations: 1 to 100 operation names.");
  else if (!operations.every((o) => typeof o === "string" && OP_NAME.test(o))) problems.push("operations: each must be an operation name.");
  return problems;
}

/** Mint a service token. Throws on a malformed id or list (callers check first). */
/** `options` is the lifetime in seconds, or { expiresInS, owner } (3.10.0). */
export function issueServiceToken(
  id: string, operations: readonly string[], options?: number | { expiresInS?: number; owner?: string }, now = Date.now(),
): string {
  const { expiresInS, owner } = typeof options === "number" || options === undefined ? { expiresInS: options, owner: undefined } : options;
  if (!serviceTokensEnabled()) throw new Error("issueServiceToken: set AUTH_SECRET to issue service tokens");
  const problems = serviceTokenProblems(id, operations);
  if (problems.length) throw new Error(`issueServiceToken: ${problems.join(" ")}`);
  const ttlS = Math.min(SERVICE_TOKEN_TTL_S.max, Math.max(60, Math.floor(expiresInS ?? SERVICE_TOKEN_TTL_S.default)));
  const payload = JSON.stringify({ i: id, o: [...new Set(operations)].sort(), e: now + ttlS * 1000, t: now, a: djb2(MCP_RESOURCE), ...(owner && { w: owner }) });
  return `${SERVICE_TOKEN_PREFIX}.${signPayload(DOMAIN_SERVICE, payload)}`;
}

/** Decode + verify a service token: signature, audience and expiry. */
export function claimsForServiceToken(token: string, now = Date.now()): ServiceClaims | null {
  const prefix = `${SERVICE_TOKEN_PREFIX}.`;
  if (!serviceTokensEnabled() || !token.startsWith(prefix)) return null;
  const payload = verifySigned(DOMAIN_SERVICE, token.slice(prefix.length));
  if (!payload) return null;
  try {
    const { i, o, e, t, a, w } = JSON.parse(payload) as { i?: unknown; o?: unknown; e?: unknown; t?: unknown; a?: unknown; w?: unknown };
    if (typeof e !== "number" || e <= now || typeof t !== "number" || a !== djb2(MCP_RESOURCE)) return null;
    if (serviceTokenProblems(i, o).length) return null;
    if (w !== undefined && typeof w !== "string") return null;
    return { id: i as string, operations: o as string[], exp: e, iat: t, ...(w && { owner: w }) };
  } catch {
    return null;
  }
}

// ── Auto-provisioning (demo mode only) ────────────────────────────────────────
//
// Login is required by default: a visitor with no valid session is sent to
// /login (app/page.tsx) and every API route answers 401.
//
// DEMO_MODE=true brings back the old judge-facing "land on the URL already signed
// in" behaviour: every route that needs a user calls getOrProvisionUser first, and
// it mints a fresh alice/customer session on the spot for a visitor with none.
// (Doing that in middleware is impossible — Edge runtime, no node:crypto.)
//
// The other demo shortcuts (built-in users, role switcher, "Reset demo data",
// simulated payments) follow demoEnabled() in lib/access/config.ts (3.11.1).

/** True only when DEMO_MODE is explicitly "true" (and demo mode is allowed at all). */
export function isDemoMode(): boolean {
  return demoAutoSignIn();
}

export const COOKIE_OPTS = {
  httpOnly: true,
  sameSite: "lax" as const,
  path: "/",
  secure: process.env.NODE_ENV === "production",
  maxAge: SESSION_TTL_MS / 1000, // seconds — an explicit maxAge survives an iOS
                                  // WKWebView (the ChatGPT in-app browser) tearing
                                  // down and re-launching; a bare session cookie
                                  // does not, and the judge would silently be
                                  // reset to customer every time they reopen the link.
};

type CookieStore = {
  get(name: string): { value: string } | undefined;
  set(name: string, value: string, options?: Record<string, unknown>): void;
};

export function getOrProvisionUser(
  cookieStore: CookieStore
): { user: User | null; provisioned: boolean; sid?: string } {
  const raw = cookieStore.get(SESSION_COOKIE)?.value;
  const existing = raw ? sessionForCookie(raw) : null;
  if (existing) return { user: existing.user, provisioned: false, sid: existing.sid };

  // Not in demo mode: no session means not signed in. The caller answers 401
  // (API routes) or redirects to /login (app/page.tsx).
  if (!isDemoMode()) return { user: null, provisioned: false };

  // A fresh id rather than the derived one: after a logout (which ends the
  // session server-side) a re-provisioned visitor must not land back on the
  // ended session.
  const alice = getUserById("u_alice")!;
  const sid = newSessionId();
  cookieStore.set(SESSION_COOKIE, createSession(alice, sid), COOKIE_OPTS);
  return { user: alice, provisioned: true, sid };
}

// ── Why a bearer token was refused (NavWebMcp 3.13.1, security P10) ──────────

export interface TokenRejection {
  kind: "agent" | "service" | "unknown";
  /** invalid: no valid signature (anonymous); expired; audience: another resource;
   *  malformed: signed by us but not a token we'd accept. */
  reason: "invalid" | "expired" | "audience" | "malformed";
  /** Who it names, only when the signature checks out. */
  clientId?: string;
  userId?: string;
  serviceId?: string;
}

/** For the audit trail: what a refused token was, never its value. */
export function inspectRejectedToken(token: string, now = Date.now()): TokenRejection {
  if (token.startsWith(`${AGENT_TOKEN_PREFIX}.`)) {
    const payload = verifySigned(DOMAIN_TOKEN, token.slice(AGENT_TOKEN_PREFIX.length + 1));
    if (!payload) return { kind: "agent", reason: "invalid" };
    const [userId, , expStr, audHash, cid] = payload.split(".");
    const who = { kind: "agent" as const, ...(userId && { userId: userId.slice(0, 64) }), ...(cid && { clientId: cid.slice(0, 64) }) };
    if (!(Number(expStr) > now)) return { ...who, reason: "expired" };
    if (audHash !== djb2(MCP_RESOURCE)) return { ...who, reason: "audience" };
    return { ...who, reason: "malformed" };
  }
  if (token.startsWith(`${SERVICE_TOKEN_PREFIX}.`)) {
    const payload = verifySigned(DOMAIN_SERVICE, token.slice(SERVICE_TOKEN_PREFIX.length + 1));
    if (!payload) return { kind: "service", reason: "invalid" };
    try {
      const { i, e, a } = JSON.parse(payload) as { i?: unknown; e?: unknown; a?: unknown };
      const who = { kind: "service" as const, ...(typeof i === "string" && { serviceId: i.slice(0, 64) }) };
      if (!(typeof e === "number" && e > now)) return { ...who, reason: "expired" };
      if (a !== djb2(MCP_RESOURCE)) return { ...who, reason: "audience" };
      return { ...who, reason: "malformed" };
    } catch {
      return { kind: "service", reason: "invalid" };
    }
  }
  return { kind: "unknown", reason: "invalid" };
}
