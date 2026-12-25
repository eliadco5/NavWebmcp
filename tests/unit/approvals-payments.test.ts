// @vitest-environment node
// Security remediation P6 (NavWebMcp 3.12.1): confirmations, approvals and the
// payment workflow. Each block is one finding of the 2026-12-24 scan
// (docs/plans/security-remediation.md): the attack it describes, refused.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { OperationContext } from '@navwebmcp/server'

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
const ENV = ['APP_BASE_URL', 'SERVICE_MAX_PENDING_APPROVALS', 'SECURE_INPUT_WAIT_MS', 'CONFIRMATION_SITE_WAIT_MS', 'STRIPE_SECRET_KEY', 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY']

beforeEach(async () => {
  jar.clear()
  delete process.env.REDIS_URL
  for (const k of ENV) delete process.env[k]
  process.env.APP_BASE_URL = 'http://localhost'
  process.env.SECURE_INPUT_WAIT_MS = '100'
  process.env.CONFIRMATION_SITE_WAIT_MS = '100'
  const { resetMemoryApprovals, resetMemorySecureInput } = await import('@navwebmcp/server')
  resetMemoryApprovals()
  resetMemorySecureInput()
})
afterEach(() => {
  for (const k of ENV) delete process.env[k]
  vi.restoreAllMocks()
})

async function signIn(userId: string) {
  const { createSession, newSessionId } = await import('@/lib/auth-tokens')
  const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
  jar.set(SESSION_COOKIE, createSession(getUserById(userId)!, newSessionId()))
}

async function apiCall(channel: 'ui' | 'webmcp', name: string, params: Record<string, unknown>) {
  await import('@/lib/operations/index')
  const { POST } = await import('@/app/api/call/route')
  const res = await POST(new Request('http://localhost/api/call', {
    method: 'POST', body: JSON.stringify({ name, params }),
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost', 'x-navwebmcp-channel': channel },
  }) as Any)
  return res.json()
}

const refund = { paymentId: 'pay_001', reason: 'P6 test', amount: 1 }

describe('#14 an in-page agent can\'t approve a site-approved write itself', () => {
  it('on the webmcp channel the write waits for the site (approvalUrl), and its own token never runs it', async () => {
    await signIn('u_bob')
    const asked = await apiCall('webmcp', 'issueRefund', { ...refund, confirm: true })
    expect(asked.success).toBe(false)
    expect(asked.error.code).toBe('CONFIRMATION_REQUIRED')
    expect(asked.error.confirmation.approvalUrl).toMatch(/^\/approve\/[0-9a-f]{32}$/)
    const again = await apiCall('webmcp', 'issueRefund', { ...refund, confirmationToken: asked.error.confirmation.token })
    expect(again.success).toBe(false)
    expect(['CONFIRMATION_REQUIRED', 'CONFIRMATION_STALE', 'CONFIRMATION_PENDING']).toContain(again.error.code)
  })

  it('a person\'s own click in the UI still needs no page', async () => {
    await signIn('u_bob')
    const r = await apiCall('ui', 'issueRefund', { ...refund, confirm: true })
    expect(r.success).toBe(true)
  })

  it('an in-page agent\'s invoke and dry run carry no confirmation token', async () => {
    await signIn('u_alice')
    const dry = await apiCall('webmcp', 'cancelReservation', { reservationId: 'res_002', dryRun: true })
    if (dry.success) expect(dry.data.confirmation?.token).toBeUndefined()
    const inv = await apiCall('webmcp', 'invoke', { name: 'cancelReservation', args: { reservationId: 'res_002' } })
    expect(JSON.stringify(inv)).not.toMatch(/"token":"/)
  })

  // The bridge's side (a popup to the site's page, never its own dialog) is in agentbridge.test.ts.
})

describe('#45 a second confirmation request never replaces the one on screen', () => {
  it('queues requests; an approval settles exactly the one that was shown', async () => {
    const { ConfirmQueue } = await import('@/lib/confirm-queue')
    const shown: (number | null)[] = []
    const q = new ConfirmQueue((h) => shown.push(h?.id ?? null))
    const first = q.ask('cancelReservation', { reservationId: 'res_001' }, undefined, true)
    const second = q.ask('issueRefund', { amount: 5000 }, undefined, true)
    const head = q.head()!
    expect(head.name).toBe('cancelReservation')
    q.settle(head.id, true)
    expect(await first).toBe(true)
    expect(q.head()!.name).toBe('issueRefund')
    // A stale click (the first dialog's id again) does nothing to the second.
    q.settle(head.id, true)
    expect(q.head()!.name).toBe('issueRefund')
    q.settle(q.head()!.id, false)
    expect(await second).toBe(false)
    expect(shown).toEqual([1, 2, null])
  })

  it('cancelAll denies everything still waiting', async () => {
    const { ConfirmQueue } = await import('@/lib/confirm-queue')
    const q = new ConfirmQueue()
    const a = q.ask('a', {}, undefined, true)
    const b = q.ask('b', {}, undefined, false)
    q.cancelAll()
    expect(await a).toBe(false)
    expect(await b).toBe(false)
  })
})

describe('#36 one service can\'t flood its owner\'s approvals', () => {
  async function mint(body: Record<string, unknown>) {
    await signIn('u_bob')
    const route = await import('@/app/api/admin/service-tokens/route')
    const res = await route.POST(new Request('http://localhost/api/admin/service-tokens', { headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' }, method: 'POST', body: JSON.stringify(body) }) as Any)
    return (await res.json()).data.token as string
  }
  async function call(token: string, name: string, params: Record<string, unknown>) {
    const { POST } = await import('@/app/api/service/call/route')
    const res = await POST(new Request('http://localhost/api/service/call', {
      method: 'POST', body: JSON.stringify({ name, params }), headers: { 'Content-Type': 'application/json', authorization: `Bearer ${token}` },
    }) as Any)
    return res.json()
  }
  const pending = async () => (await (await import('@navwebmcp/server')).approvalsPort().listPending('u_bob'))

  it('the same request again is the same pending approval, not a new one', async () => {
    const token = await mint({ id: 'ops', operations: ['cancelAnyReservation'] })
    const a = await call(token, 'cancelAnyReservation', { reservationId: 'res_002' })
    const b = await call(token, 'cancelAnyReservation', { reservationId: 'res_002' })
    expect(a.error.code).toBe('CONFIRMATION_REQUIRED')
    expect(b.error.confirmation.actionId).toBe(a.error.confirmation.actionId)
    expect(await pending()).toHaveLength(1)
  })

  it('past the per-service cap: RATE_LIMITED, nothing queued', async () => {
    process.env.SERVICE_MAX_PENDING_APPROVALS = '1'
    const token = await mint({ id: 'ops', operations: ['cancelAnyReservation'] })
    expect((await call(token, 'cancelAnyReservation', { reservationId: 'res_002' })).error.code).toBe('CONFIRMATION_REQUIRED')
    const second = await call(token, 'cancelAnyReservation', { reservationId: 'res_003' })
    expect(second.error.code).toBe('RATE_LIMITED')
    expect(await pending()).toHaveLength(1)
  })

  it('a dry run queues nothing for the owner', async () => {
    const token = await mint({ id: 'ops', operations: ['cancelAnyReservation'] })
    const dry = await call(token, 'cancelAnyReservation', { reservationId: 'res_002', dryRun: true })
    expect(dry.success).toBe(true)
    expect(dry.data.confirmation.approvalUrl).toBeUndefined()
    expect(await pending()).toHaveLength(0)
  })

  it('a decided request leaves the count, so the service can ask again', async () => {
    process.env.SERVICE_MAX_PENDING_APPROVALS = '1'
    const token = await mint({ id: 'ops', operations: ['cancelAnyReservation'] })
    const a = await call(token, 'cancelAnyReservation', { reservationId: 'res_002' })
    expect((await call(token, 'cancelAnyReservation', { reservationId: 'res_003' })).error.code).toBe('RATE_LIMITED')
    const { approvalsPort } = await import('@navwebmcp/server')
    expect((await approvalsPort().decide(a.error.confirmation.actionId, { userId: 'u_bob' }, 'declined')).ok).toBe(true)
    expect((await call(token, 'cancelAnyReservation', { reservationId: 'res_003' })).error.code).toBe('CONFIRMATION_REQUIRED')
  })
})

const agentCtx = (userId: string, role: 'customer' | 'admin' = 'customer', clientId = `c_${userId}`): OperationContext => ({
  userId, role, token: `tok_${userId}`,
  actor: { type: 'agent', userId, role, assurance: 'verified', agent: { clientId, name: 'Test agent' } },
  meta: { requestId: crypto.randomUUID(), channel: 'mcp' },
})

async function billFor(userId: string, total = 84.5) {
  await import('@/lib/operations/index')
  const { store } = await import('@/lib/store')
  const slot = store.getSlots().find((s) => s.available && s.capacity >= 2)!
  const r = store.createReservation(slot.id, 'Alice', 2, userId)!
  store.updateReservation(r.id, { status: 'checked-out' })
  store.bills.set(r.id, { reservationId: r.id, tableId: 't1', items: [{ name: 'Dinner', qty: 1, price: total }], total, generatedAt: new Date().toISOString() })
  return r.id
}

const simMethod = { kind: 'payment' as const, token: 'pm_sim_p6test', gateway: 'simulated', brand: 'visa', last4: '4242' }

describe('#86 concurrent payBill charges once', () => {
  it('two calls at once for the same bill: one charge, the other refused before the gateway', async () => {
    const reservationId = await billFor('u_alice')
    const { simulatedPayments } = await import('@/lib/payments/simulated')
    const keys: string[] = []
    const real = simulatedPayments.charge.bind(simulatedPayments)
    vi.spyOn(simulatedPayments, 'charge').mockImplementation(async (req) => {
      keys.push(req.idempotencyKey)
      await new Promise((r) => setTimeout(r, 50))
      return real(req)
    })
    const { getOpByName } = await import('@navwebmcp/server')
    const op = getOpByName().get('payBill')! as Any
    const [a, b] = await Promise.all([
      op.handler({ reservationId, paymentMethod: simMethod }, agentCtx('u_alice')),
      op.handler({ reservationId, paymentMethod: simMethod }, agentCtx('u_alice')),
    ])
    expect([a.success, b.success].filter(Boolean)).toHaveLength(1)
    expect([a, b].find((x: Any) => !x.success).error.code).toBe('INVALID_STATE')
    expect(keys).toEqual([`payBill:${reservationId}:0`])
  })

  it('a gateway timeout says the outcome is unknown (never "nothing was charged"); a retry reuses the same key', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_x'
    process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = 'pk_test_x'
    const reservationId = await billFor('u_alice')
    const keys: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_u, init) => {
      keys.push(String((init?.headers as Record<string, string>)['idempotency-key']))
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    })
    const { getOpByName } = await import('@navwebmcp/server')
    const op = getOpByName().get('payBill')! as Any
    const method = { ...simMethod, token: 'pm_123456789', gateway: 'stripe' }
    const r = await op.handler({ reservationId, paymentMethod: method }, agentCtx('u_alice'))
    expect(r.error.code).toBe('GATEWAY_ERROR')
    expect(r.error.message).toMatch(/may have been charged/)
    expect(JSON.stringify(r.error)).not.toMatch(/nothing was charged/i)
    // Retried at once: still claimed, the gateway isn't contacted again.
    const again = await op.handler({ reservationId, paymentMethod: method }, agentCtx('u_alice'))
    expect(again.error.code).toBe('INVALID_STATE')
    expect(keys).toEqual([`payBill:${reservationId}:0`])
  })

  it('a definite decline frees the bill for a new attempt with a new key', async () => {
    const reservationId = await billFor('u_alice')
    const { simulatedPayments } = await import('@/lib/payments/simulated')
    const keys: string[] = []
    let n = 0
    vi.spyOn(simulatedPayments, 'charge').mockImplementation(async (req) => {
      keys.push(req.idempotencyKey)
      return n++ === 0 ? { ok: false, code: 'CARD_DECLINED', message: 'declined' } : { ok: true, status: 'succeeded', chargeId: 'ch_sim_ok' }
    })
    const { getOpByName } = await import('@navwebmcp/server')
    const op = getOpByName().get('payBill')! as Any
    expect((await op.handler({ reservationId, paymentMethod: simMethod }, agentCtx('u_alice'))).error.code).toBe('CARD_DECLINED')
    expect((await op.handler({ reservationId, paymentMethod: simMethod }, agentCtx('u_alice'))).success).toBe(true)
    expect(keys).toEqual([`payBill:${reservationId}:0`, `payBill:${reservationId}:1`])
  })
})

describe('#92 a payment shown as failed can\'t be redeemed later', () => {
  it('a session with a stored outcome is used up: the ref returns that outcome', async () => {
    const { checkRedeem } = await import('@navwebmcp/server')
    const rec: Any = {
      id: 'x', userId: 'u', clientId: 'c', operation: 'payBill', field: 'paymentMethod', bindingHash: 'h',
      status: 'completed', value: { kind: 'payment', token: 't' }, expiresAt: new Date(Date.now() + 60_000).toISOString(),
      outcome: { status: 'failed', at: new Date().toISOString(), result: { success: false, error: { code: 'FORBIDDEN', message: 'revoked' } } },
    }
    const r = checkRedeem(rec, { userId: 'u', clientId: 'c', operation: 'payBill', field: 'paymentMethod', bindingHash: 'h' })
    expect(r).toMatchObject({ ok: false, reason: 'used' })
  })

  it('refused when the agent was revoked, and the ref then gets the failure, not a charge', async () => {
    const { execute } = await import('@navwebmcp/server')
    const reservationId = await billFor('u_alice')
    const asked = (await execute('payBill', { reservationId }, agentCtx('u_alice'))) as Any
    const ask = asked.error.input.ask[0]
    const { revokeRecord } = await import('@/lib/management/sessions')
    await revokeRecord('c_u_alice', 'u_bob')
    await signIn('u_alice')
    const id = ask.url.match(/\/pay\/([0-9a-f]{32})$/)[1]
    const { POST } = await import('@/app/api/secure-input/[id]/route')
    const page = await (await POST(new Request(`http://localhost/api/secure-input/${id}`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' },
      body: JSON.stringify({ card: { number: '4242 4242 4242 4242', expMonth: 12, expYear: 2099, cvc: '123' } }),
    }), { params: Promise.resolve({ id }) })).json()
    expect(page.outcome).toMatchObject({ status: 'failed', error: { code: 'FORBIDDEN' } })
    // A new client of the same agent (re-authorised) tries the old ref: the stored failure, no charge.
    const retry = (await execute('payBill', { reservationId, paymentMethod: ask.ref }, agentCtx('u_alice'))) as Any
    expect(retry.success).toBe(false)
    const { store } = await import('@/lib/store')
    expect(store.bills.get(reservationId)!.paidAt).toBeUndefined()
  })

  it('the deferred run resolves the person as every entry point does: a built-in account with demo mode off is refused', async () => {
    const { execute, secureInputPort } = await import('@navwebmcp/server')
    const reservationId = await billFor('u_alice')
    const asked = (await execute('payBill', { reservationId }, agentCtx('u_alice'))) as Any
    const id = asked.error.input.ask[0].url.match(/\/pay\/([0-9a-f]{32})$/)[1]
    const done = await secureInputPort().complete(id, { userId: 'u_alice' }, simMethod as Any)
    expect(done.ok).toBe(true)
    const before = process.env.DEMO_MODE
    process.env.DEMO_MODE = 'false'
    try {
      const { runDeferred } = await import('@/lib/deferred/run')
      const outcome = await runDeferred('payment', (await secureInputPort().get(id))!)
      expect(outcome).toMatchObject({ status: 'failed', result: { success: false, error: { code: 'FORBIDDEN' } } })
    } finally {
      process.env.DEMO_MODE = before
    }
    const { store } = await import('@/lib/store')
    expect(store.bills.get(reservationId)!.paidAt).toBeUndefined()
  })
})
