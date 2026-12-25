// @vitest-environment node
// Deployment posture (NavWebMcp 3.11.1, security phase P1): demo mode is
// opt-in, and in production nothing is signed with a key from this repository.
// One case per finding of the 2026-12-24 scan this phase closes:
//   - session and token signing falls back to a published secret (Critical)
//   - the seeded admin signs in with DEMO_MODE=false (Critical)
//   - built-in accounts keep refreshing after switching to SSO (High)
//   - unauthenticated bench reset with AUTH_MODE=idp (High)
//   - the simulated gateway settles real bills (Medium)
//   (AgentBridge's auto-approve default: tests/unit/agentbridge.test.ts)
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'
import type { OperationContext } from '@navwebmcp/server'

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))

const ENV = ['AUTH_MODE', 'DEMO_MODE', 'AUTH_SECRET', 'AUDIT_HMAC_KEY', 'CONFIRMATION_SECRET', 'EVENTS_WEBHOOK_KEY',
  'STRIPE_SECRET_KEY', 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'PAYMENTS_GATEWAY', 'APP_BASE_URL']
const saved: Record<string, string | undefined> = {}

beforeEach(async () => {
  jar.clear()
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k] }
  delete process.env.REDIS_URL
  await import('@/lib/operations/index')
})
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  vi.unstubAllEnvs()
})

/** The keys that were in this repository before 3.11.1, as an attacker reads them. */
const LITERAL = {
  auth: 'agentbridge-demo-insecure-default-do-not-reuse',
  confirmation: 'agentbridge-demo-insecure-confirmation-key',
  webhook: 'agentbridge-demo-insecure-webhook-key',
  audit: 'agentbridge-demo-insecure-audit-key',
}

/** Sign a payload the way lib/auth-tokens.ts does, with a key of the attacker's choosing. */
function forge(domain: string, payload: string, key = LITERAL.auth): string {
  const sig = crypto.createHmac('sha256', key).update(domain + payload).digest('base64url')
  return `${Buffer.from(payload, 'utf8').toString('base64url')}.${sig}`
}

const production = () => vi.stubEnv('NODE_ENV', 'production')

