// @vitest-environment node
// Security phase P2 (NavWebMcp 3.11.2): sign-in and cross-site requests. One
// case per finding of the 2026-12-24 scan this phase closes (the ID-JAG and
// OAuth ones are in tests/unit/ema.test.ts and tests/unit/oauth.test.ts):
//   - the SAML one-use record expires before the assertion (Critical)
//   - SAML sign-in isn't bound to the browser that started it (login CSRF)
//   - a forged same-site POST to the admin routes
//   - /api/call accepts same-site cross-origin requests as a person's action
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { SAML_IDP_CERT, SAML_IDP_ISSUER, signedSamlResponse } from '@/tests/idp-helpers'

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))

const ENV = ['AUTH_MODE', 'IDP_ROLE_MAP', 'SAML_ENTRY_POINT', 'SAML_IDP_CERT', 'SAML_IDP_ISSUER', 'APP_BASE_URL']
const saved: Record<string, string | undefined> = {}
const APP = 'http://localhost'
const SP = `${APP}/api/auth/saml/metadata`
const ACS = `${APP}/api/auth/saml/acs`

beforeEach(async () => {
  jar.clear()
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.REDIS_URL
  process.env.APP_BASE_URL = APP
  await import('@/lib/operations/index')
})
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  vi.useRealTimers()
})

function setupSaml() {
  process.env.AUTH_MODE = 'idp'
  process.env.IDP_ROLE_MAP = JSON.stringify({ 'hotel-managers': 'admin', 'hotel-guests': 'customer' })
  process.env.SAML_ENTRY_POINT = 'https://saml.idp.test/sso'
  process.env.SAML_IDP_CERT = SAML_IDP_CERT
  process.env.SAML_IDP_ISSUER = SAML_IDP_ISSUER
}

describe('SAML: an assertion is remembered as long as it could be accepted', () => {
  it('a 60-minute assertion is refused the second time at 11 and at 59 minutes', async () => {
    setupSaml()
    vi.useFakeTimers({ toFake: ['Date'] })
    const t0 = Date.now()
    const response = signedSamlResponse({ audience: SP, acs: ACS, nameId: 'long-lived', groups: ['hotel-managers'], notOnOrAfter: new Date(t0 + 60 * 60_000) })
    const { finishSaml } = await import('@/lib/access/saml')
    await expect(finishSaml(APP, response)).resolves.toMatchObject({ subject: 'long-lived' })
    vi.setSystemTime(t0 + 11 * 60_000)
    await expect(finishSaml(APP, response)).rejects.toThrow(/already used/)
    vi.setSystemTime(t0 + 59 * 60_000)
    await expect(finishSaml(APP, response)).rejects.toThrow(/already used/)
  })

  it('the record lives until the later NotOnOrAfter plus the skew, at least 10 minutes', async () => {
    setupSaml()
    const { finishSaml } = await import('@/lib/access/saml')
    const spy = vi.spyOn(await import('@/lib/one-use'), 'markOnce')
    const now = Date.now()
    await finishSaml(APP, signedSamlResponse({ audience: SP, acs: ACS, nameId: 'ttl', groups: ['hotel-guests'], notOnOrAfter: new Date(now + 3 * 60 * 60_000) }))
    const ttl = spy.mock.calls.find((c) => c[0] === 'saml')![2]
    expect(ttl).toBeGreaterThan(3 * 60 * 60_000 - 5_000)
    expect(ttl).toBeLessThanOrEqual(3 * 60 * 60_000 + 6_000)
    spy.mockRestore()
  })

  it('an assertion valid for more than 24 hours is refused outright', async () => {
    setupSaml()
    const { finishSaml } = await import('@/lib/access/saml')
    const response = signedSamlResponse({ audience: SP, acs: ACS, nameId: 'forever', groups: ['hotel-guests'], notOnOrAfter: new Date(Date.now() + 48 * 60 * 60_000) })
    await expect(finishSaml(APP, response)).rejects.toThrow(/longer than 24 hours/)
  })
})

