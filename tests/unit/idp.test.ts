// @vitest-environment node
// Organisation sign-in (NavWebMcp 2.11.0): groups to roles and per-operation
// grants, the principal in execute() and discovery, re-resolution on every
// request (claims and platform sources), deprovisioning, OIDC and SAML sign-in
// end to end through the routes, agent tokens for SSO users, and the IdP
// identity in the audit trail.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'
import { customerCtx, supportCtx } from '@/tests/helpers'
import { OIDC_CLIENT, OIDC_ISSUER, SAML_IDP_CERT, SAML_IDP_ISSUER, mockOidcProvider, signedSamlResponse } from '@/tests/idp-helpers'
import type { OperationContext } from '@navwebmcp/server'
import type { Principal } from '@navwebmcp/server'

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))

const ENV_KEYS = ['AUTH_MODE', 'IDP_ISSUER', 'IDP_CLIENT_ID', 'IDP_CLIENT_SECRET', 'IDP_ROLE_MAP', 'IDP_PERMISSION_MAP',
  'IDP_PERMISSIONS_SOURCE', 'IDP_PERMISSIONS_URL', 'IDP_PERMISSIONS_CACHE_SECONDS', 'SAML_ENTRY_POINT', 'SAML_IDP_CERT',
  'SAML_IDP_ISSUER', 'APP_BASE_URL']
const saved: Record<string, string | undefined> = {}

const ROLE_MAP = { 'hotel-front-desk': 'support', 'hotel-managers': 'admin', 'hotel-guests': 'customer' }
const PERMISSION_MAP = {
  'finance-readers': { grant: ['listPayments', 'getPaymentRecord', 'notAnOperation'] },
  contractors: { deny: ['cancelReservation', 'listAllReservations', 'invoke'] },
}

beforeEach(async () => {
  jar.clear()
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  delete process.env.REDIS_URL
  process.env.AUTH_MODE = 'idp'
  process.env.IDP_ROLE_MAP = JSON.stringify(ROLE_MAP)
  process.env.IDP_PERMISSION_MAP = JSON.stringify(PERMISSION_MAP)
  process.env.APP_BASE_URL = 'http://localhost'
  await import('@/lib/operations/index')
})
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  vi.unstubAllGlobals()
})

async function exec() {
  return (await import('@navwebmcp/server')).execute
}

function principal(role: Principal['role'], extra: Partial<Principal> = {}): Principal {
  return { source: 'idp', role, idp: { protocol: 'oidc', issuer: OIDC_ISSUER, subject: 'p1', groups: [] }, ...extra }
}

type Err = { success: false; error: { code: string; message: string } }

describe('groups → role, grants and denies', () => {
  it('unknown groups give nothing; several groups give the highest role and the union of grants; deny wins', async () => {
    const { accessForGroups } = await import('@/lib/access/resolve')
    expect(accessForGroups(['nobody-knows-this'])).toBeNull()
    expect(accessForGroups(['finance-readers'])).toBeNull() // grants without a role: no access
    expect(accessForGroups(['hotel-guests', 'hotel-front-desk'])).toEqual({ role: 'support', grants: [], denies: [] })
    expect(accessForGroups(['hotel-front-desk', 'finance-readers', 'contractors'])).toEqual({
      role: 'support',
      grants: ['getPaymentRecord', 'listPayments'], // the unknown name is dropped
      denies: ['cancelReservation', 'invoke', 'listAllReservations'],
    })
  })

  it('Keycloak-style group paths match the map', async () => {
    const { normaliseGroups } = await import('@/lib/access/policy')
    expect(normaliseGroups(['/hotel-managers', '/org/contractors'])).toEqual(expect.arrayContaining(['hotel-managers', 'contractors']))
  })
})