describe('no key from the repository in production', () => {
  it('a session, agent token, OAuth code and sign-in state signed with the literal are refused', async () => {
    production()
    process.env.DEMO_MODE = 'on' // even with demo mode chosen
    const { sessionForCookie, claimsForToken, verifyTransient } = await import('@/lib/auth-tokens')
    const { AGENT_TOKEN_PREFIX } = await import('@/lib/constants')
    const exp = Date.now() + 3600_000
    expect(sessionForCookie(forge('s:', `u_bob.admin.${exp}.s_forged`))).toBeNull()
    const djb2 = (s: string) => { let h = 5381; for (let i = 0; i < s.length; i++) { h = ((h << 5) + h) ^ s.charCodeAt(i); h >>>= 0 } return h.toString(16).padStart(8, '0') }
    const { MCP_RESOURCE } = await import('@/lib/auth-tokens')
    expect(claimsForToken(`${AGENT_TOKEN_PREFIX}.${forge('t:', `u_bob.admin.${exp}.${djb2(MCP_RESOURCE)}.c_x.`)}`)).toBeNull()
    expect(verifyTransient('code', forge('k:', JSON.stringify({ i: 'u_bob', o: 'admin', e: exp })))).toBeNull()
    expect(verifyTransient('saml', forge('r:', JSON.stringify({ r: '/', e: exp })))).toBeNull()
  })

  it('nothing is issued: signing throws MissingSecretError; sign-in answers 503', async () => {
    production()
    process.env.DEMO_MODE = 'on'
    const { createSession, issueToken, signTransient, signingEnabled, serviceTokensEnabled } = await import('@/lib/auth-tokens')
    const { getUserById } = await import('@/lib/auth')
    const { MissingSecretError } = await import('@/lib/secrets')
    const bob = getUserById('u_bob')!
    expect(signingEnabled()).toBe(false)
    expect(serviceTokensEnabled()).toBe(false)
    expect(() => createSession(bob)).toThrow(MissingSecretError)
    expect(() => issueToken(bob)).toThrow(MissingSecretError)
    expect(() => signTransient('oidc', {})).toThrow(MissingSecretError)
    const login = await import('@/app/api/login/route')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await login.POST(new NextRequest('http://localhost/api/login', { headers: { 'Content-Type': 'application/json' }, method: 'POST', body: JSON.stringify({ username: 'bob', password: 'password' }) }) as any)
    expect(r.status).toBe(503)
    expect(jar.size).toBe(0)
  })

  it('an empty AUTH_SECRET counts as missing', async () => {
    production()
    process.env.AUTH_SECRET = ''
    const { signingEnabled } = await import('@/lib/auth-tokens')
    expect(signingEnabled()).toBe(false)
  })

  it('with AUTH_SECRET set, production signs and verifies across "instances"; the literal still fails', async () => {
    production()
    process.env.DEMO_MODE = 'on'
    process.env.AUTH_SECRET = 'a-real-secret-from-the-operator'
    const { createSession, sessionForCookie } = await import('@/lib/auth-tokens')
    const { getUserById } = await import('@/lib/auth')
    const cookie = createSession(getUserById('u_bob')!, 's_real')
    expect(sessionForCookie(cookie)?.user.id).toBe('u_bob')
    expect(sessionForCookie(forge('s:', `u_bob.admin.${Date.now() + 3600_000}.s_forged`))).toBeNull()
  })

  it('outside production the built-in development key still works (dev and tests)', async () => {
    const { createSession, sessionForCookie } = await import('@/lib/auth-tokens')
    const { getUserById } = await import('@/lib/auth')
    expect(sessionForCookie(createSession(getUserById('u_alice')!, 's_dev'))?.user.id).toBe('u_alice')
  })

  it('confirmation tokens, sealed webhook secrets and the audit chain use no repository key', async () => {
    production()
    const { serverConfirmationPort } = await import('@/lib/confirmation')
    await expect(serverConfirmationPort.sign('payload')).rejects.toThrow(/CONFIRMATION_SECRET or AUTH_SECRET/)
    const { sealSecret } = await import('@/lib/events/webhooks/store')
    expect(() => sealSecret('whsec_x')).toThrow(/EVENTS_WEBHOOK_KEY or AUTH_SECRET/)
    const { computeHash } = await import('@/lib/audit/chain')
    const body = { ts: 't', action: 'a' } as never
    const literal = crypto.createHmac('sha256', LITERAL.audit).update(`0\n1\n${JSON.stringify(body)}`).digest('hex')
    expect(computeHash('0', 1, body)).not.toBe(literal)
    // A dedicated key still works.
    process.env.CONFIRMATION_SECRET = 'confirm-key'
    await expect(serverConfirmationPort.sign('payload')).resolves.toEqual(expect.any(String))
  })

  it('a missing AUTH_SECRET is reported on its own, even with AUDIT_HMAC_KEY set', async () => {
    process.env.AUDIT_HMAC_KEY = 'audit-only'
    const { deploymentWarnings } = await import('@/lib/deployment')
    expect(deploymentWarnings().join('\n')).toMatch(/AUTH_SECRET is not set/)
    production()
    expect(deploymentWarnings().join('\n')).toMatch(/AUTH_SECRET is not set: nobody can sign in/)

    // And on GET /api/admin/health (outside production, where an admin can still sign in).
    vi.unstubAllEnvs()
    await signIn('u_bob')
    const health = await (await import('@/app/api/admin/health/route')).GET(new NextRequest('http://localhost/api/admin/health'))
    const data = (await health.json()).data
    expect(data.warnings.join('\n')).toMatch(/AUTH_SECRET is not set/)
    expect(data.deployment).toMatchObject({ demo: true, builtInAccounts: true, secrets: { auth: 'development', audit: 'AUDIT_HMAC_KEY' } })
  })
})

async function signIn(userId: string, sid = `s_${userId}`) {
  const { createSession } = await import('@/lib/auth-tokens')
  const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
  jar.set(SESSION_COOKIE, createSession(getUserById(userId)!, sid))
}

// AUTH_MODE × DEMO_MODE × NODE_ENV: is demo mode on?
const MATRIX: Array<[authMode: string | undefined, demoMode: string | undefined, prod: boolean, demo: boolean]> = [
  [undefined, undefined, false, true],
  [undefined, undefined, true, false],
  [undefined, 'true', true, true],
  [undefined, 'on', true, true],
  [undefined, 'false', false, false],
  [undefined, 'false', true, false],
  [undefined, 'yes', true, false],
  ['idp', undefined, false, false],
  ['idp', 'true', false, false],
  ['idp', 'on', true, false],
  ['idp', 'false', true, false],
]

function setMode(authMode: string | undefined, demoMode: string | undefined, prod: boolean) {
  if (authMode) process.env.AUTH_MODE = authMode
  if (demoMode !== undefined) process.env.DEMO_MODE = demoMode
  if (prod) production()
  process.env.AUTH_SECRET = 'operator-secret'
}

const label = (a: string | undefined, d: string | undefined, p: boolean) => `AUTH_MODE=${a ?? 'unset'} DEMO_MODE=${d ?? 'unset'} ${p ? 'production' : 'dev'}`