describe('SAML: bound to the browser that started it (login CSRF)', () => {
  /** /start in the browser whose cookies `jar` is; returns its RelayState. */
  async function start() {
    const route = await import('@/app/api/auth/saml/start/route')
    const res = await route.GET(new NextRequest(`${APP}/api/auth/saml/start`))
    return new URL(res.headers.get('location')!).searchParams.get('RelayState')!
  }
  async function post(samlResponse: string, relay: string) {
    const acs = await import('@/app/api/auth/saml/acs/route')
    return acs.POST(new NextRequest(ACS, { method: 'POST', body: new URLSearchParams({ SAMLResponse: samlResponse, RelayState: relay }), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }))
  }

  it('the start sets a SameSite=None nonce cookie, and its browser finishes the sign-in', async () => {
    setupSaml()
    const relay = await start()
    const { SAML_BROWSER_COOKIE } = await import('@/lib/access/saml')
    expect(jar.has(SAML_BROWSER_COOKIE)).toBe(true)
    const res = await post(signedSamlResponse({ audience: SP, acs: ACS, nameId: 'own-browser', groups: ['hotel-guests'] }), relay)
    expect(res.headers.get('location')).toBe(`${APP}/`)
    const { SESSION_COOKIE } = await import('@/lib/constants')
    expect(jar.has(SESSION_COOKIE)).toBe(true)
  })

  it("another browser's response and RelayState create no session and keep the victim's own", async () => {
    setupSaml()
    // The attacker starts a sign-in in their own browser and gets a response for their account...
    const attackerRelay = await start()
    const attackerResponse = signedSamlResponse({ audience: SP, acs: ACS, nameId: 'attacker', groups: ['hotel-guests'] })
    // ...and the victim's browser (its own session, no nonce for this flow) is made to post them.
    jar.clear()
    const { SESSION_COOKIE } = await import('@/lib/constants')
    jar.set(SESSION_COOKIE, 'victims-own-session')
    const res = await post(attackerResponse, attackerRelay)
    expect(res.headers.get('location')).toMatch(/error=sso_expired/)
    expect(jar.get(SESSION_COOKIE)).toBe('victims-own-session')
  })

  it('a browser that started a different sign-in is refused too, and a RelayState finishes once', async () => {
    setupSaml()
    const first = await start()
    await start() // the browser started again: its cookie is now the second flow's
    const res = await post(signedSamlResponse({ audience: SP, acs: ACS, nameId: 'mixed', groups: ['hotel-guests'] }), first)
    expect(res.headers.get('location')).toMatch(/error=sso_expired/)
  })
})

async function signIn(userId: string) {
  const { createSession, newSessionId } = await import('@/lib/auth-tokens')
  const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
  jar.set(SESSION_COOKIE, createSession(getUserById(userId)!, newSessionId()))
}

describe('admin routes refuse forged same-site requests', () => {
  const SIBLING = 'http://evil.localhost'
  const routes = [
    { name: 'service-clients', path: '@/app/api/admin/service-clients/route', body: { id: 'forged', operations: ['getStoreStats'], owner: 'u_bob' } },
    { name: 'service-tokens', path: '@/app/api/admin/service-tokens/route', body: { id: 'forged', operations: ['getStoreStats'] } },
    { name: 'credits', path: '@/app/api/admin/credits/route', body: { kind: 'client', id: 'c_x', frozen: true } },
  ] as const

  async function send(path: string, name: string, body: unknown, headers: Record<string, string>) {
    const route = (await import(/* @vite-ignore */ path)) as { POST: (r: Request) => Promise<Response> }
    return route.POST(new Request(`${APP}/api/admin/${name}`, { method: 'POST', body: JSON.stringify(body), headers }))
  }

  it.each(routes)('$name: a sibling Origin, or none, gets 403 and writes nothing; text/plain gets 415', async ({ name, path, body }) => {
    await signIn('u_bob')
    const { listRecords } = await import('@/lib/management/records')
    const before = JSON.stringify([await listRecords('oauthClients'), await listRecords('serviceWebhooks')])
    expect((await send(path, name, body, { 'Content-Type': 'application/json', Origin: SIBLING })).status).toBe(403)
    expect((await send(path, name, body, { 'Content-Type': 'application/json' })).status).toBe(403)
    expect((await send(path, name, body, { 'Content-Type': 'text/plain', Origin: APP })).status).toBe(415)
    expect(JSON.stringify([await listRecords('oauthClients'), await listRecords('serviceWebhooks')])).toBe(before)
  })

  it('the same request from the app itself works, and the refusals are audited', async () => {
    await signIn('u_bob')
    const ok = await send('@/app/api/admin/service-tokens/route', 'service-tokens', { id: 'real', operations: ['getStoreStats'] }, { 'Content-Type': 'application/json', Origin: APP })
    expect(ok.status).toBe(200)
    await send('@/app/api/admin/service-tokens/route', 'service-tokens', { id: 'real', operations: ['getStoreStats'] }, { 'Content-Type': 'application/json', Origin: SIBLING })
    const { queryAudit } = await import('@/lib/audit')
    const { events } = await queryAudit({ action: 'admin.service_token_issued' })
    expect(events.some((e) => e.outcome === 'denied' && e.errorCode === 'CROSS_ORIGIN')).toBe(true)
  })

  it('a GET from the app (no Origin) still works', async () => {
    await signIn('u_bob')
    const route = await import('@/app/api/admin/credits/route')
    expect((await route.GET(new NextRequest(`${APP}/api/admin/credits`))).status).toBe(200)
  })
})

