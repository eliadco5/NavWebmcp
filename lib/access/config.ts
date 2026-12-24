// Sign-in settings (NavWebMcp 2.11.0). Read at call time, so tests can set the
// environment per case. Server-only in practice, but has no Node imports.
//
//   AUTH_MODE=local (default)  the built-in users and passwords, exactly as before
//   AUTH_MODE=idp              people sign in through the organisation's IdP:
//                              OIDC (IDP_ISSUER, IDP_CLIENT_ID, IDP_CLIENT_SECRET)
//                              and/or SAML (SAML_ENTRY_POINT, SAML_IDP_CERT, ...)
import type { Role } from "@/lib/auth";
import type { SignInMode } from "@navwebmcp/server";

const ROLES: readonly Role[] = ["customer", "support", "admin"];

export function authMode(): SignInMode {
  return process.env.AUTH_MODE === "idp" ? "idp" : "local";
}

// ── Demo mode (3.11.1: opt-in) ───────────────────────────────────────────────
//
// The demo shortcuts: the built-in users (alice, bob, carol) and their published
// password, the role switcher, "Reset demo data" and the simulated payment
// gateway. They are for a demo, and work only where someone chose one:
//
//   DEMO_MODE=on     the shortcuts, sign-in required
//   DEMO_MODE=true   the shortcuts, and a first-time visitor is signed in as alice
//   DEMO_MODE=false  none of them, anywhere
//   unset            none in production (NODE_ENV=production: `next start`,
//                    Vercel); on in `next dev` and the tests
//
// Never with AUTH_MODE=idp: there the organisation decides who signs in.

/** True when the demo shortcuts are on (see above). One decision for all of them. */
export function demoEnabled(): boolean {
  if (authMode() === "idp") return false;
  const v = process.env.DEMO_MODE;
  if (v === "true" || v === "on") return true;
  if (v === "false") return false;
  return process.env.NODE_ENV !== "production";
}

/** DEMO_MODE=true: a visitor with no session is signed in as alice. */
export function demoAutoSignIn(): boolean {
  return process.env.DEMO_MODE === "true" && demoEnabled();
}

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  scopes: string;
  /** Claim holding the person's groups (Keycloak, Okta, Entra: "groups"). */
  groupsClaim: string;
  /** Plain-http issuer allowed (local Keycloak); never in production. */
  allowHttp: boolean;
}

export function oidcSettings(): OidcSettings | null {
  const issuer = process.env.IDP_ISSUER;
  const clientId = process.env.IDP_CLIENT_ID;
  if (!issuer || !clientId) return null;
  return {
    issuer,
    clientId,
    clientSecret: process.env.IDP_CLIENT_SECRET || undefined,
    scopes: process.env.IDP_SCOPES || "openid email profile",
    groupsClaim: process.env.IDP_ROLES_CLAIM || "groups",
    allowHttp: issuer.startsWith("http://") && (process.env.IDP_ALLOW_HTTP === "true" || /^http:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(issuer)),
  };
}

export interface SamlSettings {
  /** The IdP's single sign-on URL (HTTP-Redirect binding). */
  entryPoint: string;
  /** The IdP's signing certificate(s), PEM or bare base64; several separated by commas. */
  idpCert: string[];
  /** The IdP's entity id, recorded as the identity's issuer. */
  idpIssuer: string;
  /** This app's SP entity id; defaults to its metadata URL. */
  spEntityId?: string;
  groupsAttribute: string;
  emailAttribute: string;
}

export function samlSettings(): SamlSettings | null {
  const entryPoint = process.env.SAML_ENTRY_POINT;
  const cert = process.env.SAML_IDP_CERT;
  if (!entryPoint || !cert) return null;
  return {
    entryPoint,
    idpCert: cert.split(",").map((c) => c.trim()).filter(Boolean),
    idpIssuer: process.env.SAML_IDP_ISSUER || entryPoint,
    spEntityId: process.env.SAML_SP_ENTITY_ID || undefined,
    groupsAttribute: process.env.SAML_GROUPS_ATTRIBUTE || "groups",
    emailAttribute: process.env.SAML_EMAIL_ATTRIBUTE || "email",
  };
}

export type PermissionsSource = "claims" | "platform";

export function permissionsSource(): PermissionsSource {
  return process.env.IDP_PERMISSIONS_SOURCE === "platform" ? "platform" : "claims";
}

export interface PlatformSettings {
  url: string;
  token?: string;
  cacheMs: number;
  timeoutMs: number;
}

export function platformSettings(): PlatformSettings | null {
  const url = process.env.IDP_PERMISSIONS_URL;
  if (!url) return null;
  const n = (v: string | undefined, d: number) => (Number.isFinite(Number(v)) && Number(v) >= 0 && v !== "" && v !== undefined ? Number(v) : d);
  return {
    url,
    token: process.env.IDP_PERMISSIONS_TOKEN || undefined,
    cacheMs: n(process.env.IDP_PERMISSIONS_CACHE_SECONDS, 60) * 1000,
    timeoutMs: n(process.env.IDP_PERMISSIONS_TIMEOUT_MS, 2000),
  };
}

export interface GroupGrant {
  grant?: string[];
  deny?: string[];
}

function parseJson<T>(name: string): T | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    console.warn(`[access] ${name} is not valid JSON; ignored.`);
    return undefined;
  }
}

/** IDP_ROLE_MAP: group → role, e.g. {"hotel-front-desk":"support","hotel-managers":"admin"}. */
export function roleMap(): Record<string, Role> {
  const raw = parseJson<Record<string, unknown>>("IDP_ROLE_MAP") ?? {};
  const out: Record<string, Role> = {};
  for (const [group, role] of Object.entries(raw)) {
    if (ROLES.includes(role as Role)) out[group] = role as Role;
    else console.warn(`[access] IDP_ROLE_MAP: '${group}' maps to unknown role '${String(role)}'; ignored.`);
  }
  return out;
}

/** IDP_PERMISSION_MAP: group → { grant?, deny? } operation names, e.g.
 *  {"finance-readers":{"grant":["listPayments"]},"contractors":{"deny":["issueRefund"]}}. */
export function permissionMap(): Record<string, GroupGrant> {
  const raw = parseJson<Record<string, GroupGrant>>("IDP_PERMISSION_MAP") ?? {};
  const out: Record<string, GroupGrant> = {};
  const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);
  for (const [group, g] of Object.entries(raw)) {
    if (!g || typeof g !== "object") continue;
    out[group] = { grant: names(g.grant), deny: names(g.deny) };
  }
  return out;
}
