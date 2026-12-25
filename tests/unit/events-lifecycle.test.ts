// @vitest-environment node
// Security remediation P8 (NavWebMcp 3.12.3): events and the service life
// cycle. Each block is one finding of the 2026-12-24 scan
// (docs/plans/security-remediation.md); the subscription cases run on both
// webhook control paths (ours and EVENTS_WEBHOOK_CONTROL=experimental).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import crypto from 'node:crypto'
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import { z } from 'zod'
import type { Role } from '@/lib/auth'
import type { GuardedRequest, GuardedResponse } from '@/lib/net/guarded-fetch'

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const SECRET = 'whsec_' + crypto.randomBytes(32).toString('base64')
const HOOK = 'https://hooks.example.com/mcp/p8'
const SERVICE_HOOK = 'https://hooks.example.test/service-old'

interface Received { url: string; body: Record<string, unknown> }
let received: Received[] = []

beforeEach(async () => {
  received = []
  jar.clear()
  delete process.env.REDIS_URL
  process.env.APP_BASE_URL = 'http://localhost'
  globalThis.__webhookBackground = 'off'
  globalThis.__serviceWebhookSleep = async () => {}
  globalThis.__guardedFetch = async (url: URL, req: GuardedRequest): Promise<GuardedResponse> => {
    const body = req.body ? JSON.parse(String(req.body)) : {}
    received.push({ url: url.toString(), body })
    return { status: 200, headers: {}, body: body.type === 'verification' ? JSON.stringify({ challenge: body.challenge }) : '' }
  }
  const { resetMemoryWebhooks } = await import('@/lib/events/webhooks/store')
  resetMemoryWebhooks()
  const { resetMemoryApprovals } = await import('@navwebmcp/server')
  resetMemoryApprovals()
  delete process.env.EVENTS_WEBHOOK_CONTROL
})
afterEach(async () => {
  await client?.close()
  globalThis.__guardedFetch = undefined
  globalThis.__webhookBackground = undefined
  globalThis.__serviceWebhookSleep = undefined
  delete process.env.EVENTS_WEBHOOK_CONTROL
  vi.restoreAllMocks()
})

let client: Client
const AnyRes = z.object({}).passthrough()
const rpc = (method: string, params: Record<string, unknown> = {}) => client.request({ method, params } as never, AnyRes) as Promise<Record<string, unknown>>

async function connect(role: Role, userId: string, auth: { clientId?: string; expiresAt?: number; extra?: Record<string, unknown> } = {}) {
  await import('@/lib/operations/index')
  await import('@/lib/credits')
  const { registerMcpTools, withMcpAuthRole } = await import('@/lib/adapters/mcp')
  const { registerEvents } = await import('@/lib/adapters/mcp-events')
  const server = new McpServer({ name: 'test', version: '0.0.0' })
  await withMcpAuthRole(async () => { registerMcpTools(server); registerEvents(server); return new Response() }, () => role, () => 'tok')(new Request('http://localhost/api/mcp'))
  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  const send = clientT.send.bind(clientT)
  const clientId = auth.clientId ?? `c_${userId}`
  clientT.send = (msg, o) => send(msg, { ...o, authInfo: { token: 'tok', clientId, scopes: [], ...(auth.expiresAt && { expiresAt: auth.expiresAt }), extra: { userId, role, ...auth.extra } } })
  await server.connect(serverT)
  client = new Client({ name: 'test-client', version: '0.0.0' })
  await client.connect(clientT)
}

const sub = (extra: Record<string, unknown> = {}) => rpc('events/subscribe', { name: 'reservation.created', arguments: {}, delivery: { mode: 'webhook', url: HOOK, secret: SECRET }, cursor: null, ...extra })
const codeOf = async (p: Promise<unknown>) => { try { await p; return 0 } catch (e) { return (e as { code?: number }).code } }

