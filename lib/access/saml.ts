// SAML 2.0 sign-in (NavWebMcp 2.11.0), as a service provider, through
// `@node-saml/node-saml`. Server-only.
//
// - AuthnRequest by HTTP-Redirect; the Response comes back by HTTP-POST to the
//   ACS. The assertion must be signed by the IdP's certificate (SAML_IDP_CERT).
// - The IdP's POST is cross-site, so it carries no Lax cookie: the round trip's
//   state rides in RelayState, signed by us and expiring.
// - Each assertion is accepted once (its ID is recorded in shared state with
//   SET NX, 3.11.2: for as long as the assertion itself could be accepted), so
//   a captured POST can't be replayed, on any instance.
// - 3.11.2: the round trip is bound to the browser that started it: /start sets
//   a random nonce in a cookie (SameSite=None, so the IdP's cross-site POST
//   carries it) and its hash in the RelayState; the ACS requires both to match.
// - InResponseTo isn't checked against a stored request (that needs a store
//   shared by every instance); the signed RelayState and the one-use assertion
//   cover what it would.
import crypto from "node:crypto";
import { SAML, ValidateInResponseTo, type Profile } from "@node-saml/node-saml";
import { DOMParser } from "@xmldom/xmldom";
import { markOnce } from "@/lib/one-use";
import { samlSettings, type SamlSettings } from "./config";
import { normaliseGroups } from "./policy";
import type { SignedInIdentity } from "./signin";

/** 3.11.2: the cookie that binds a SAML sign-in to the browser that started it. */
export const SAML_BROWSER_COOKIE = "nwm_saml";

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("base64url");

/** A random nonce for the browser's cookie, and its hash for the RelayState. */
export function newBrowserNonce(): { nonce: string; hash: string } {
  const nonce = crypto.randomBytes(24).toString("base64url");
  return { nonce, hash: sha256(nonce) };
}

/** True when the posting browser holds the nonce the RelayState was minted for. */
export function sameBrowser(nonce: string | undefined, hash: string | undefined): boolean {
  if (!nonce || !hash) return false;
  const a = Buffer.from(sha256(nonce)), b = Buffer.from(hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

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
    acceptedClockSkewMs: CLOCK_SKEW_MS,
  });
}

const CLOCK_SKEW_MS = 5000;
/** The least time an assertion id is remembered. */
const MIN_RECORD_MS = 10 * 60 * 1000;
/** 3.11.2: an assertion acceptable for longer than this is refused outright. */
const MAX_ASSERTION_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** True the first time an assertion id is seen (for `ttlMs`), on any instance. */
export function firstUse(id: string, ttlMs = MIN_RECORD_MS, now = Date.now()): Promise<boolean> {
  return markOnce("saml", id, ttlMs, now);
}

/** The last moment the assertion could still be accepted: the later of its
 *  Conditions and bearer SubjectConfirmationData NotOnOrAfter (ms), or null
 *  when it names neither. Read from the signed assertion itself. */
export function assertionNotOnOrAfter(profile: Profile): number | null {
  const xml = profile.getAssertionXml?.();
  if (!xml) return null;
  const doc = new DOMParser().parseFromString(xml, "text/xml");
  let latest: number | null = null;
  for (const tag of ["Conditions", "SubjectConfirmationData"]) {
    const nodes = doc.getElementsByTagNameNS(SAML_NS, tag);
    for (let i = 0; i < nodes.length; i++) {
      const t = Date.parse(nodes.item(i)!.getAttribute("NotOnOrAfter") ?? "");
      if (Number.isFinite(t)) latest = latest === null ? t : Math.max(latest, t);
    }
  }
  return latest;
}

/** How long to remember an assertion id: at least as long as it could still be
 *  accepted (3.11.2; it was a fixed 10 minutes, so a longer-lived assertion
 *  could be replayed once the record lapsed). Null: it lives too long to accept. */
export function recordLifetimeMs(profile: Profile, now = Date.now()): number | null {
  const until = assertionNotOnOrAfter(profile);
  const left = until === null ? 0 : until - now + CLOCK_SKEW_MS;
  if (left > MAX_ASSERTION_LIFETIME_MS) return null;
  return Math.max(MIN_RECORD_MS, left);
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

export async function finishSaml(origin: string, samlResponse: string, now = Date.now()): Promise<SignedInIdentity> {
  const { profile } = await samlClient(origin).validatePostResponseAsync({ SAMLResponse: samlResponse });
  if (!profile?.nameID) throw new Error("The SAML response names nobody.");
  const id = String((profile as Record<string, unknown>).ID ?? profile.sessionIndex ?? `${profile.nameID}@${(profile as Record<string, unknown>).issueInstant ?? ""}`);
  const ttlMs = recordLifetimeMs(profile, now);
  if (ttlMs === null) throw new Error("This SAML assertion is valid for longer than 24 hours; shorten its lifetime at the IdP.");
  if (!(await firstUse(id, ttlMs, now))) throw new Error("This SAML assertion was already used.");
  return identityFromProfile(profile);
}