describe('the principal in execute() and discovery', () => {
  it('a grant adds an operation beyond the role; a deny takes one away', async () => {
    const execute = await exec()
    const ctx: OperationContext = { ...supportCtx, userId: 'idp_x', principal: principal('support', { grants: ['listPayments'], denies: ['listAllReservations'] }) }
    expect((await execute('listPayments', { date: '2026-12-01' }, ctx)).success).toBe(true)
    expect((await execute('getDailyRevenueSummary', { date: '2026-12-01' }, ctx) as Err).error.code).toBe('FORBIDDEN')
    const denied = await execute('listAllReservations', {}, ctx) as Err
    expect(denied.error).toMatchObject({ code: 'FORBIDDEN', message: expect.stringMatching(/access policy/) })
    // The always-on tools can't be denied.
    const noInvokeDeny = { ...ctx, principal: principal('support', { denies: ['invoke'] }) }
    expect((await execute('invoke', { name: 'getContext', args: {} }, noInvokeDeny)).success).toBe(true)
    // invoke can't reach a denied operation either.
    expect(JSON.stringify(await execute('invoke', { name: 'listAllReservations', args: {} }, ctx))).toContain('access policy')
  })

  it('two support users with different grants see different tools and capabilityHash', async () => {
    const execute = await exec()
    const plain = await execute('getCapabilities', {}, { ...supportCtx, principal: principal('support') }) as { data: { capabilityHash: string; tools: { name: string }[] } }
    const reader = await execute('getCapabilities', {}, { ...supportCtx, principal: principal('support', { grants: ['listPayments'] }) }) as typeof plain
    expect(reader.data.capabilityHash).not.toBe(plain.data.capabilityHash)
    expect(reader.data.tools.map((t) => t.name)).toContain('listPayments')
    expect(plain.data.tools.map((t) => t.name)).not.toContain('listPayments')
    const d = await execute('describe_tool', { name: 'listAllReservations' }, { ...supportCtx, principal: principal('support', { denies: ['listAllReservations'] }) }) as { data: { error?: string } }
    expect(d.data.error).toBe('FORBIDDEN')
  })

  it('a token scope still narrows a principal with grants (scope ∩ permissions)', async () => {
    const execute = await exec()
    const ctx: OperationContext = { ...supportCtx, principal: principal('support', { grants: ['listPayments'] }), scope: { modules: ['reservation'] } }
    expect(((await execute('listPayments', {}, ctx)) as Err).error.code).toBe('FORBIDDEN')
  })

  it('getContext reports the IdP sign-in and the access in force', async () => {
    const execute = await exec()
    const p = principal('support', { grants: ['listPayments'], idp: { protocol: 'saml', issuer: SAML_IDP_ISSUER, subject: 'nina', email: 'nina@hotel.test', groups: ['hotel-front-desk', 'finance-readers'] } })
    const r = await execute('getContext', {}, { ...supportCtx, userId: 'idp_nina', principal: p }) as { data: Record<string, unknown> }
    expect(r.data.signIn).toEqual({ mode: 'idp', protocol: 'saml', issuer: SAML_IDP_ISSUER, groups: ['hotel-front-desk', 'finance-readers'], grants: ['listPayments'] })
    expect(r.data.user).toEqual({ id: 'idp_nina', displayName: 'nina@hotel.test' })
    // A built-in user's context is unchanged.
    expect((await execute('getContext', {}, customerCtx) as { data: Record<string, unknown> }).data.signIn).toBeUndefined()
  })
})

async function signedInRecord(groups: string[], subject = `p_${crypto.randomUUID().slice(0, 8)}`) {
  const { upsertIdpUser } = await import('@/lib/access/idp-users')
  return upsertIdpUser({ protocol: 'oidc', issuer: OIDC_ISSUER, subject, email: `${subject}@hotel.test`, displayName: subject, groups })
}

