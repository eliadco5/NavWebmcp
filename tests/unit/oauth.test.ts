// @vitest-environment node
// The OAuth 2.1 authorization server (NavWebMcp 2.12.0): metadata, client
// registration (CIMD with SSRF guards, DCR), the authorization request checks,
// consent, PKCE, one-use codes, refresh rotation and reuse detection,
// revocation, configurable lifetimes, and an SSO user re-resolved on refresh.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))

const ENV = ['OAUTH_ENABLED', 'OAUTH_ACCESS_TOKEN_TTL_SECONDS', 'OAUTH_REFRESH_TOKENS', 'OAUTH_REFRESH_TOKEN_TTL_SECONDS', 'OAUTH_TRUSTED_CLIENT_HOSTS', 'APP_BASE_URL',
  'AUTH_MODE', 'IDP_ROLE_MAP', 'DEMO_MODE', 'OAUTH_REFRESH_CHAIN_MAX_SECONDS', 'IDP_CLAIMS_MAX_AGE_SECONDS', 'IDP_PERMISSIONS_SOURCE']
const saved: Record<string, string | undefined> = {}
const ORIGIN = 'http://localhost:3000'
const REDIRECT = 'http://127.0.0.1:8976/callback'

beforeEach(async () => {
  jar.clear()
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.REDIS_URL
  process.env.APP_BASE_URL = ORIGIN
  await import('@/lib/operations/index')
})
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
})

async function signIn(userId = 'u_alice') {
  const { createSession, newSessionId } = await import('@/lib/auth-tokens')
  const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
  const sid = newSessionId()
  const { startSession } = await import('@/lib/management/auth')
  await startSession(sid, getUserById(userId)!)
  jar.set(SESSION_COOKIE, createSession(getUserById(userId)!, sid))
  return sid
}

async function register(body: Record<string, unknown> = {}) {
  const route = await import('@/app/api/oauth/register/route')
  const res = await route.POST(new NextRequest(`${ORIGIN}/api/oauth/register`, {
    headers: { 'Content-Type': 'application/json' }, method: 'POST', body: JSON.stringify({ client_name: 'Test client', redirect_uris: [REDIRECT], ...body }),
  }))
  return { status: res.status, body: await res.json() }
}

function pkce() {
  const verifier = crypto.randomBytes(32).toString('base64url')
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') }
}

function authorizeUrl(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  const u = new URL(`${ORIGIN}/oauth/authorize`)
  for (const [k, v] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'st1', resource: `${ORIGIN}/api/mcp`, ...extra })) u.searchParams.set(k, v)
  return u
}

/** GET /oauth/authorize (signed in) then the consent decision. Returns the redirect back. */
async function authorizeAndConsent(url: URL, decision: Record<string, unknown> = { approve: true }) {
  const authorize = await import('@/app/oauth/authorize/route')
  const r = await authorize.GET(new NextRequest(url))
  const sealed = new URL(r.headers.get('location')!).searchParams.get('req')!
  const consent = await import('@/app/api/oauth/authorize/route')
  const d = await consent.POST(new NextRequest(`${ORIGIN}/api/oauth/authorize`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: JSON.stringify({ req: sealed, ...decision }),
  }))
  return new URL((await d.json()).redirect)
}

async function token(body: Record<string, string>) {
  const route = await import('@/app/api/oauth/token/route')
  const res = await route.POST(new NextRequest(`${ORIGIN}/api/oauth/token`, { method: 'POST', body: new URLSearchParams(body), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }))
  return { status: res.status, body: await res.json() }
}

async function fullFlow(decision: Record<string, unknown> = { approve: true }, extra: Record<string, string> = {}) {
  await signIn()
  const { body: reg } = await register()
  const { verifier, challenge } = pkce()
  const back = await authorizeAndConsent(authorizeUrl(reg.client_id, challenge, extra), decision)
  const t = await token({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: verifier, client_id: reg.client_id })
  return { reg, back, t, verifier }
}

describe('metadata', () => {
  it('advertises the authorization server, PKCE S256 only, CIMD and iss', async () => {
    const as = await (await import('@/app/.well-known/oauth-authorization-server/route')).GET().json()
    expect(as).toMatchObject({
      issuer: ORIGIN, authorization_endpoint: `${ORIGIN}/oauth/authorize`, token_endpoint: `${ORIGIN}/api/oauth/token`,
      code_challenge_methods_supported: ['S256'], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
      // 3.11.0: services get tokens with client_credentials.
      grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
    })
    const pr = await (await import('@/app/.well-known/oauth-protected-resource/route')).GET().json()
    expect(pr.authorization_servers).toEqual([ORIGIN])
  })

  it('OAUTH_ENABLED=false: no authorization server, pasted tokens only', async () => {
    process.env.OAUTH_ENABLED = 'false'
    expect((await import('@/app/.well-known/oauth-authorization-server/route')).GET().status).toBe(404)
    expect((await (await import('@/app/.well-known/oauth-protected-resource/route')).GET().json()).authorization_servers).toEqual([])
  })
})