async function bookFor(userId = 'u_alice', role: Role = 'customer') {
  const { execute } = await import('@navwebmcp/server')
  for (let i = 1; i < 14; i++) {
    const d = new Date(); d.setDate(d.getDate() + i)
    const date = d.toISOString().slice(0, 10)
    const s = (await execute('searchAvailability', { date, partySize: 2 }, { userId, role, token: '' })) as Any
    const slot = s.data?.slots?.[0]
    if (!slot) continue
    const r = (await execute('book', { date, time: slot.time, partySize: 2, name: 'P8' }, { userId, role, token: '' })) as Any
    if (r.success) return r.data.reservation as { id: string }
  }
  throw new Error('could not book')
}
const deliver = async (now?: number) => (await import('@/lib/events/webhooks/deliver')).drainForTypes(['reservation.created'], now)
const eventPosts = () => received.filter((r) => r.url === HOOK && !r.body.type)

for (const path of ['ours', 'experimental'] as const) {
  describe(`#50 a webhook grant never outlives its token (${path})`, () => {
    beforeEach(() => { if (path === 'experimental') process.env.EVENTS_WEBHOOK_CONTROL = 'experimental' })

    it('refreshBefore is the token\'s expiry; past it nothing is delivered and the grant ends', async () => {
      const exp = Math.floor(Date.now() / 1000) + 120
      await connect('customer', 'u_alice', { expiresAt: exp })
      const r = await sub({ ttlMs: 3_600_000 })
      expect(Math.abs(Date.parse(r.refreshBefore as string) - exp * 1000)).toBeLessThan(2000)
      await bookFor()
      await deliver(exp * 1000 + 1000)
      expect(eventPosts()).toHaveLength(0)
      const { getSubscription } = await import('@/lib/events/webhooks/store')
      expect(await getSubscription(r.id as string)).toBeNull()
    })

    it('refreshing with a newer token extends the grant', async () => {
      await connect('customer', 'u_alice', { expiresAt: Math.floor(Date.now() / 1000) + 120 })
      const first = await sub({ ttlMs: 3_600_000 })
      await client.close()
      await connect('customer', 'u_alice', { expiresAt: Math.floor(Date.now() / 1000) + 1800 })
      const again = await sub({ ttlMs: 3_600_000 })
      expect(again.id).toBe(first.id)
      expect(Date.parse(again.refreshBefore as string)).toBeGreaterThan(Date.parse(first.refreshBefore as string) + 1_000_000)
    })
  })

  describe(`#72 a service can't subscribe (${path})`, () => {
    beforeEach(() => { if (path === 'experimental') process.env.EVENTS_WEBHOOK_CONTROL = 'experimental' })

    it('subscribe and unsubscribe with a service token: Forbidden, no verification POST, nothing stored', async () => {
      await connect('admin', 'service:ops', { clientId: 'service:ops', extra: { service: { id: 'ops', operations: [] } } })
      expect(await codeOf(sub())).toBe(-32024)
      expect(await codeOf(rpc('events/unsubscribe', { name: 'reservation.created', arguments: {}, delivery: { url: HOOK } }))).toBe(-32024)
      expect(received).toHaveLength(0)
      const { listSubscriptions } = await import('@/lib/events/webhooks/store')
      expect(await listSubscriptions(['reservation.created'])).toHaveLength(0)
    })

    it('a user token still works', async () => {
      await connect('customer', 'u_alice')
      expect((await sub()).id).toMatch(/^sub_/)
    })
  })
}

describe('#72 a subscription stored for a service before the fix ends at its next pass', () => {
  it('terminated and removed; no event sent', async () => {
    await connect('customer', 'u_alice')
    const r = await sub()
    const { backend } = await import('@/lib/events/webhooks/store')
    const b = await backend()
    const rec = (await b.get(r.id as string))!
    await b.put({ ...rec, subscriber: { ...rec.subscriber, userId: 'service:ops', clientId: 'service:ops' } })
    await bookFor()
    await deliver()
    expect(eventPosts()).toHaveLength(0)
    expect(await b.get(r.id as string)).toBeNull()
  })
})

