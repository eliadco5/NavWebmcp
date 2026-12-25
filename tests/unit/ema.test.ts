// @vitest-environment node
// Enterprise-Managed Authorization (NavWebMcp 2.13.0): the JWT bearer grant
// with an ID-JAG from the organisation's IdP. Trusted issuers (the sign-in IdP
// by discovery, EMA_TRUSTED_ISSUERS by jwks_uri), every draft §4.4.1 check,
// confidential clients only, one use per ID-JAG, no refresh token, the scope
// claim, account linking by subject then email, the role from lib/access, and
// the metadata and capability that advertise it.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'
import { OIDC_CLIENT, OIDC_ISSUER, mockOidcProvider } from '@/tests/idp-helpers'

const ENV = ['AUTH_MODE', 'IDP_ISSUER', 'IDP_CLIENT_ID', 'IDP_CLIENT_SECRET', 'IDP_ROLE_MAP', 'IDP_PERMISSION_MAP', 'IDP_PERMISSIONS_SOURCE',
  'APP_BASE_URL', 'EMA_ENABLED', 'EMA_TRUSTED_ISSUERS', 'OAUTH_ENABLED']
const saved: Record<string, string | undefined> = {}
const ORIGIN = 'http://localhost:3000'
const GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer'

let idp: Awaited<ReturnType<typeof mockOidcProvider>>

beforeEach(async () => {
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.REDIS_URL
  process.env.APP_BASE_URL = ORIGIN
  process.env.AUTH_MODE = 'idp'
  process.env.IDP_ISSUER = OIDC_ISSUER
  process.env.IDP_CLIENT_ID = OIDC_CLIENT
  process.env.IDP_ROLE_MAP = JSON.stringify({ 'hotel-front-desk': 'support', 'hotel-managers': 'admin' })
  delete process.env.EMA_TRUSTED_ISSUERS
  idp = await mockOidcProvider()
  globalThis.__oidcFetch = idp.fetch as typeof globalThis.__oidcFetch
  await import('@/lib/operations/index')
})
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
})

async function confidentialClient() {
  const route = await import('@/app/api/oauth/register/route')
  const res = await route.POST(new NextRequest(`${ORIGIN}/api/oauth/register`, {
    headers: { 'Content-Type': 'application/json' }, method: 'POST', body: JSON.stringify({ client_name: 'Org agent', redirect_uris: ['https://agent.example/cb'], token_endpoint_auth_method: 'client_secret_post' }),
  }))
  return (await res.json()) as { client_id: string; client_secret: string }
}

async function token(body: Record<string, string>) {
  const route = await import('@/app/api/oauth/token/route')
  const res = await route.POST(new NextRequest(`${ORIGIN}/api/oauth/token`, { method: 'POST', body: new URLSearchParams(body), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }))
  return { status: res.status, body: await res.json() }
}

/** A valid ID-JAG for this client and person; `over` changes claims. */
function jag(clientId: string, over: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
  return idp.idJag({ sub: 'emp-1', aud: ORIGIN, client_id: clientId, resource: `${ORIGIN}/api/mcp`, email: 'ana@hotel.example', groups: ['hotel-front-desk'], ...over }, header)
}

async function redeem(c: { client_id: string; client_secret: string }, assertion: string, extra: Record<string, string> = {}) {
  return token({ grant_type: GRANT, assertion, client_id: c.client_id, client_secret: c.client_secret, ...extra })
}

describe('metadata and capability', () => {
  it('advertises the jwt-bearer grant and the ID-JAG profile only when an IdP is trusted', async () => {
    const as = await (await import('@/app/.well-known/oauth-authorization-server/route')).GET().json()
    expect(as.grant_types_supported).toContain(GRANT)
    expect(as.authorization_grant_profiles_supported).toEqual(['urn:ietf:params:oauth:grant-profile:id-jag'])
    expect(as.extensions).toHaveProperty(['io.modelcontextprotocol/enterprise-managed-authorization'])
    delete process.env.IDP_ISSUER
    const off = await (await import('@/app/.well-known/oauth-authorization-server/route')).GET().json()
    expect(off.grant_types_supported).not.toContain(GRANT)
    expect(off.authorization_grant_profiles_supported).toBeUndefined()
    process.env.IDP_ISSUER = OIDC_ISSUER
    process.env.EMA_ENABLED = 'false'
    const { emaEnabled } = await import('@/lib/oauth/id-jag')
    expect(emaEnabled()).toBe(false)
  })
})