describe('clients', () => {
  it('DCR: https or loopback redirect URIs only; a confidential client gets its secret once', async () => {
    expect((await register({ redirect_uris: ['http://evil.example/cb'] })).status).toBe(400)
    const pub = await register()
    expect(pub).toMatchObject({ status: 201, body: { token_endpoint_auth_method: 'none' } })
    expect(pub.body.client_secret).toBeUndefined()
    const conf = await register({ token_endpoint_auth_method: 'client_secret_post', redirect_uris: ['https://app.example/cb'] })
    expect(conf.body.client_secret).toMatch(/.{20,}/)
  })

  it('CIMD: fetched, client_id must match the URL; private hosts and untrusted hosts are refused', async () => {
    const { getOAuthClient } = await import('@/lib/oauth/clients')
    const url = 'https://agent.example/oauth/client.json'
    globalThis.__cimdFetch = async (u: URL) => new Response(JSON.stringify(u.href === url
      ? { client_id: url, client_name: 'Example Agent', redirect_uris: [REDIRECT, 'ftp://nope'] }
      : { client_id: 'https://someone.else/x.json', client_name: 'Liar', redirect_uris: [REDIRECT] }))
    expect(await getOAuthClient(url)).toMatchObject({ kind: 'cimd', name: 'Example Agent', redirectUris: [REDIRECT], authMethod: 'none' })
    await expect(getOAuthClient('https://agent.example/other.json')).rejects.toThrow(/doesn't match/)
    process.env.OAUTH_TRUSTED_CLIENT_HOSTS = 'trusted.example'
    globalThis.__cimdCache = undefined
    await expect(getOAuthClient(url)).rejects.toThrow(/not accepted/)
    delete process.env.OAUTH_TRUSTED_CLIENT_HOSTS
    globalThis.__cimdFetch = undefined
    await expect(getOAuthClient('https://127.0.0.1/client.json')).rejects.toThrow(/public address/)
    await expect(getOAuthClient('https://10.1.2.3/client.json')).rejects.toThrow(/public address/)
  })

  it('a loopback redirect may use any port; other redirects must match exactly', async () => {
    const { redirectUriMatches } = await import('@/lib/oauth/clients')
    expect(redirectUriMatches([REDIRECT], 'http://127.0.0.1:51000/callback')).toBe(true)
    expect(redirectUriMatches([REDIRECT], 'http://127.0.0.1:51000/other')).toBe(false)
    expect(redirectUriMatches(['https://app.example/cb'], 'https://app.example/cb/')).toBe(false)
  })
})

describe('the authorization request', () => {
  it('is refused on our page for an unknown client or redirect, and back to the client otherwise', async () => {
    await signIn()
    const { body: reg } = await register()
    const { challenge } = pkce()
    const authorize = await import('@/app/oauth/authorize/route')
    const unknown = await authorize.GET(new NextRequest(authorizeUrl('dcr_nope', challenge)))
    expect(unknown.status).toBe(400)
    const evil = await authorize.GET(new NextRequest(authorizeUrl(reg.client_id, challenge, { redirect_uri: 'https://evil.example/cb' })))
    expect(evil.status).toBe(400)
    expect(evil.headers.get('location')).toBeNull()
    const noPkce = await authorize.GET(new NextRequest(authorizeUrl(reg.client_id, challenge, { code_challenge_method: 'plain' })))
    expect(new URL(noPkce.headers.get('location')!).searchParams.get('error')).toBe('invalid_request')
    const other = await authorize.GET(new NextRequest(authorizeUrl(reg.client_id, challenge, { resource: 'https://other.example/mcp' })))
    expect(new URL(other.headers.get('location')!).searchParams.get('error')).toBe('invalid_target')
  })

  // 3.11.2 (security P2): anyone can register a client, so an error never
  // sends a visitor to its (non-loopback) redirect URI unasked.
  it.each([true, false])('a self-registered external redirect gets the error on our page, no 3xx (signed in: %s)', async (signedIn) => {
    if (signedIn) await signIn()
    const { body: reg } = await register({ redirect_uris: ['https://phish.example/cb'] })
    const authorize = await import('@/app/oauth/authorize/route')
    const bad = await authorize.GET(new NextRequest(authorizeUrl(reg.client_id, pkce().challenge, { redirect_uri: 'https://phish.example/cb', response_type: 'token' })))
    expect(bad.status).toBe(400)
    expect(bad.headers.get('location')).toBeNull()
    expect(await bad.text()).toMatch(/response_type=code/)
    // A valid request still reaches consent (or sign-in).
    const good = await authorize.GET(new NextRequest(authorizeUrl(reg.client_id, pkce().challenge, { redirect_uri: 'https://phish.example/cb' })))
    expect(good.status).toBe(302)
    expect(new URL(good.headers.get('location')!).origin).toBe(ORIGIN)
  })

  it('a person who is not signed in goes to /login and comes back', async () => {
    const { body: reg } = await register()
    const authorize = await import('@/app/oauth/authorize/route')
    const r = await authorize.GET(new NextRequest(authorizeUrl(reg.client_id, pkce().challenge)))
    expect(r.headers.get('location')).toMatch(/^http:\/\/localhost:3000\/login\?returnTo=%2Foauth%2Fauthorize%3F/)
  })

  it('a consent POST from another origin is refused; denying sends access_denied', async () => {
    await signIn()
    const { body: reg } = await register()
    const authorize = await import('@/app/oauth/authorize/route')
    const r = await authorize.GET(new NextRequest(authorizeUrl(reg.client_id, pkce().challenge)))
    const sealed = new URL(r.headers.get('location')!).searchParams.get('req')!
    const consent = await import('@/app/api/oauth/authorize/route')
    const csrf = await consent.POST(new NextRequest(`${ORIGIN}/api/oauth/authorize`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: JSON.stringify({ req: sealed, approve: true }) }))
    expect(csrf.status).toBe(403)
    const deny = await authorizeAndConsent(authorizeUrl(reg.client_id, pkce().challenge), { approve: false })
    expect(deny.searchParams.get('error')).toBe('access_denied')
    expect(deny.searchParams.get('state')).toBe('st1')
    expect(deny.searchParams.get('iss')).toBe(ORIGIN)
  })
})