describe('#71 the experimental control path is metered and honours the freeze', () => {
  beforeEach(() => { process.env.EVENTS_WEBHOOK_CONTROL = 'experimental' })

  it('a frozen agent: ResourceExhausted for subscribe and unsubscribe; no outbound request; nothing stored', async () => {
    const { setOverride } = await import('@/lib/credits/ledger')
    await setOverride('a:c_frozen', { frozen: true, by: 'u_bob', at: new Date().toISOString() } as Any)
    await connect('customer', 'u_alice', { clientId: 'c_frozen' })
    expect(await codeOf(sub())).toBe(-32025)
    expect(await codeOf(rpc('events/unsubscribe', { name: 'reservation.created', arguments: {}, delivery: { url: HOOK } }))).toBe(-32025)
    expect(received).toHaveLength(0)
    const { listSubscriptions } = await import('@/lib/events/webhooks/store')
    expect(await listSubscriptions(['reservation.created'])).toHaveLength(0)
    await setOverride('a:c_frozen', null)
  })

  it('an ordinary caller\'s ledger shows the charge', async () => {
    await connect('customer', 'u_alice', { clientId: 'c_metered' })
    await sub()
    const { getLedger } = await import('@/lib/credits/ledger')
    expect((await getLedger('a:c_metered')).ledger?.calls ?? 0).toBeGreaterThan(0)
  })
})