describe('re-resolved on every request', () => {
  it('claims source: the groups from the last sign-in decide; a person with no mapped group is refused', async () => {
    const { resolveUser } = await import('@/lib/access/resolve')
    const rec = await signedInRecord(['hotel-front-desk'])
    const stand = { id: rec.userId, username: rec.userId, displayName: 'x', role: 'admin' as const }
    const r = await resolveUser(stand)
    expect(r).toMatchObject({ ok: true, user: { role: 'support', principal: { source: 'idp', idp: { subject: rec.subject } } } })
    await signedInRecord(['marketing'], rec.subject) // signs in again, now without a mapped group
    expect(await resolveUser(stand)).toMatchObject({ ok: false, reason: 'NO_ACCESS' })
    // 3.11.1: built-in users are refused in idp mode (they were passed through).
    const alice = (await import('@/lib/auth')).getUserById('u_alice')!
    expect(await resolveUser(alice)).toMatchObject({ ok: false, reason: 'NO_ACCESS' })
  })

  it('platform source: cached, a removed permission applies after the cache, down → UNAVAILABLE, never wider', async () => {
    process.env.IDP_PERMISSIONS_SOURCE = 'platform'
    process.env.IDP_PERMISSIONS_URL = 'https://perms.test/v1/access'
    process.env.IDP_PERMISSIONS_CACHE_SECONDS = '60'
    const { resolveUser } = await import('@/lib/access/resolve')
    const rec = await signedInRecord(['hotel-managers']) // the token's groups don't matter here
    let answer: unknown = { active: true, groups: ['hotel-front-desk', 'finance-readers'] }
    let status = 200
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(answer), { status }))
    vi.stubGlobal('fetch', fetchMock)
    const stand = { id: rec.userId, username: rec.userId, displayName: 'x', role: 'customer' as const }

    expect(await resolveUser(stand)).toMatchObject({ ok: true, user: { role: 'support', principal: { grants: ['getPaymentRecord', 'listPayments'] } } })
    answer = { active: true, role: 'support', grants: [], denies: ['listAllReservations'] }
    expect(await resolveUser(stand)).toMatchObject({ ok: true, user: { principal: { grants: ['getPaymentRecord', 'listPayments'] } } }) // cached
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const { forgetPlatformAnswer } = await import('@/lib/access/platform')
    forgetPlatformAnswer(rec.userId) // the cache time passes
    const fresh = await resolveUser(stand)
    expect(fresh).toMatchObject({ ok: true, user: { role: 'support', principal: { denies: ['listAllReservations'] } } })
    expect((fresh as { user: { principal: Principal } }).user.principal.grants).toBeUndefined()

    forgetPlatformAnswer(rec.userId)
    status = 503
    expect(await resolveUser(stand)).toMatchObject({ ok: false, reason: 'UNAVAILABLE' })
    fetchMock.mockImplementationOnce(async () => { throw new Error('ECONNREFUSED') })
    expect(await resolveUser(stand)).toMatchObject({ ok: false, reason: 'UNAVAILABLE' })
  })

  it('platform says inactive: every session and agent client of the person is revoked', async () => {
    process.env.IDP_PERMISSIONS_SOURCE = 'platform'
    process.env.IDP_PERMISSIONS_URL = 'https://perms.test/v1/access'
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })))
    const rec = await signedInRecord(['hotel-front-desk'])
    const { recordClient, recordSession, getEnd } = await import('@/lib/management/sessions')
    await recordSession({ sid: 's_dep', userId: rec.userId, role: 'support', startedAt: new Date().toISOString() })
    await recordClient({ clientId: 'c_dep', userId: rec.userId, role: 'support', kind: 'connected', createdAt: new Date().toISOString() })
    const { resolveUser } = await import('@/lib/access/resolve')
    expect(await resolveUser({ id: rec.userId, username: 'x', displayName: 'x', role: 'support' })).toMatchObject({ ok: false, reason: 'DEPROVISIONED' })
    expect((await getEnd('s_dep'))?.reason).toBe('revoked')
    expect((await getEnd('c_dep'))?.reason).toBe('revoked')
  })
})