describe('codes and tokens', () => {
  it('a code gives an access token for the approved scope; the agent client is recorded as oauth', async () => {
    const { t, back, reg } = await fullFlow({ approve: true, scope: { permissions: ['read'], modules: ['reservation'] } })
    expect(back.searchParams.get('iss')).toBe(ORIGIN)
    expect(t.status).toBe(200)
    expect(t.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'booking:read' })
    expect(t.body.refresh_token).toMatch(/^rt1\./)
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    const claims = await authenticateAgentToken(t.body.access_token)
    expect(claims?.scope).toEqual({ permissions: ['read'], modules: ['reservation'] })
    const { getClient } = await import('@/lib/management/sessions')
    expect(await getClient(claims!.clientId)).toMatchObject({ kind: 'oauth', label: 'Test client', oauthClientId: reg.client_id })
  })

  it('a client asking only booking:read cannot be widened on the consent screen', async () => {
    const { t } = await fullFlow({ approve: true }, { scope: 'booking:read' })
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    expect((await authenticateAgentToken(t.body.access_token))?.scope).toEqual({ permissions: ['read'] })
  })

  it('a code is used once, by its client, with its verifier and redirect URI', async () => {
    await signIn()
    const { body: reg } = await register()
    const { body: other } = await register()
    const { verifier, challenge } = pkce()
    const back = await authorizeAndConsent(authorizeUrl(reg.client_id, challenge))
    const code = back.searchParams.get('code')!
    expect((await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier, client_id: other.client_id })).body.error).toBe('invalid_grant')
    expect((await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: pkce().verifier, client_id: reg.client_id })).body.error).toBe('invalid_grant')
    expect((await token({ grant_type: 'authorization_code', code, redirect_uri: 'http://127.0.0.1:1/other', code_verifier: verifier, client_id: reg.client_id })).body.error).toBe('invalid_grant')
    expect((await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier, client_id: reg.client_id })).status).toBe(200)
    expect((await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier, client_id: reg.client_id })).body.error).toBe('invalid_grant')
  })

  it('a confidential client must authenticate at the token endpoint', async () => {
    await signIn()
    const { body: reg } = await register({ token_endpoint_auth_method: 'client_secret_basic' })
    const { verifier, challenge } = pkce()
    const back = await authorizeAndConsent(authorizeUrl(reg.client_id, challenge))
    const route = await import('@/app/api/oauth/token/route')
    const form = { grant_type: 'authorization_code', code: back.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: verifier }
    const anon = await route.POST(new NextRequest(`${ORIGIN}/api/oauth/token`, { method: 'POST', body: new URLSearchParams({ ...form, client_id: reg.client_id }) }))
    expect(anon.status).toBe(401)
    const basic = Buffer.from(`${reg.client_id}:${reg.client_secret}`).toString('base64')
    const ok = await route.POST(new NextRequest(`${ORIGIN}/api/oauth/token`, { method: 'POST', body: new URLSearchParams(form), headers: { Authorization: `Basic ${basic}` } }))
    expect(ok.status).toBe(200)
  })
})