describe('/api/call: only the site, and only its own UI is a person', () => {
  async function call(params: Record<string, unknown>, headers: Record<string, string>) {
    const { POST } = await import('@/app/api/call/route')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await POST(new Request(`${APP}/api/call`, { method: 'POST', body: JSON.stringify({ name: 'issueRefund', params }), headers }) as any)
    return { status: res.status, body: await res.json() }
  }
  const refund = { paymentId: 'pay_001', amount: 1, reason: 'CSRF probe', confirm: true }

  it('a sibling Origin gets 403 and runs nothing', async () => {
    await signIn('u_bob')
    const r = await call(refund, { 'Content-Type': 'application/json', 'x-navwebmcp-channel': 'ui', Origin: 'http://evil.localhost' })
    expect(r.status).toBe(403)
    const { financeAdjustments } = await import('@/lib/seed')
    expect([...financeAdjustments().values()].some((a) => a.reason === 'CSRF probe')).toBe(false)
  })

  it('no channel header, or an unknown one, is refused; a simple text/plain body is refused', async () => {
    await signIn('u_bob')
    expect((await call(refund, { 'Content-Type': 'application/json' })).status).toBe(400)
    expect((await call(refund, { 'Content-Type': 'application/json', 'x-navwebmcp-channel': 'human' })).status).toBe(400)
    expect((await call(refund, { 'Content-Type': 'text/plain', 'x-navwebmcp-channel': 'ui' })).status).toBe(415)
    const { financeAdjustments } = await import('@/lib/seed')
    expect([...financeAdjustments().values()].some((a) => a.reason === 'CSRF probe')).toBe(false)
  })

  it("the site's own UI, from its own origin, still works", async () => {
    await signIn('u_alice')
    const { POST } = await import('@/app/api/call/route')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await POST(new Request(`${APP}/api/call`, { method: 'POST', body: JSON.stringify({ name: 'getWaitTime', params: {} }), headers: { 'Content-Type': 'application/json', 'x-navwebmcp-channel': 'ui', Origin: APP } }) as any)
    expect(res.status).toBe(200)
  })
})

describe('the other cookie routes', () => {
  it('agent-clients, switch-role and logout refuse a sibling Origin', async () => {
    await signIn('u_alice')
    const headers = { 'Content-Type': 'application/json', Origin: 'http://evil.localhost' }
    const agents = await import('@/app/api/agent-clients/route')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((await agents.POST(new Request(`${APP}/api/agent-clients`, { method: 'POST', body: JSON.stringify({ label: 'x' }), headers }) as any)).status).toBe(403)
    const sw = await import('@/app/api/switch-role/route')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((await sw.POST(new Request(`${APP}/api/switch-role`, { method: 'POST', body: '{"role":"admin"}', headers }) as any)).status).toBe(403)
    const out = await import('@/app/api/logout/route')
    expect((await out.POST(new Request(`${APP}/api/logout`, { method: 'POST', headers: { Origin: 'http://evil.localhost' } }))).status).toBe(403)
    const { SESSION_COOKIE } = await import('@/lib/constants')
    expect(jar.has(SESSION_COOKIE)).toBe(true)
  })

  it("the tab-closing beacon (text/plain, the app's own Origin) still reaches /api/ui/snapshot", async () => {
    await signIn('u_alice')
    const snap = await import('@/app/api/ui/snapshot/route')
    const res = await snap.POST(new Request(`${APP}/api/ui/snapshot`, { method: 'POST', body: JSON.stringify({ tabId: 'tab_1', closed: true }), headers: { 'Content-Type': 'text/plain;charset=UTF-8', Origin: APP } }))
    expect(res.status).toBe(200)
    const evil = await snap.POST(new Request(`${APP}/api/ui/snapshot`, { method: 'POST', body: JSON.stringify({ tabId: 'tab_1', closed: true }), headers: { 'Content-Type': 'text/plain;charset=UTF-8', Origin: 'http://evil.localhost' } }))
    expect(evil.status).toBe(403)
  })
})