describe('agent tokens for SSO users carry identity, not permissions', () => {
  it('the token is resolved again per request: removing a group takes effect without a new token', async () => {
    const { issueToken } = await import('@/lib/auth-tokens')
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    const rec = await signedInRecord(['hotel-managers'])
    const token = issueToken({ id: rec.userId, username: rec.userId, displayName: 'x', role: 'admin' }, { clientId: 'c_sso' })
    expect((await authenticateAgentToken(token))?.user).toMatchObject({ role: 'admin', principal: { source: 'idp' } })
    await signedInRecord(['hotel-front-desk'], rec.subject)
    expect((await authenticateAgentToken(token))?.user.role).toBe('support')
    await signedInRecord([], rec.subject)
    expect(await authenticateAgentToken(token)).toBeNull()
  })

  it('an unreachable platform marks the token unavailable instead of guessing', async () => {
    process.env.IDP_PERMISSIONS_SOURCE = 'platform'
    process.env.IDP_PERMISSIONS_URL = 'https://perms.test/v1/access'
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })))
    const { issueToken } = await import('@/lib/auth-tokens')
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    const rec = await signedInRecord(['hotel-front-desk'])
    const claims = await authenticateAgentToken(issueToken({ id: rec.userId, username: 'x', displayName: 'x', role: 'support' }, { clientId: 'c_un' }))
    expect(claims?.unavailable).toMatch(/unavailable/)
  })
})

describe('OIDC sign-in through the routes', () => {
  async function setupOidc() {
    process.env.IDP_ISSUER = OIDC_ISSUER
    process.env.IDP_CLIENT_ID = OIDC_CLIENT
    process.env.IDP_CLIENT_SECRET = 'secret'
    const idp = await mockOidcProvider()
    globalThis.__oidcFetch = idp.fetch as never
    return idp
  }

  it('start → IdP → callback signs the person in with the role their groups give', async () => {
    const idp = await setupOidc()
    const start = await import('@/app/api/auth/oidc/start/route')
    const callback = await import('@/app/api/auth/oidc/callback/route')
    const res = await start.GET(new NextRequest('http://localhost/api/auth/oidc/start?returnTo=/%23agent'))
    expect(res.status).toBe(302)
    const auth = new URL(res.headers.get('location')!)
    expect(auth.origin + auth.pathname).toBe(`${OIDC_ISSUER}/auth`)
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256')
    expect(jar.has('nwm_oidc')).toBe(true)

    const q = idp.authorize(auth.href, { sub: 'oidc-nina', email: 'nina@hotel.test', name: 'Nina', groups: ['/hotel-front-desk', 'finance-readers'] })
    const back = await callback.GET(new NextRequest(`http://localhost/api/auth/oidc/callback?${q}`))
    expect(back.status).toBe(303)
    expect(back.headers.get('location')).toBe('http://localhost/#agent')
    expect(jar.has('nwm_oidc')).toBe(false)

    const me = await (await import('@/app/api/me/route')).GET(new Request('http://localhost/api/me'))
    const body = await me.json()
    expect(body.user).toMatchObject({ displayName: 'Nina', role: 'support', signIn: 'idp' })
    expect(body.user.id).toMatch(/^idp_/)
  })

  it('a wrong state, a missing cookie or nobody-groups never sign anyone in', async () => {
    const idp = await setupOidc()
    const start = await import('@/app/api/auth/oidc/start/route')
    const callback = await import('@/app/api/auth/oidc/callback/route')
    const res = await start.GET(new NextRequest('http://localhost/api/auth/oidc/start'))
    const q = idp.authorize(res.headers.get('location')!, { sub: 'x', groups: ['hotel-front-desk'] })
    q.set('state', 'forged')
    const bad = await callback.GET(new NextRequest(`http://localhost/api/auth/oidc/callback?${q}`))
    expect(bad.headers.get('location')).toMatch(/error=sso_invalid/)

    const noCookie = await callback.GET(new NextRequest(`http://localhost/api/auth/oidc/callback?code=x&state=y`))
    expect(noCookie.headers.get('location')).toMatch(/error=sso_expired/)

    const res2 = await start.GET(new NextRequest('http://localhost/api/auth/oidc/start'))
    const q2 = idp.authorize(res2.headers.get('location')!, { sub: 'stranger', groups: ['marketing'] })
    const none = await callback.GET(new NextRequest(`http://localhost/api/auth/oidc/callback?${q2}`))
    expect(none.headers.get('location')).toMatch(/error=no_access/)
    const { SESSION_COOKIE } = await import('@/lib/constants')
    expect(jar.has(SESSION_COOKIE)).toBe(false)
  })

  it('password sign-in and the role switcher are off in idp mode', async () => {
    const login = await import('@/app/api/login/route')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await login.POST(new NextRequest('http://localhost/api/login', { headers: { 'Content-Type': 'application/json' }, method: 'POST', body: JSON.stringify({ username: 'bob', password: 'password' }) }) as any)
    expect(r.status).toBe(403)
    const sw = await import('@/app/api/switch-role/route')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((await sw.POST(new NextRequest('http://localhost/api/switch-role', { headers: { 'Content-Type': 'application/json' }, method: 'POST', body: '{"role":"admin"}' }) as any)).status).toBe(403)
  })
})