describe('refresh tokens', () => {
  it('rotate on every use; a reused one revokes the whole connection', async () => {
    const { t, reg } = await fullFlow()
    const r1 = await token({ grant_type: 'refresh_token', refresh_token: t.body.refresh_token, client_id: reg.client_id })
    expect(r1.status).toBe(200)
    expect(r1.body.refresh_token).not.toBe(t.body.refresh_token)
    const reuse = await token({ grant_type: 'refresh_token', refresh_token: t.body.refresh_token, client_id: reg.client_id })
    expect(reuse.body.error).toBe('invalid_grant')
    expect((await token({ grant_type: 'refresh_token', refresh_token: r1.body.refresh_token, client_id: reg.client_id })).body.error).toBe('invalid_grant')
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    expect(await authenticateAgentToken(r1.body.access_token)).toBeNull()
  })

  it('a refresh after the connection was revoked on the Agent tab fails', async () => {
    const { t, reg } = await fullFlow()
    const { claimsForToken } = await import('@/lib/auth-tokens')
    const { revokeClient } = await import('@/lib/management/auth')
    await revokeClient(claimsForToken(t.body.access_token)!.clientId, 'u_alice')
    expect((await token({ grant_type: 'refresh_token', refresh_token: t.body.refresh_token, client_id: reg.client_id })).body.error).toBe('invalid_grant')
  })

  it('RFC 7009 revocation ends the connection; unknown tokens are answered 200', async () => {
    const { t, reg } = await fullFlow()
    const route = await import('@/app/api/oauth/revoke/route')
    const revoke = (tok: string) => route.POST(new NextRequest(`${ORIGIN}/api/oauth/revoke`, { method: 'POST', body: new URLSearchParams({ token: tok, client_id: reg.client_id }) }))
    expect((await revoke('rt1.nope.nope')).status).toBe(200)
    expect((await revoke(t.body.refresh_token)).status).toBe(200)
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    expect(await authenticateAgentToken(t.body.access_token)).toBeNull()
  })

  it('lifetimes are configurable, and refresh tokens can be turned off', async () => {
    process.env.OAUTH_ACCESS_TOKEN_TTL_SECONDS = '900'
    process.env.OAUTH_REFRESH_TOKENS = 'false'
    const { t, reg } = await fullFlow()
    expect(t.body.expires_in).toBe(900)
    expect(t.body.refresh_token).toBeUndefined()
    expect((await token({ grant_type: 'refresh_token', refresh_token: 'rt1.a.b', client_id: reg.client_id })).body.error).toBe('unsupported_grant_type')
    const as = await (await import('@/app/.well-known/oauth-authorization-server/route')).GET().json()
    expect(as.grant_types_supported).toEqual(['authorization_code', 'client_credentials'])
  })

  // 3.11.1 (security P1): a built-in account's grant ends when demo mode does.
  it.each([['AUTH_MODE', 'idp'], ['DEMO_MODE', 'false']])('a built-in user\'s refresh and access token are refused once %s=%s', async (k, v) => {
    const { t, reg } = await fullFlow()
    expect(t.status).toBe(200)
    process.env[k] = v
    const r = await token({ grant_type: 'refresh_token', refresh_token: t.body.refresh_token, client_id: reg.client_id })
    expect(r.body.error).toBe('invalid_grant')
    expect(r.body.access_token).toBeUndefined()
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    expect(await authenticateAgentToken(t.body.access_token)).toBeNull()
  })

  // 3.11.2 (security P2): a chain ends at its absolute age, however often it is refreshed.
  it('a chain refreshed regularly stops at OAUTH_REFRESH_CHAIN_MAX_SECONDS', async () => {
    process.env.OAUTH_REFRESH_CHAIN_MAX_SECONDS = '7200'
    const { t, reg } = await fullFlow()
    const { refresh } = await import('@/lib/oauth/grants')
    const { getOAuthClient } = await import('@/lib/oauth/clients')
    const client = await getOAuthClient(reg.client_id)
    let rt = t.body.refresh_token as string
    const start = Date.now()
    for (const minutes of [30, 60, 90, 115]) rt = (await refresh(rt, client, start + minutes * 60_000)).refresh_token!
    await expect(refresh(rt, client, start + 125 * 60_000)).rejects.toThrow(/maximum age/)
  })

  it('a refresh record from before the limit is not unlimited', async () => {
    process.env.OAUTH_REFRESH_CHAIN_MAX_SECONDS = '3600'
    const { t, reg } = await fullFlow()
    const { getRecord, putRecord } = await import('@/lib/management/records')
    const id = (t.body.refresh_token as string).split('.')[1]
    const rec = await getRecord<Record<string, unknown>>('refreshTokens', id)
    delete rec!.chainStartedAt
    await putRecord('refreshTokens', id, rec!)
    const { refresh } = await import('@/lib/oauth/grants')
    const { getOAuthClient } = await import('@/lib/oauth/clients')
    await expect(refresh(t.body.refresh_token, await getOAuthClient(reg.client_id), Date.now() + 2 * 3600_000)).rejects.toThrow(/maximum age/)
  })

  it("claims source: an SSO user's refresh needs a sign-in within IDP_CLAIMS_MAX_AGE_SECONDS", async () => {
    process.env.AUTH_MODE = 'idp'
    process.env.IDP_ROLE_MAP = JSON.stringify({ desk: 'support' })
    process.env.IDP_CLAIMS_MAX_AGE_SECONDS = '3600'
    const { upsertIdpUser } = await import('@/lib/access/idp-users')
    const rec = await upsertIdpUser({ protocol: 'oidc', issuer: 'https://idp.test', subject: 'fresh1', displayName: 'F', groups: ['desk'] })
    const { createSession, newSessionId } = await import('@/lib/auth-tokens')
    const { SESSION_COOKIE } = await import('@/lib/constants')
    jar.set(SESSION_COOKIE, createSession({ id: rec.userId, username: 'x', displayName: 'F', role: 'support' }, newSessionId()))
    const { body: reg } = await register()
    const { verifier, challenge } = pkce()
    const back = await authorizeAndConsent(authorizeUrl(reg.client_id, challenge))
    const t = await token({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: verifier, client_id: reg.client_id })
    const { refresh } = await import('@/lib/oauth/grants')
    const { getOAuthClient } = await import('@/lib/oauth/clients')
    const client = await getOAuthClient(reg.client_id)
    const next = await refresh(t.body.refresh_token, client, Date.now() + 30 * 60_000)
    await expect(refresh(next.refresh_token!, client, Date.now() + 2 * 3600_000)).rejects.toThrow(/sign in again/)
  })

  it('expire unused after OAUTH_REFRESH_TOKEN_TTL_SECONDS', async () => {
    process.env.OAUTH_REFRESH_TOKEN_TTL_SECONDS = '3600'
    const { t, reg } = await fullFlow()
    const { refresh } = await import('@/lib/oauth/grants')
    const { getOAuthClient } = await import('@/lib/oauth/clients')
    await expect(refresh(t.body.refresh_token, await getOAuthClient(reg.client_id), Date.now() + 3601_000)).rejects.toThrow(/expired/)
  })

  it('an SSO user is re-resolved on refresh: no mapped group left → invalid_grant', async () => {
    process.env.AUTH_MODE = 'idp'
    process.env.IDP_ROLE_MAP = JSON.stringify({ desk: 'support' })
    const { upsertIdpUser } = await import('@/lib/access/idp-users')
    const rec = await upsertIdpUser({ protocol: 'oidc', issuer: 'https://idp.test', subject: 'oa1', displayName: 'Oa', groups: ['desk'] })
    const { createSession, newSessionId } = await import('@/lib/auth-tokens')
    const { SESSION_COOKIE } = await import('@/lib/constants')
    const sid = newSessionId()
    jar.set(SESSION_COOKIE, createSession({ id: rec.userId, username: 'x', displayName: 'Oa', role: 'support' }, sid))
    const { body: reg } = await register()
    const { verifier, challenge } = pkce()
    const back = await authorizeAndConsent(authorizeUrl(reg.client_id, challenge))
    const t = await token({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: verifier, client_id: reg.client_id })
    expect(t.status).toBe(200)
    await upsertIdpUser({ protocol: 'oidc', issuer: 'https://idp.test', subject: 'oa1', displayName: 'Oa', groups: [] })
    expect((await token({ grant_type: 'refresh_token', refresh_token: t.body.refresh_token, client_id: reg.client_id })).body.error).toBe('invalid_grant')
  })
})