describe('the JWT bearer grant', () => {
  it('a valid ID-JAG gives an access token for the person, with no refresh token', async () => {
    const c = await confidentialClient()
    const t = await redeem(c, await jag(c.client_id))
    expect(t.status).toBe(200)
    expect(t.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'booking:read booking:write' })
    expect(t.body.refresh_token).toBeUndefined()
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    const claims = await authenticateAgentToken(t.body.access_token)
    expect(claims?.user.role).toBe('support')
    expect(claims?.user.principal?.idp).toMatchObject({ protocol: 'id-jag', issuer: OIDC_ISSUER, subject: 'emp-1', email: 'ana@hotel.example' })
    const { getClient } = await import('@/lib/management/sessions')
    expect(await getClient(claims!.clientId)).toMatchObject({ kind: 'oauth', grant: 'id-jag', label: 'Org agent', oauthClientId: c.client_id })
  })

  it('each ID-JAG is accepted once; a fresh one reuses the same agent client', async () => {
    const c = await confidentialClient()
    const a = await jag(c.client_id)
    const first = await redeem(c, a)
    expect(first.status).toBe(200)
    expect((await redeem(c, a)).body.error).toBe('invalid_grant')
    const second = await redeem(c, await jag(c.client_id))
    const { claimsForToken } = await import('@/lib/auth-tokens')
    expect(claimsForToken(second.body.access_token)!.clientId).toBe(claimsForToken(first.body.access_token)!.clientId)
  })

  it('refuses public clients, a wrong secret, and the grant when no IdP is trusted', async () => {
    const reg = await import('@/app/api/oauth/register/route')
    const pub = await (await reg.POST(new NextRequest(`${ORIGIN}/api/oauth/register`, { headers: { 'Content-Type': 'application/json' }, method: 'POST', body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:1/cb'] }) }))).json()
    const t = await token({ grant_type: GRANT, assertion: await jag(pub.client_id), client_id: pub.client_id })
    expect(t).toMatchObject({ status: 401, body: { error: 'invalid_client' } })
    const c = await confidentialClient()
    expect((await redeem({ ...c, client_secret: 'wrong' }, await jag(c.client_id))).body.error).toBe('invalid_client')
    delete process.env.IDP_ISSUER
    expect((await redeem(c, await jag(c.client_id))).body.error).toBe('unsupported_grant_type')
  })

  it('checks typ, issuer, signature, aud, client_id, lifetime, resource', async () => {
    const c = await confidentialClient()
    const other = await confidentialClient()
    const now = Math.floor(Date.now() / 1000)
    const cases: [string, Promise<string>][] = [
      ['typ', jag(c.client_id, {}, { typ: 'JWT' })],
      ['issuer', jag(c.client_id, { iss: 'https://evil.example' })],
      ['aud', jag(c.client_id, { aud: 'https://other-as.example' })],
      ['aud array of two', jag(c.client_id, { aud: [ORIGIN, 'https://other-as.example'] })],
      ['client_id', jag(other.client_id)],
      ['expired', jag(c.client_id, { iat: now - 600, exp: now - 120 })],
      ['too long', jag(c.client_id, { exp: now + 3600 })],
      ['resource', jag(c.client_id, { resource: 'https://other.example/mcp' })],
    ]
    for (const [name, p] of cases) {
      const r = await redeem(c, await p)
      expect(r.body.error, name).toBe('invalid_grant')
    }
    // Signed by a key that isn't the IdP's.
    const { privateKey } = await generateKeyPair('RS256')
    const forged = await new SignJWT({ sub: 'emp-1', aud: ORIGIN, client_id: c.client_id, jti: crypto.randomUUID() })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1', typ: 'oauth-id-jag+jwt' }).setIssuer(OIDC_ISSUER).setIssuedAt().setExpirationTime('5m').sign(privateKey)
    expect((await redeem(c, forged)).body.error).toBe('invalid_grant')
    // A resource parameter for another server.
    expect((await redeem(c, await jag(c.client_id), { resource: 'https://other.example/mcp' })).body.error).toBe('invalid_target')
  })

  it("the ID-JAG's scope narrows the token; booking:read only means read only", async () => {
    const c = await confidentialClient()
    const t = await redeem(c, await jag(c.client_id, { scope: 'booking:read' }))
    expect(t.body.scope).toBe('booking:read')
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    expect((await authenticateAgentToken(t.body.access_token))?.scope).toEqual({ permissions: ['read'] })
  })

  it('a person whose groups give no access gets access_denied, and the denial is audited', async () => {
    const c = await confidentialClient()
    const t = await redeem(c, await jag(c.client_id, { sub: 'emp-2', email: 'x@hotel.example', groups: ['visitors'] }))
    expect(t.body.error).toBe('access_denied')
    const { queryAudit } = await import('@/lib/audit')
    const events = (await queryAudit({ action: 'auth.ema_token_issued' })).events
    expect(events.some((e: { outcome: string; errorCode?: string }) => e.outcome === 'denied' && e.errorCode === 'NO_ACCESS')).toBe(true)
  })
})

describe('account linking', () => {
  // 3.11.2: linking needs the operator's permission for the issuer and domain,
  // and an email the issuer says it verified.
  const allowLinking = () => { process.env.EMA_TRUSTED_ISSUERS = JSON.stringify([{ issuer: OIDC_ISSUER, link_email_domains: ['hotel.example'] }]) }

  it('links by email to an existing SSO account on first contact, then by subject', async () => {
    allowLinking()
    const { upsertIdpUser } = await import('@/lib/access/idp-users')
    const existing = await upsertIdpUser({ protocol: 'saml', issuer: 'https://saml.hotel.example', subject: 'ana-nameid', email: 'Ana@Hotel.example', displayName: 'Ana', groups: ['hotel-managers'] })
    const c = await confidentialClient()
    // No groups in the ID-JAG: the linked account's groups decide.
    const t = await redeem(c, await jag(c.client_id, { sub: 'emp-9', groups: undefined, email_verified: true }))
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    const claims = await authenticateAgentToken(t.body.access_token)
    expect(claims?.user.id).toBe(existing.userId)
    expect(claims?.user.role).toBe('admin')
    // Next time the email isn't needed: the link is by subject.
    const again = await redeem(c, await jag(c.client_id, { sub: 'emp-9', email: undefined, groups: undefined }))
    expect((await authenticateAgentToken(again.body.access_token))?.user.id).toBe(existing.userId)
  })
})

describe('account linking is earned (3.11.2, security P2)', () => {
  const SAML_ISS = 'https://saml.hotel.example'
  async function adminAccount(email = 'boss@hotel.example', issuer = SAML_ISS, subject = 'boss-nameid') {
    const { upsertIdpUser } = await import('@/lib/access/idp-users')
    return upsertIdpUser({ protocol: 'saml', issuer, subject, email, displayName: 'Boss', groups: ['hotel-managers'] })
  }
  async function links(id: string) {
    const { getRecord } = await import('@/lib/management/records')
    const { idpUserId } = await import('@/lib/access/idp-users')
    return getRecord('idpLinks', idpUserId(OIDC_ISSUER, id))
  }
  const allow = (domains = ['hotel.example']) => { process.env.EMA_TRUSTED_ISSUERS = JSON.stringify([{ issuer: OIDC_ISSUER, link_email_domains: domains }]) }

  it.each([
    ['email_verified absent', {}, true],
    ['email_verified false', { email_verified: false }, true],
    ['the issuer may not link that domain', { email_verified: true }, false],
  ])('%s: a new person with only their own groups, no link', async (_why, claims, allowed) => {
    if (allowed) allow(); else allow(['partner.example'])
    const boss = await adminAccount()
    const c = await confidentialClient()
    const t = await redeem(c, await jag(c.client_id, { sub: `att-${Math.random()}`, email: 'boss@hotel.example', groups: ['hotel-front-desk'], ...claims }))
    expect(t.status).toBe(200)
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    const who = await authenticateAgentToken(t.body.access_token)
    expect(who?.user.id).not.toBe(boss.userId)
    expect(who?.user.role).toBe('support')
  })

  it('the same issuer with another subject is another person, never linked', async () => {
    allow()
    const boss = await adminAccount('boss@hotel.example', OIDC_ISSUER, 'boss-sub')
    const c = await confidentialClient()
    const t = await redeem(c, await jag(c.client_id, { sub: 'impostor', email: 'boss@hotel.example', email_verified: true, groups: ['hotel-front-desk'] }))
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    const who = await authenticateAgentToken(t.body.access_token)
    expect(who?.user.id).not.toBe(boss.userId)
    expect(who?.user.role).toBe('support')
    expect(await links('impostor')).toBeNull()
  })

  it("a linked account's token never exceeds the ID-JAG's groups, on first contact and later", async () => {
    allow()
    const boss = await adminAccount()
    const c = await confidentialClient()
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    const first = await redeem(c, await jag(c.client_id, { sub: 'boss-oidc', email: 'boss@hotel.example', email_verified: true, groups: ['hotel-front-desk'] }))
    expect(first.status).toBe(200)
    const a = await authenticateAgentToken(first.body.access_token)
    expect(a?.user.id).toBe(boss.userId) // linked: the same person's data
    expect(a?.user.role).toBe('support') // but only what this IdP says now
    expect(await links('boss-oidc')).not.toBeNull()
    // Later contact, found through the link: still capped, on every request.
    const later = await redeem(c, await jag(c.client_id, { sub: 'boss-oidc', email: undefined, groups: ['hotel-front-desk'] }))
    expect((await authenticateAgentToken(later.body.access_token))?.user.role).toBe('support')
    expect((await authenticateAgentToken(first.body.access_token))?.user.role).toBe('support')
    // An empty groups claim: no access at all.
    const none = await redeem(c, await jag(c.client_id, { sub: 'boss-oidc', email: undefined, groups: [] }))
    expect(none.body.error).toBe('access_denied')
  })
})

describe('EMA_TRUSTED_ISSUERS', () => {
  it('trusts another issuer by its jwks_uri, with only the algorithms listed', async () => {
    const { privateKey, publicKey } = await generateKeyPair('ES256')
    const jwk = { ...(await exportJWK(publicKey)), kid: 'e1', alg: 'ES256' }
    const ISS = 'https://login.partner.example'
    process.env.EMA_TRUSTED_ISSUERS = JSON.stringify([{ issuer: ISS, jwks_uri: `${ISS}/keys`, algorithms: ['ES256', 'HS256'], groups_claim: 'roles' }])
    globalThis.__oidcFetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      return url.href === `${ISS}/keys` ? Response.json({ keys: [jwk] }) : idp.fetch(input)
    }) as typeof globalThis.__oidcFetch
    const { trustedIssuers } = await import('@/lib/oauth/id-jag')
    expect(trustedIssuers().find((t) => t.issuer === ISS)?.algorithms).toEqual(['ES256']) // HS256 dropped: asymmetric only
    const c = await confidentialClient()
    const assertion = await new SignJWT({ sub: 'p-1', aud: ORIGIN, client_id: c.client_id, jti: crypto.randomUUID(), roles: ['hotel-front-desk'] })
      .setProtectedHeader({ alg: 'ES256', kid: 'e1', typ: 'oauth-id-jag+jwt' }).setIssuer(ISS).setIssuedAt().setExpirationTime('5m').sign(privateKey)
    const t = await redeem(c, assertion)
    expect(t.status).toBe(200)
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    expect((await authenticateAgentToken(t.body.access_token))?.user.principal?.idp?.issuer).toBe(ISS)
  })
})
