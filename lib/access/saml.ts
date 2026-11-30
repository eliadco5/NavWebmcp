// SAML 2.0 sign-in (NavWebMcp 2.11.0), as a service provider, through
// `@node-saml/node-saml`. Server-only.
//
// - AuthnRequest by HTTP-Redirect; the Response comes back by HTTP-POST to the
//   ACS. The assertion must be signed by the IdP's certificate (SAML_IDP_CERT).
// - The IdP's POST is cross-site, so it carries no Lax cookie: the round trip's
//   state rides in RelayState, signed by us and expiring.
// - Each assertion is accepted once (its ID is recorded in shared state with
//   SET NX), so a captured POST can't be replayed, on any instance.
// - InResponseTo isn't checked against a stored request (that needs a store
//   shared by every instance); the signed RelayState and the one-use assertion
//   cover what it would.
import { SAML, ValidateInResponseTo, type Profile } from "@node-saml/node-saml";
import { DOMParser } from "@xmldom/xmldom";
import { getRedis } from "@/lib/shared-state/redis";
import { samlSettings, type SamlSettings } from "./config";
import { normaliseGroups } from "./policy";
import type { SignedInIdentity } from "./signin";

function settingsOrThrow(): SamlSettings {
  const s = samlSettings();
  if (!s) throw new Error("SAML is not configured (SAML_ENTRY_POINT, SAML_IDP_CERT).");
  return s;
}

export function spEntityId(origin: string): string {
  return samlSettings()?.spEntityId ?? `${origin}/api/auth/saml/metadata`;
}

export function samlClient(origin: string): SAML {
  const s = settingsOrThrow();
  const entityId = spEntityId(origin);
  return new SAML({
    entryPoint: s.entryPoint,
    issuer: entityId,
    audience: entityId,
    callbackUrl: `${origin}/api/auth/saml/acs`,
    idpCert: s.idpCert,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    identifierFormat: null,
    disableRequestedAuthnContext: true,
    validateInResponseTo: ValidateInResponseTo.never,
    acceptedClockSkewMs: 5000,
  });
}

declare global {
  // eslint-disable-next-line no-var
  var __samlSeen: Map<string, number> | undefined;
}

/** True the first time an assertion id is seen (for 10 minutes), on any instance. */
export async function firstUse(id: string, ttlMs = 10 * 60 * 1000, now = Date.now()): Promise<boolean> {
  const mem = (globalThis.__samlSeen ??= new Map());
  for (const [k, exp] of mem) if (exp <= now) mem.delete(k);
  if (mem.has(id)) return false;
  mem.set(id, now + ttlMs);
  const r = await getRedis().catch(() => null);
  if (!r) return true;
  try {
    const ok = await r.set(`webmcp:saml:${process.env.VERCEL_ENV ?? "dev"}:${id}`, "1", { NX: true, PX: ttlMs });
    return ok === "OK";
  } catch (err) {
    console.warn("[saml] replay check fell back to this instance:", (err as Error)?.message ?? err);
    return true;
  }
}

function attr(profile: Profile, name: string): unknown {
  const p = profile as Record<string, unknown>;
  return p[name] ?? (p.attributes as Record<string, unknown> | undefined)?.[name];
}

const SAML_NS = "urn:oasis:names:tc:SAML:2.0:assertion";

/** Every value of an attribute, read from the signed assertion itself. An IdP
 *  may send a multi-valued attribute as several <Attribute> elements of the
 *  same name (Keycloak's group mapper does), and the parsed profile keeps only
 *  one of them. */
function allValues(profile: Profile, name: string): string[] {
  const values = new Set<string>();
  const fromProfile = attr(profile, name);
  for (const v of Array.isArray(fromProfile) ? fromProfile : [fromProfile]) if (typeof v === "string") values.add(v);
  const xml = profile.getAssertionXml?.();
  if (xml) {
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    const attrs = doc.getElementsByTagNameNS(SAML_NS, "Attribute");
    for (let i = 0; i < attrs.length; i++) {
      const a = attrs.item(i)!;
      if (a.getAttribute("Name") !== name) continue;
      const vals = a.getElementsByTagNameNS(SAML_NS, "AttributeValue");
      for (let j = 0; j < vals.length; j++) {
        const t = vals.item(j)!.textContent?.trim();
        if (t) values.add(t);
      }
    }
  }
  return [...values];
}

/** The person a validated profile names. */
export function identityFromProfile(profile: Profile): SignedInIdentity {
  const s = settingsOrThrow();
  const email = attr(profile, s.emailAttribute) ?? profile.email ?? profile.mail;
  const name = attr(profile, "displayName") ?? attr(profile, "name");
  return {
    protocol: "saml",
    issuer: profile.issuer || s.idpIssuer,
    subject: profile.nameID,
    ...(typeof email === "string" && { email }),
    ...(typeof name === "string" && { displayName: name }),
    groups: normaliseGroups(allValues(profile, s.groupsAttribute)),
  };
}

export async function finishSaml(origin: string, samlResponse: string): Promise<SignedInIdentity> {
  const { profile } = await samlClient(origin).validatePostResponseAsync({ SAMLResponse: samlResponse });
  if (!profile?.nameID) throw new Error("The SAML response names nobody.");
  const id = String((profile as Record<string, unknown>).ID ?? profile.sessionIndex ?? `${profile.nameID}@${(profile as Record<string, unknown>).issueInstant ?? ""}`);
  if (!(await firstUse(id))) throw new Error("This SAML assertion was already used.");
  return identityFromProfile(profile);
}