describe('SAML sign-in through the routes', () => {
  function setupSaml() {
    process.env.SAML_ENTRY_POINT = 'https://saml.idp.test/sso'
    process.env.SAML_IDP_CERT = SAML_IDP_CERT
    process.env.SAML_IDP_ISSUER = SAML_IDP_ISSUER
  }
  const SP = 'http://localhost/api/auth/saml/metadata'
  const ACS = 'http://localhost/api/auth/saml/acs'

  async function relayState() {
    const start = await import('@/app/api/auth/saml/start/route')
    const res = await start.GET(new NextRequest('http://localhost/api/auth/saml/start'))
    expect(res.status).toBe(302)
    const loc = new URL(res.headers.get('location')!)
    expect(loc.origin + loc.pathname).toBe('https://saml.idp.test/sso')
    expect(loc.searchParams.has('SAMLRequest')).toBe(true)
    return loc.searchParams.get('RelayState')!
  }
  async function post(samlResponse: string, relay: string) {
    const acs = await import('@/app/api/auth/saml/acs/route')
    const form = new URLSearchParams({ SAMLResponse: samlResponse, RelayState: relay })
    return acs.POST(new NextRequest(ACS, { method: 'POST', body: form, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }))
  }

  it('a signed assertion signs the person in; the same assertion again is refused', async () => {
    setupSaml()
    const relay = await relayState()
    const response = signedSamlResponse({ audience: SP, acs: ACS, nameId: 'saml-omar', email: 'omar@hotel.test', groups: ['hotel-managers', 'contractors'] })
    const ok = await post(response, relay)
    expect(ok.status).toBe(303)
    expect(ok.headers.get('location')).toBe('http://localhost/')
    const me = await (await (await import('@/app/api/me/route')).GET(new Request('http://localhost/api/me'))).json()
    expect(me.user).toMatchObject({ role: 'admin', signIn: 'idp', username: 'omar@hotel.test' })

    // 3.11.2: a fresh sign-in in the same browser can't replay it either.
    jar.clear()
    const replay = await post(response, await relayState())
    expect(replay.headers.get('location')).toMatch(/error=sso_invalid/)
  })

  it('an assertion signed by another key, or without our RelayState, is refused', async () => {
    setupSaml()
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
    const forged = signedSamlResponse({ audience: SP, acs: ACS, nameId: 'mallory', groups: ['hotel-managers'], key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() })
    expect((await post(forged, await relayState())).headers.get('location')).toMatch(/error=sso_invalid/)
    const genuine = signedSamlResponse({ audience: SP, acs: ACS, nameId: 'carl', groups: ['hotel-front-desk'] })
    await relayState()
    expect((await post(genuine, 'not-ours')).headers.get('location')).toMatch(/error=sso_expired/)
    const wrongAudience = signedSamlResponse({ audience: 'https://other.app/sp', acs: ACS, nameId: 'carl', groups: ['hotel-front-desk'] })
    expect((await post(wrongAudience, await relayState())).headers.get('location')).toMatch(/error=sso_invalid/)
  })

  it('reads every group when the IdP sends one <Attribute> per group (Keycloak)', async () => {
    setupSaml()
    const relay = await relayState()
    const r = signedSamlResponse({ audience: SP, acs: ACS, nameId: 'saml-split', groups: ['contractors', 'hotel-front-desk'], splitGroups: true })
    expect((await post(r, relay)).status).toBe(303)
    const me = await (await (await import('@/app/api/me/route')).GET(new Request('http://localhost/api/me'))).json()
    expect(me.user.role).toBe('support')
  })

  it('serves SP metadata with the ACS URL', async () => {
    setupSaml()
    const res = await (await import('@/app/api/auth/saml/metadata/route')).GET(new NextRequest(SP))
    const xml = await res.text()
    expect(xml).toContain(`entityID="${SP}"`)
    expect(xml).toContain(ACS)
  })
})

