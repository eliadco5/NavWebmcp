// @vitest-environment node
// A person approves a service's confirmed writes (NavWebMcp 3.10.0): a service
// whose token names an owner may ask for a write that needs approval; it waits
// for that owner's decision on the site (never its own), runs as the service
// once approved, and the service learns the outcome by re-calling with its
// token, by GET /api/service/actions/<id>, or at its webhook.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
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
type Received = { url: string; headers: Record<string, string>; raw: string; body: Any }
let received: Received[] = []
let answer: (r: Received) => number = () => 200

beforeEach(async () => {
  jar.clear()
  delete process.env.REDIS_URL
  process.env.APP_BASE_URL = 'http://localhost'
  received = []
  answer = () => 200
  globalThis.__serviceWebhookSleep = async () => {}
  globalThis.__guardedFetch = async (url: URL, req: GuardedRequest): Promise<GuardedResponse> => {
    const r: Received = { url: url.toString(), headers: (req.headers ?? {}) as Record<string, string>, raw: String(req.body ?? ''), body: req.body ? JSON.parse(String(req.body)) : {} }
    received.push(r)
    return { status: answer(r), headers: {}, body: '' }
  }
  const { resetMemoryApprovals } = await import('@navwebmcp/server')
  resetMemoryApprovals()
})
afterEach(() => {
  globalThis.__guardedFetch = undefined
  globalThis.__serviceWebhookSleep = undefined
  delete process.env.APP_BASE_URL
})

const HOOK = 'https://hooks.example.test/navwebmcp'

async function signIn(userId: string) {
  const { createSession, newSessionId } = await import('@/lib/auth-tokens')
  const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
  jar.set(SESSION_COOKIE, createSession(getUserById(userId)!, newSessionId()))
}