describe('demo mode is opt-in', () => {
  it.each(MATRIX)('%s / %s / production=%s → demo %s', async (a, d, p, demo) => {
    setMode(a, d, p)
    const { demoEnabled } = await import('@/lib/access/config')
    expect(demoEnabled(), label(a, d, p)).toBe(demo)
  })

  it.each(MATRIX)('the published bob/password signs in only in demo mode (%s / %s / %s)', async (a, d, p, demo) => {
    setMode(a, d, p)
    const login = await import('@/app/api/login/route')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await login.POST(new NextRequest('http://localhost/api/login', { headers: { 'Content-Type': 'application/json' }, method: 'POST', body: JSON.stringify({ username: 'bob', password: 'password' }) }) as any)
    expect(r.status, label(a, d, p)).toBe(demo ? 200 : 403)
    const body = await r.json()
    if (!demo) expect(body.error.code).toBe(a === 'idp' ? 'SSO_REQUIRED' : 'PASSWORD_SIGN_IN_OFF')
  })

  it('turning demo mode off ends existing built-in sessions and agent tokens', async () => {
    process.env.AUTH_SECRET = 'operator-secret'
    await signIn('u_bob')
    const { issueToken } = await import('@/lib/auth-tokens')
    const { getUserById } = await import('@/lib/auth')
    const token = issueToken(getUserById('u_bob')!, { clientId: 'c_bob' })
    const { authenticateSession, authenticateAgentToken } = await import('@/lib/management/auth')
    const { cookies } = await import('next/headers')
    expect((await authenticateSession(await cookies())).user?.id).toBe('u_bob')
    expect((await authenticateAgentToken(token))?.user.id).toBe('u_bob')

    process.env.DEMO_MODE = 'false'
    expect((await authenticateSession(await cookies())).user).toBeNull()
    expect(await authenticateAgentToken(token)).toBeNull()
  })

  it('resolveUser refuses built-in users outside demo mode (every credential passes it)', async () => {
    const { resolveUser } = await import('@/lib/access/resolve')
    const bob = (await import('@/lib/auth')).getUserById('u_bob')!
    expect(await resolveUser(bob)).toEqual({ ok: true, user: bob })
    process.env.AUTH_MODE = 'idp'
    expect(await resolveUser(bob)).toMatchObject({ ok: false, reason: 'NO_ACCESS' })
  })

  it.each(MATRIX)('the role switcher follows the same decision (%s / %s / %s)', async (a, d, p, demo) => {
    setMode(a, d, p)
    await signIn('u_alice')
    const sw = await import('@/app/api/switch-role/route')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await sw.POST(new NextRequest('http://localhost/api/switch-role', { headers: { 'Content-Type': 'application/json' }, method: 'POST', body: '{"role":"admin"}' }) as any)
    expect(r.status, label(a, d, p)).toBe(demo ? 200 : 403)
  })
})

describe('POST /api/bench/reset', () => {
  async function touchedStore() {
    const { tasksStore } = await import('@/lib/seed')
    const tasks = tasksStore()
    tasks.set('task_probe', { ...[...tasks.values()][0], taskId: 'task_probe' })
    return () => tasks.has('task_probe')
  }
  const reset = async () => (await import('@/app/api/bench/reset/route')).POST(new Request('http://localhost/api/bench/reset', { method: 'POST' }))

  it.each(MATRIX)('refused and nothing changes outside demo mode (%s / %s / %s)', async (a, d, p, demo) => {
    setMode(a, d, p)
    // A signed-in admin, so only the mode decides. (Outside demo mode no
    // built-in session verifies, so the request is refused before any lookup.)
    if (demo) await signIn('u_bob')
    const stillThere = await touchedStore()
    const r = await reset()
    expect(r.status, label(a, d, p)).toBe(demo ? 200 : 404)
    expect(stillThere(), label(a, d, p)).toBe(!demo)
  })

  it('needs a session: no cookie is 401 and changes nothing, even with DEMO_MODE=true', async () => {
    for (const demoMode of [undefined, 'true']) {
      jar.clear()
      if (demoMode) process.env.DEMO_MODE = demoMode
      const stillThere = await touchedStore()
      expect((await reset()).status).toBe(401)
      expect(stillThere()).toBe(true)
    }
  })

  it('a reset is on the audit trail with the acting user', async () => {
    await signIn('u_carol', 's_carol_reset')
    expect((await reset()).status).toBe(200)
    const { queryAudit } = await import('@/lib/audit')
    const { events } = await queryAudit({ action: 'demo.reset' })
    expect(events.at(-1)).toMatchObject({ action: 'demo.reset', outcome: 'success', actor: { userId: 'u_carol', sessionId: 's_carol_reset' } })
  })
})