describe('audit', () => {
  it('records the IdP issuer, subject, groups and grants on every call', async () => {
    const { auditOperation, queryAudit } = await import('@/lib/audit')
    ;(await import('@navwebmcp/server')).installAuditRecorder(auditOperation)
    const { humanActor } = await import('@/lib/audit')
    const p = principal('support', { grants: ['listPayments'], idp: { protocol: 'oidc', issuer: OIDC_ISSUER, subject: 'aud-1', groups: ['hotel-front-desk', 'finance-readers'] } })
    const user = { id: 'idp_aud1', role: 'support' as const, principal: p }
    const execute = await exec()
    await execute('listPayments', { date: '2026-12-01' }, { userId: user.id, role: 'support', token: '', principal: p, actor: humanActor(user, 's_aud') })
    const [ev] = (await queryAudit({ action: 'listPayments' })).events
    expect(ev.actor.idp).toEqual({ protocol: 'oidc', issuer: OIDC_ISSUER, subject: 'aud-1', groups: ['hotel-front-desk', 'finance-readers'], grants: ['listPayments'] })
  })
})

describe('over MCP (SDK, in-memory transport)', () => {
  it('tools/list follows the principal: a granted operation is listed, a denied one is not', async () => {
    const { McpServer, InMemoryTransport } = await import('@modelcontextprotocol/server')
    const { Client } = await import('@modelcontextprotocol/client')
    const { registerMcpTools, withMcpAuthRole } = await import('@/lib/adapters/mcp')
    const { addLoaded } = await import('@navwebmcp/server')
    const TOKEN = 'tok_idp_mcp'
    const p = principal('support', { grants: ['listPayments'], denies: ['listAllReservations'] })
    addLoaded(TOKEN, ['listPayments', 'listAllReservations', 'searchAvailability'])
    const server = new McpServer({ name: 'test', version: '0.0.0' })
    await withMcpAuthRole(async () => { registerMcpTools(server); return new Response() },
      () => 'support', () => TOKEN, () => undefined, () => p)(new Request('http://localhost/api/mcp'))
    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    const send = clientT.send.bind(clientT)
    clientT.send = (msg, o) => send(msg, { ...o, authInfo: { token: TOKEN, clientId: 'c_idp', scopes: [], extra: { userId: 'idp_x', role: 'support', principal: p } } })
    await server.connect(serverT)
    const client = new Client({ name: 'test-client', version: '0.0.0' })
    await client.connect(clientT)
    try {
      const names = (await client.listTools()).tools.map((t) => t.name)
      expect(names).toEqual(expect.arrayContaining(['listPayments', 'searchAvailability']))
      expect(names).not.toContain('listAllReservations')
      const r = await client.callTool({ name: 'listPayments', arguments: { date: '2026-12-01' } })
      expect(r.isError).toBeFalsy()
    } finally {
      await client.close()
    }
  })
})