async function signIn(userId: string) {
  const { createSession, newSessionId } = await import('@/lib/auth-tokens')
  const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
  jar.set(SESSION_COOKIE, createSession(getUserById(userId)!, newSessionId()))
}
async function admin(method: 'POST' | 'DELETE', path: string, body: Record<string, unknown>) {
  await signIn('u_bob')
  const route = await import(`@/app/api/admin/${path}/route`) as Any
  const res = await route[method](new Request(`http://localhost/api/admin/${path}`, { method, headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' }, body: JSON.stringify(body) }) as Any)
  return { status: res.status, body: await res.json() }
}

describe('#70 revoking a service ends its event subscriptions', () => {
  it('after the revocation the admin list no longer shows it, and nothing more is delivered', async () => {
    const { upsert, prepare, listSubscriptions, subscriptionId } = await import('@/lib/events/webhooks/store')
    const principal = 'user:service:ops'
    const key = { id: subscriptionId(principal, HOOK, 'reservation.created', {}), principal, name: 'reservation.created', arguments: {}, url: HOOK }
    const op = await prepare(key)
    await upsert({ ...key, subscriber: { userId: 'service:ops', role: 'admin', clientId: 'service:ops' }, secret: SECRET, refreshBefore: Date.now() + 3_600_000, start: { pos: '0-0', t: Date.now(), truncated: false } } as Any, op)
    expect(await listSubscriptions(['reservation.created'])).toHaveLength(1)
    const r = await admin('DELETE', 'service-tokens', { id: 'ops' })
    expect(r.status).toBe(200)
    expect(await listSubscriptions(['reservation.created'])).toHaveLength(0)
    await bookFor()
    await deliver()
    expect(eventPosts()).toHaveLength(0)
  })
})

describe('#87 a deleted or re-minted service gets nothing at its old webhook', () => {
  async function serviceCall(token: string, name: string, params: Record<string, unknown>) {
    const { POST } = await import('@/app/api/service/call/route')
    const res = await POST(new Request('http://localhost/api/service/call', { method: 'POST', body: JSON.stringify({ name, params }), headers: { 'Content-Type': 'application/json', authorization: `Bearer ${token}` } }) as Any)
    return res.json()
  }
  async function decide(id: string) {
    await signIn('u_bob')
    const { POST } = await import('@/app/api/approvals/[id]/route')
    const res = await POST(new Request(`http://localhost/api/approvals/${id}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ decision: 'approved' }) }), { params: Promise.resolve({ id }) })
    return res.json()
  }

  it('minted again without a webhook: a request pending from before is not delivered to the first URL', async () => {
    await import('@/lib/services/webhooks')
    const first = await admin('POST', 'service-tokens', { id: 'ops', operations: ['cancelAnyReservation'], webhook: { url: `${SERVICE_HOOK}?k=1` } })
    expect(first.body.data.webhook).toEqual({ active: true, url: SERVICE_HOOK })
    const asked = await serviceCall(first.body.data.token, 'cancelAnyReservation', { reservationId: 'res_002' })
    const again = await admin('POST', 'service-tokens', { id: 'ops', operations: ['cancelAnyReservation'] })
    expect(again.body.data.webhook).toEqual({ active: false })
    await decide(asked.error.confirmation.actionId)
    await new Promise((r) => setTimeout(r, 50))
    expect(received.filter((r) => r.url.startsWith(SERVICE_HOOK))).toHaveLength(0)
  })

  it('revoked: a webhook set before the revocation gets nothing; keepWebhook on a new mint keeps it', async () => {
    const { setServiceWebhook, serviceWebhook } = await import('@/lib/services/webhooks')
    await setServiceWebhook('ops2', SERVICE_HOOK, 'u_bob')
    await new Promise((r) => setTimeout(r, 5))
    await admin('DELETE', 'service-tokens', { id: 'ops2' })
    const { serviceRevokedAt } = await import('@/lib/management/service-tokens')
    const hook = (await serviceWebhook('ops2'))!
    expect(Date.parse(hook.createdAt)).toBeLessThanOrEqual((await serviceRevokedAt('ops2'))!)
    await new Promise((r) => setTimeout(r, 5))
    const kept = await admin('POST', 'service-tokens', { id: 'ops2', operations: ['cancelAnyReservation'], keepWebhook: true })
    expect(kept.body.data.webhook).toEqual({ active: true, url: SERVICE_HOOK })
    expect(Date.parse((await serviceWebhook('ops2'))!.createdAt)).toBeGreaterThan((await serviceRevokedAt('ops2'))!)
  })
})

const READERS = ['listAllReservations', 'listFrontDeskReservations', 'getReservation', 'listReservations']

describe('#93 events follow the organisation\'s per-operation denies', () => {
  for (const scoped of [false, true]) {
    it(`a support principal denied every reservation reader (${scoped ? 'scoped' : 'unscoped'} token): not listed, poll and subscribe Forbidden`, async () => {
      const principal = { source: 'idp', role: 'support', denies: READERS }
      await connect('support', 'u_carol', { extra: { principal, ...(scoped && { scope: { modules: ['reservation'] } }) } })
      const list = (await rpc('events/list')) as { events: { name: string }[] }
      expect(list.events.map((e) => e.name)).not.toContain('reservation.created')
      expect(await codeOf(rpc('events/poll', { name: 'reservation.created', arguments: {}, cursor: null }))).toBe(-32024)
      expect(await codeOf(sub())).toBe(-32024)
    })
  }

  it('the same user without denies is unaffected', async () => {
    await connect('support', 'u_carol')
    const list = (await rpc('events/list')) as { events: { name: string }[] }
    expect(list.events.map((e) => e.name)).toContain('reservation.created')
  })

  it('a deny added after subscribing ends the webhook subscription before its next delivery', async () => {
    await connect('support', 'u_carol')
    const r = await sub()
    const resolve = await import('@/lib/access/resolve')
    const { getUserById } = await import('@/lib/auth')
    vi.spyOn(resolve, 'resolveUser').mockImplementation(async () => ({ ok: true, user: { ...getUserById('u_carol')!, principal: { source: 'idp', role: 'support', denies: READERS } } as Any }))
    await bookFor()
    await deliver()
    expect(eventPosts()).toHaveLength(0)
    const { getSubscription } = await import('@/lib/events/webhooks/store')
    expect(await getSubscription(r.id as string)).toBeNull()
  })

  it('the same deny ends an open stream at its re-check', async () => {
    await import('@/lib/operations/index')
    const { recheck } = await import('@/lib/events/access')
    const resolve = await import('@/lib/access/resolve')
    const { getUserById } = await import('@/lib/auth')
    const viewer = { userId: 'u_carol', role: 'support' as const, clientId: 'c_u_carol' }
    const before = await recheck('reservation.created', {}, viewer)
    expect(before).toMatchObject({ viewer: { userId: 'u_carol' } })
    vi.spyOn(resolve, 'resolveUser').mockImplementation(async () => ({ ok: true, user: { ...getUserById('u_carol')!, principal: { source: 'idp', role: 'support', denies: READERS } } as Any }))
    expect('why' in (await recheck('reservation.created', {}, viewer))).toBe(true)
  })
})