describe('payments: the simulated gateway only when chosen', () => {
  const KEYS: Array<[secret: boolean, publishable: boolean]> = [[false, false], [true, false], [false, true], [true, true]]
  const MODES: Array<[authMode: string | undefined, demoMode: string | undefined, demo: boolean]> = [
    [undefined, 'on', true],
    [undefined, 'false', false],
    ['idp', undefined, false],
  ]
  const cases = KEYS.flatMap(([s, pub]) => MODES.map(([a, d, demo]) => [s, pub, a, d, demo] as const))

  it.each(cases)('STRIPE_SECRET_KEY=%s publishable=%s AUTH_MODE=%s DEMO_MODE=%s', async (s, pub, a, d, demo) => {
    if (s) process.env.STRIPE_SECRET_KEY = 'sk_test_x'
    if (pub) process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = 'pk_test_x'
    if (a) process.env.AUTH_MODE = a
    if (d) process.env.DEMO_MODE = d
    const { paymentsPort } = await import('@/lib/payments')
    const expected = s && pub ? 'stripe' : s !== pub ? 'unavailable' : demo ? 'simulated' : 'unavailable'
    expect(paymentsPort().gateway).toBe(expected)
  })

  it('PAYMENTS_GATEWAY=simulated chooses it outside demo mode (a test deployment)', async () => {
    process.env.DEMO_MODE = 'false'
    process.env.PAYMENTS_GATEWAY = 'simulated'
    const { paymentsPort } = await import('@/lib/payments')
    expect(paymentsPort().gateway).toBe('simulated')
  })

  const agent = (userId: string): OperationContext => ({
    userId, role: 'customer', token: `tok_${userId}`,
    actor: { type: 'agent', userId, role: 'customer', assurance: 'verified', agent: { clientId: `c_${userId}` } },
    meta: { requestId: crypto.randomUUID(), channel: 'mcp' },
  })
  async function billFor(userId: string) {
    const { store } = await import('@/lib/store')
    const slot = store.getSlots().find((x) => x.available && x.capacity >= 2)!
    const r = store.createReservation(slot.id, 'Guest', 2, userId)!
    store.updateReservation(r.id, { status: 'checked-out' })
    store.bills.set(r.id, { reservationId: r.id, tableId: 't1', items: [{ name: 'Dinner', qty: 1, price: 50 }], total: 50, generatedAt: new Date().toISOString() })
    return r.id
  }

  it('without a gateway payBill fails before a payment page opens, and the bill stays unpaid', async () => {
    process.env.DEMO_MODE = 'false'
    process.env.APP_BASE_URL = 'http://localhost'
    const { execute } = await import('@navwebmcp/server')
    const reservationId = await billFor('u_pay')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = (await execute('payBill', { reservationId }, agent('u_pay'))) as any
    expect(r.success).toBe(false)
    expect(r.error.code).toBe('GATEWAY_ERROR')
    expect(r.error.input).toBeUndefined()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sneaky = (await execute('payBill', { reservationId, paymentMethod: { kind: 'payment', token: 'pm_sim_x', gateway: 'simulated', brand: 'visa', last4: '4242' } }, agent('u_pay'))) as any
    expect(sneaky.success).toBe(false)
    const { store } = await import('@/lib/store')
    expect(store.bills.get(reservationId)?.paidAt).toBeUndefined()
  })

  it('the secure page accepts no card without a gateway', async () => {
    process.env.DEMO_MODE = 'false'
    const { unavailablePayments } = await import('@/lib/payments/unavailable')
    expect(await unavailablePayments.tokenizeCard({ number: '4242424242424242', expMonth: 12, expYear: 2099, cvc: '123' })).toMatchObject({ ok: false, code: 'GATEWAY_ERROR' })
    expect(await unavailablePayments.tokenizeWallet({ wallet: 'google_pay', token: 'tok_wallet_1234' })).toMatchObject({ ok: false })
  })

  it('a payment names its gateway and charge id, in the record and the result', async () => {
    const { simulatedPayments } = await import('@/lib/payments/simulated')
    const t = await simulatedPayments.tokenizeCard({ number: '4242424242424242', expMonth: 12, expYear: 2099, cvc: '123' })
    if (!t.ok) throw new Error('tokenize')
    const reservationId = await billFor('u_pay2')
    // Straight to the handler with a method, as the deferred run after the secure page does.
    const { getOpByName } = await import('@navwebmcp/server')
    const op = getOpByName().get('payBill')!
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const out = (await op.handler({ reservationId, paymentMethod: t.method }, agent('u_pay2'))) as any
    expect(out.success).toBe(true)
    expect(out.data).toMatchObject({ gateway: 'simulated', chargeId: expect.stringMatching(/^ch_sim_/) })
    const { financePayments } = await import('@/lib/seed')
    expect(financePayments().get(out.data.paymentId)).toMatchObject({ gateway: 'simulated', chargeId: out.data.chargeId })
  })
})
