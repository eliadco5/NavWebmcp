// Test doubles for organisation sign-in (NavWebMcp 2.11.0): an in-process OIDC
// provider reached through openid-client's customFetch, and signed SAML
// responses from a fixture key. Nothing here talks to the network.
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose'
import { SignedXml } from 'xml-crypto'

export const OIDC_ISSUER = 'https://idp.test/realms/hotel'
export const OIDC_CLIENT = 'navwebmcp-app'

export interface MockPerson { sub: string; email?: string; name?: string; groups?: string[] }

/** An OIDC provider: discovery, JWKS, token and userinfo endpoints. `authorize`
 *  stands in for the person signing in: it returns the code the IdP would
 *  redirect back with. */
export async function mockOidcProvider() {
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }
  const codes = new Map<string, { person: MockPerson; nonce: string; challenge: string }>()
  const calls: string[] = []

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  const fetchImpl = async (input: string | URL | Request, init?: { method?: string; body?: unknown }): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    calls.push(url.pathname)
    if (url.pathname.endsWith('/.well-known/openid-configuration')) {
      return json({
        issuer: OIDC_ISSUER,
        authorization_endpoint: `${OIDC_ISSUER}/auth`,
        token_endpoint: `${OIDC_ISSUER}/token`,
        userinfo_endpoint: `${OIDC_ISSUER}/userinfo`,
        jwks_uri: `${OIDC_ISSUER}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      })
    }
    if (url.pathname.endsWith('/jwks')) return json({ keys: [jwk] })
    if (url.pathname.endsWith('/token')) {
      const form = new URLSearchParams(String(init?.body ?? ''))
      const entry = codes.get(form.get('code') ?? '')
      if (!entry) return json({ error: 'invalid_grant' }, 400)
      const verifier = form.get('code_verifier') ?? ''
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
      if (challenge !== entry.challenge) return json({ error: 'invalid_grant', error_description: 'PKCE' }, 400)
      codes.delete(form.get('code')!)
      const now = Math.floor(Date.now() / 1000)
      const idToken = await new SignJWT({
        nonce: entry.nonce,
        ...(entry.person.email && { email: entry.person.email }),
        ...(entry.person.name && { name: entry.person.name }),
        ...(entry.person.groups && { groups: entry.person.groups }),
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(OIDC_ISSUER).setAudience(OIDC_CLIENT).setSubject(entry.person.sub)
        .setIssuedAt(now).setExpirationTime(now + 300)
        .sign(privateKey)
      return json({ access_token: `at-${entry.person.sub}`, token_type: 'Bearer', expires_in: 300, id_token: idToken })
    }
    if (url.pathname.endsWith('/userinfo')) return json({ sub: 'unknown' })
    return json({ error: 'not_found' }, 404)
  }

  return {
    fetch: fetchImpl,
    calls,
    /** An ID-JAG (2.13.0) signed with the provider's key; `header`/`claims` override. */
    async idJag(claims: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
      const now = Math.floor(Date.now() / 1000)
      return new SignJWT({ jti: crypto.randomUUID(), iat: now, exp: now + 300, iss: OIDC_ISSUER, ...claims })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1', typ: 'oauth-id-jag+jwt', ...header })
        .sign(privateKey)
    },
    /** The person signs in at the IdP for this authorization URL: the callback query. */
    authorize(authorizationUrl: string, person: MockPerson): URLSearchParams {
      const u = new URL(authorizationUrl)
      const code = crypto.randomUUID()
      codes.set(code, { person, nonce: u.searchParams.get('nonce') ?? '', challenge: u.searchParams.get('code_challenge') ?? '' })
      return new URLSearchParams({ code, state: u.searchParams.get('state') ?? '', iss: OIDC_ISSUER })
    },
  }
}

// ── SAML ────────────────────────────────────────────────────────────────────

const FIXTURES = path.join(__dirname, 'fixtures', 'saml')
export const SAML_IDP_KEY = readFileSync(path.join(FIXTURES, 'idp-key.pem'), 'utf8')
export const SAML_IDP_CERT = readFileSync(path.join(FIXTURES, 'idp-cert.pem'), 'utf8')
export const SAML_IDP_ISSUER = 'https://saml.idp.test/metadata'

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** A base64 SAMLResponse with an assertion signed by the fixture key. */
export function signedSamlResponse(opts: {
  audience: string
  acs: string
  nameId: string
  email?: string
  groups?: string[]
  assertionId?: string
  key?: string
  notOnOrAfter?: Date
  /** One <Attribute> per group, as Keycloak's group mapper sends them. */
  splitGroups?: boolean
}): string {
  const now = new Date()
  const later = opts.notOnOrAfter ?? new Date(now.getTime() + 5 * 60_000)
  const id = opts.assertionId ?? `_a${crypto.randomUUID().replace(/-/g, '')}`
  const attrs = [
    ...(opts.email ? [`<saml:Attribute Name="email"><saml:AttributeValue>${esc(opts.email)}</saml:AttributeValue></saml:Attribute>`] : []),
    ...(opts.groups?.length
      ? opts.splitGroups
        ? opts.groups.map((g) => `<saml:Attribute Name="groups"><saml:AttributeValue>${esc(g)}</saml:AttributeValue></saml:Attribute>`)
        : [`<saml:Attribute Name="groups">${opts.groups.map((g) => `<saml:AttributeValue>${esc(g)}</saml:AttributeValue>`).join('')}</saml:Attribute>`]
      : []),
  ].join('')
  const assertion =
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" Version="2.0" IssueInstant="${now.toISOString()}">` +
    `<saml:Issuer>${SAML_IDP_ISSUER}</saml:Issuer>` +
    `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified">${esc(opts.nameId)}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${later.toISOString()}" Recipient="${opts.acs}"/></saml:SubjectConfirmation></saml:Subject>` +
    `<saml:Conditions NotBefore="${new Date(now.getTime() - 60_000).toISOString()}" NotOnOrAfter="${later.toISOString()}"><saml:AudienceRestriction><saml:Audience>${opts.audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="${now.toISOString()}" SessionIndex="${id}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
    (attrs ? `<saml:AttributeStatement>${attrs}</saml:AttributeStatement>` : '') +
    `</saml:Assertion>`
  const sig = new SignedXml({ privateKey: opts.key ?? SAML_IDP_KEY, signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256', canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#' })
  sig.addReference({
    xpath: `//*[local-name(.)='Assertion']`,
    transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
  })
  sig.computeSignature(assertion, { location: { reference: `//*[local-name(.)='Issuer']`, action: 'after' } })
  const response =
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_r${crypto.randomUUID().replace(/-/g, '')}" Version="2.0" IssueInstant="${now.toISOString()}" Destination="${opts.acs}">` +
    `<saml:Issuer xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">${SAML_IDP_ISSUER}</saml:Issuer>` +
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
    sig.getSignedXml() +
    `</samlp:Response>`
  return Buffer.from(response, 'utf8').toString('base64')
}