async function mint(body: Record<string, unknown>) {
  await signIn('u_bob')
  const route = await import('@/app/api/admin/service-tokens/route')
  const res = await route.POST(new Request('http://localhost/api/admin/service-tokens', { headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' }, method: 'POST', body: JSON.stringify(body) }) as Any)
  return { status: res.status, body: await res.json() }
}

async function call(token: string, name: string, params: Record<string, unknown>) {
  const { POST } = await import('@/app/api/service/call/route')
  const res = await POST(new Request('http://localhost/api/service/call', {
    method: 'POST', body: JSON.stringify({ name, params }), headers: { 'Content-Type': 'application/json', authorization: `Bearer ${token}` },
  }) as Any)
  return { status: res.status, body: await res.json() }
}

async function action(token: string | undefined, id: string) {
  const { GET } = await import('@/app/api/service/actions/[id]/route')
  const res = await GET(new Request(`http://localhost/api/service/actions/${id}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }), { params: Promise.resolve({ id }) })
  return { status: res.status, body: await res.json() }
}

async function decide(userId: string, id: string, decision: 'approved' | 'declined') {
  await signIn(userId)
  const { POST } = await import('@/app/api/approvals/[id]/route')
  const res = await POST(new Request(`http://localhost/api/approvals/${id}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ decision }),
  }), { params: Promise.resolve({ id }) })
  return { status: res.status, body: await res.json() }
}

async function reservation(id: string) {
  const { store } = await import('@/lib/store')
  return store.snapshot().reservations.find((r) => r.id === id)
}

async function until<T>(f: () => T | undefined, ms = 2000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = f()
    if (v !== undefined) return v
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

const OPS = ['cancelAnyReservation', 'getStoreStats']

describe('asking', () => {
  it("a service with an owner gets CONFIRMATION_REQUIRED, for its owner; nothing it sends runs it", async () => {
    const { body: m } = await mint({ id: 'ops', operations: OPS })
    expect(m.data.owner).toBe('u_bob')
    const asked = await call(m.data.token, 'cancelAnyReservation', { reservationId: 'res_002' })
    expect(asked.status).toBe(200)
    expect(asked.body.error.code).toBe('CONFIRMATION_REQUIRED')
    const c = asked.body.error.confirmation
    expect(c.approvalUrl).toMatch(/\/approve\/[0-9a-f]{32}$/)
    expect(c.actionId).toMatch(/^[0-9a-f]{32}$/)
    expect(asked.body.error.hint).toContain('/api/service/actions/')
    const { approvalsPort } = await import('@navwebmcp/server')
    const rec = (await approvalsPort().get(c.actionId))!
    expect(rec).toMatchObject({ userId: 'service:ops', approvers: ['u_bob'], service: { id: 'ops' }, status: 'pending' })
    const ttl = Date.parse(rec.expiresAt) - Date.now()
    expect(ttl).toBeGreaterThan(23 * 3600_000)
    expect(ttl).toBeLessThanOrEqual(24 * 3600_000)
    // Its own say-so never runs it: confirm: true, a dryRun's token, the bare token.
    expect((await call(m.data.token, 'cancelAnyReservation', { reservationId: 'res_002', confirm: true })).body.error.code).toBe('CONFIRMATION_REQUIRED')
    const dry = await call(m.data.token, 'cancelAnyReservation', { reservationId: 'res_002', dryRun: true })
    const dryToken = dry.body.data.confirmation.token
    // 3.12.1: a service's dry run queues nothing, so its token has no approval: refused as stale.
    expect((await call(m.data.token, 'cancelAnyReservation', { reservationId: 'res_002', confirmationToken: dryToken })).body.error.code).toBe('CONFIRMATION_STALE')
    expect((await call(m.data.token, 'cancelAnyReservation', { reservationId: 'res_002', confirmationToken: c.token })).body.error.code).toBe('CONFIRMATION_REQUIRED')
    expect((await reservation('res_002'))?.status).toBe('pending')
    expect((await action(m.data.token, c.actionId)).body.data).toMatchObject({ status: 'pending', operation: 'cancelAnyReservation' })
  })

  it('lists it in its owner\'s queue, and only theirs', async () => {
    const { body: m } = await mint({ id: 'ops', operations: OPS })
    const c = (await call(m.data.token, 'cancelAnyReservation', { reservationId: 'res_002' })).body.error.confirmation
    const { approvalsPort } = await import('@navwebmcp/server')
    expect((await approvalsPort().listPending('u_bob')).map((r) => r.id)).toEqual([c.actionId])
    expect(await approvalsPort().listPending('u_carol')).toEqual([])
    await decide('u_bob', c.actionId, 'declined')
    expect(await approvalsPort().listPending('u_bob')).toEqual([])
  })
})

describe('deciding', () => {
  it('only the owner decides; approved, it runs once as the service, and every way of asking says so', async () => {
    const { body: m } = await mint({ id: 'ops', operations: OPS, webhook: { url: HOOK } })
    expect(m.data.webhookSecret).toMatch(/^whsec_/)
    const audit: Any[] = []
    const s = await import('@navwebmcp/server')
    const c = (await call(m.data.token, 'cancelAnyReservation', { reservationId: 'res_002' })).body.error.confirmation
    expect((await decide('u_alice', c.actionId, 'approved')).status).toBe(403)
    s.installAuditRecorder((async (e: Any) => { audit.push(e) }) as Any)
    const ok = await decide('u_bob', c.actionId, 'approved')
    expect(ok.body).toMatchObject({ ok: true, status: 'approved', outcome: { status: 'succeeded' } })
    expect(await reservation('res_002')).toBeUndefined() // cancelled: removed
    const ran = audit.find((e) => e.operation === 'cancelAnyReservation')
    expect(ran).toMatchObject({ success: true, actor: { type: 'system', userId: 'service:ops' }, meta: { channel: 'service', approvedBy: 'user-site' } })
    // The action, a re-call with the token (nothing runs again), the webhook.
    const a = await action(m.data.token, c.actionId)
    expect(a.body.data).toMatchObject({ status: 'approved', outcome: { status: 'succeeded' } })
    audit.length = 0
    const again = await call(m.data.token, 'cancelAnyReservation', { reservationId: 'res_002', confirmationToken: c.token })
    expect(again.body).toMatchObject({ success: true, data: { cancelled: true } })
    expect(audit.find((e) => e.operation === 'cancelAnyReservation')?.meta.idempotencyReplayed).toBe(true)
    const hook = await until(() => received.find((r) => r.url === HOOK))
    expect(hook.body).toMatchObject({ type: 'action.completed', data: { actionId: c.actionId, kind: 'approval', operation: 'cancelAnyReservation', status: 'succeeded' } })
    const { signature } = await import('@/lib/events/webhooks/sign')
    const ts = Number(hook.headers['webhook-timestamp'])
    expect(hook.headers['webhook-signature']).toBe(signature(m.data.webhookSecret, hook.headers['webhook-id'], ts, hook.raw))
    expect(hook.headers['x-mcp-subscription-id']).toBe('service:ops')
  })

  it('declined: nothing runs, the re-call is CONFIRMATION_DENIED, the webhook says declined', async () => {
    const { body: m } = await mint({ id: 'ops', operations: OPS, webhook: { url: HOOK } })
    const c = (await call(m.data.token, 'cancelAnyReservation', { reservationId: 'res_002' })).body.error.confirmation
    expect((await decide('u_bob', c.actionId, 'declined')).body.status).toBe('declined')
    expect((await call(m.data.token, 'cancelAnyReservation', { reservationId: 'res_002', confirmationToken: c.token })).body.error.code).toBe('CONFIRMATION_DENIED')
    expect((await reservation('res_002'))?.status).toBe('pending')
    expect((await action(m.data.token, c.actionId)).body.data.status).toBe('declined')
    const hook = await until(() => received.find((r) => r.url === HOOK))
    expect(hook.body.data.status).toBe('declined')
  })

  it('a service revoked before the approval: the approved run is refused', async () => {
    const { body: m } = await mint({ id: 'ops', operations: OPS })
    const c = (await call(m.data.token, 'cancelAnyReservation', { reservationId: 'res_002' })).body.error.confirmation
    await new Promise((r) => setTimeout(r, 5))
    const route = await import('@/app/api/admin/service-tokens/route')
    await route.DELETE(new Request('http://localhost/api/admin/service-tokens', { headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' }, method: 'DELETE', body: JSON.stringify({ id: 'ops' }) }) as Any)
    const ok = await decide('u_bob', c.actionId, 'approved')
    expect(ok.body.outcome).toMatchObject({ status: 'failed', error: { code: 'FORBIDDEN' } })
    expect((await reservation('res_002'))?.status).toBe('pending')
  })
})

describe('still refused', () => {
  it('no owner, a nested confirmed step, a secure field; minting a secure op or a non-admin owner', async () => {
    const s = await import('@navwebmcp/server')
    await import('@/lib/operations/server')
    const { z } = await import('zod')
    if (!s.getOpByName().has('compositeCancel')) {
      s.registerOperations(s.defineOperation({
        name: 'compositeCancel', title: 'c', description: 'c', permission: 'write', roles: ['customer'], openOutput: true,
        inputSchema: { reservationId: z.string() }, outputSchema: {},
        handler: async ({ reservationId }, ctx) => s.makeDispatch(ctx)('cancelAnyReservation', { reservationId, confirm: true }) as Any,
      }))
    }
    const noOwner = s.serviceContext({ id: 'ops', operations: OPS }, 'svc.t')
    expect((await s.execute('cancelAnyReservation', { reservationId: 'res_002' }, noOwner) as Any).error.message).toContain('has no owner')
    const owned = s.serviceContext({ id: 'ops', operations: [...OPS, 'compositeCancel'], owner: 'u_bob' }, 'svc.t')
    const nested = await s.execute('compositeCancel', { reservationId: 'res_002' }, owned) as Any
    expect(nested.error.code).toBe('FORBIDDEN')
    expect((await reservation('res_002'))?.status).toBe('pending')
    expect(s.serviceRefusal({ id: 'ops', owner: 'u_bob' }, s.getOpByName().get('payBill')!, true)).toContain('enter something on the site')
    expect((await mint({ id: 'ops', operations: ['payBill'] })).status).toBe(400)
    expect((await mint({ id: 'ops', operations: OPS, owner: 'u_alice' })).status).toBe(400)
    expect((await mint({ id: 'ops', operations: OPS, webhook: { url: 'http://10.0.0.1/x' } })).status).toBe(400)
  })
})

describe('the actions endpoint and webhook delivery', () => {
  it('only the service that asked sees its action; no token is 401', async () => {
    const { body: a } = await mint({ id: 'ops', operations: OPS })
    const { body: b } = await mint({ id: 'other', operations: OPS })
    const c = (await call(a.data.token, 'cancelAnyReservation', { reservationId: 'res_002' })).body.error.confirmation
    expect((await action(b.data.token, c.actionId)).status).toBe(404)
    expect((await action(undefined, c.actionId)).status).toBe(401)
    expect((await action(a.data.token, '0'.repeat(32))).status).toBe(404)
  })

  it('retries a 5xx up to 3 times, never a 410', async () => {
    const { deliverToService } = await import('@/lib/services/webhooks')
    const hook = { url: HOOK, secret: `whsec_${Buffer.alloc(32, 1).toString('base64')}`, createdAt: '', by: 'u_bob' }
    answer = () => 500
    expect(await deliverToService('ops', hook, '{}')).toBe('failed')
    expect(received.length).toBe(4)
    received = []
    answer = () => 410
    expect(await deliverToService('ops', hook, '{}')).toBe('failed')
    expect(received.length).toBe(1)
    received = []
    let n = 0
    answer = () => (++n < 2 ? 503 : 204)
    expect(await deliverToService('ops', hook, '{}')).toBe('delivered')
    expect(received.length).toBe(2)
    // One message id across the retries, so the receiver can drop duplicates.
    expect(new Set(received.map((r) => r.headers['webhook-id'])).size).toBe(1)
  })
})
