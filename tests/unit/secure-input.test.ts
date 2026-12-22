// @vitest-environment node
// Secure input (NavWebMcp 3.7.0): a payment the agent starts and the user
// finishes on the site's own page. The card never reaches the agent, the
// arguments, the audit trail or the logs; the agent holds only a ref, used
// once, for the same user, client, operation and arguments.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import type { OperationContext } from '@navwebmcp/server'

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))

const ENV = ['APP_BASE_URL', 'SECURE_INPUT_WAIT_MS', 'STRIPE_SECRET_KEY', 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY']
let client: Client | undefined

beforeEach(async () => {
  jar.clear()
  delete process.env.REDIS_URL
  for (const k of ENV) delete process.env[k]
  process.env.APP_BASE_URL = 'http://localhost'
  process.env.SECURE_INPUT_WAIT_MS = '200'
  const { resetMemorySecureInput } = await import('@navwebmcp/server')
  resetMemorySecureInput()
})
afterEach(async () => {
  await client?.close()
  client = undefined
  for (const k of ENV) delete process.env[k]
})

const agentCtx = (userId: string, role: 'customer' | 'admin' = 'customer', clientId = `c_${userId}`): OperationContext => ({
  userId, role, token: `tok_${userId}`,
  actor: { type: 'agent', userId, role, assurance: 'verified', agent: { clientId, name: 'Test agent' } },
  meta: { requestId: crypto.randomUUID(), channel: 'mcp' },
})

/** A checked-out reservation of `userId`'s with a closed bill of `total`. */
async function billFor(userId: string, total = 84.5) {
  await import('@/lib/operations/index')
  const { store } = await import('@/lib/store')
  const slot = store.getSlots().find((s) => s.available && s.capacity >= 2)!
  const r = store.createReservation(slot.id, 'Alice', 2, userId)!
  store.updateReservation(r.id, { status: 'checked-out' })
  store.bills.set(r.id, { reservationId: r.id, tableId: 't1', items: [{ name: 'Dinner', qty: 1, price: total }], total, generatedAt: new Date().toISOString() })
  return r.id
}

async function signIn(userId: string) {
  const { createSession, newSessionId } = await import('@/lib/auth-tokens')
  const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
  jar.set(SESSION_COOKIE, createSession(getUserById(userId)!, newSessionId()))
}

async function enter(id: string, body: object, origin = 'http://localhost') {
  const { POST } = await import('@/app/api/secure-input/[id]/route')
  const res = await POST(new Request(`http://localhost/api/secure-input/${id}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body),
  }), { params: Promise.resolve({ id }) })
  return { status: res.status, body: await res.json() }
}

const CARD = { number: '4242 4242 4242 4242', expMonth: 12, expYear: 2099, cvc: '123' }
const idOf = (url: string) => url.match(/\/pay\/([0-9a-f]{32})$/)?.[1]

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function startPayment(userId: string, args: Record<string, unknown> = {}): Promise<{ reservationId: string; ask: any; known: any }> {
  const { execute } = await import('@navwebmcp/server')
  const reservationId = await billFor(userId)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const r = (await execute('payBill', { reservationId, ...args }, agentCtx(userId))) as any
  expect(r.success).toBe(false)
  expect(r.error.code).toBe('INPUT_REQUIRED')
  return { reservationId, ask: r.error.input.ask[0], known: r.error.input.known }
}

describe('secure input: payBill', () => {
  it('asks by URL with a ref, never with a schema of the card', async () => {
    const { ask } = await startPayment('u_alice')
    expect(ask).toMatchObject({ field: 'paymentMethod', mode: 'url' })
    expect(ask.url).toMatch(/^\/pay\/[0-9a-f]{32}$/)
    expect(ask.ref).toMatch(/^sec_[0-9a-f]{32}$/)
    expect(JSON.stringify(ask)).not.toMatch(/cardNumber|cvc/i)
  })

  it('the page tokenizes the card; the retry charges it and returns only brand and last 4', async () => {
    const { execute } = await import('@navwebmcp/server')
    const { reservationId, ask } = await startPayment('u_alice', { tip: 10 })
    const { secureInputPort } = await import('@navwebmcp/server')
    expect((await secureInputPort().forRef(ask.ref))!.amount).toBe(94.5)

    await signIn('u_alice')
    const page = await enter(idOf(ask.url)!, { card: CARD })
    expect(page).toMatchObject({ status: 200, body: { ok: true, brand: 'visa', last4: '4242' } })
    expect(JSON.stringify(page.body)).not.toContain('4242424242424242')

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = (await execute('payBill', { reservationId, tip: 10, paymentMethod: ask.ref }, agentCtx('u_alice'))) as any
    expect(r.success).toBe(true)
    expect(r.data).toMatchObject({ reservationId, amount: 94.5, brand: 'visa', last4: '4242', status: 'succeeded' })
    expect(JSON.stringify(r)).not.toMatch(/pm_sim_|4242424242424242/)

    // Paid once: the same ref again is used up, and the bill is paid.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const again = (await execute('payBill', { reservationId, tip: 10, paymentMethod: ask.ref }, agentCtx('u_alice'))) as any
    expect(again.error.code).toBe('SECURE_INPUT_EXPIRED')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fresh = (await execute('payBill', { reservationId }, agentCtx('u_alice'))) as any
    expect(fresh.error.code).toBe('ALREADY_PAID')
  })

  it('before the user is done: SECURE_INPUT_PENDING with the same page', async () => {
    const { execute } = await import('@navwebmcp/server')
    const { reservationId, ask } = await startPayment('u_alice')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = (await execute('payBill', { reservationId, paymentMethod: ask.ref }, agentCtx('u_alice'))) as any
    expect(r.error.code).toBe('SECURE_INPUT_PENDING')
    expect(r.error.retryable).toBe(true)
    expect(r.error.input.ask[0]).toMatchObject({ url: ask.url, ref: ask.ref })
  })

  it('refuses a card number in the arguments without echoing it, and never logs it', async () => {
    const { execute, installAuditRecorder } = await import('@navwebmcp/server')
    const seen: unknown[] = []
    installAuditRecorder(async (e) => { seen.push(e.input) })
    try {
      const reservationId = await billFor('u_alice')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const r = (await execute('payBill', { reservationId, paymentMethod: '4242424242424242' }, agentCtx('u_alice'))) as any
      expect(r.error.code).toBe('SECURE_INPUT_INVALID')
      expect(JSON.stringify(r)).not.toContain('4242424242424242')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const obj = (await execute('payBill', { reservationId, paymentMethod: { cardNumber: '4242424242424242' } }, agentCtx('u_alice'))) as any
      expect(obj.error.code).toBe('SECURE_INPUT_INVALID')
      expect(JSON.stringify(seen)).not.toContain('4242424242424242')
    } finally {
      const { auditOperation } = await import('@/lib/audit')
      installAuditRecorder(auditOperation)
    }
  })

  it('binds the ref to the user, the client and the arguments', async () => {
    const { execute } = await import('@navwebmcp/server')
    const { reservationId, ask } = await startPayment('u_alice')
    await signIn('u_alice')
    await enter(idOf(ask.url)!, { card: CARD })
    // Another client of the same user.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const other = (await execute('payBill', { reservationId, paymentMethod: ask.ref }, agentCtx('u_alice', 'customer', 'c_other'))) as any
    expect(other.error.code).toBe('SECURE_INPUT_INVALID')
    // Changed arguments (a tip added after the user saw the amount).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tipped = (await execute('payBill', { reservationId, tip: 50, paymentMethod: ask.ref }, agentCtx('u_alice'))) as any
    expect(tipped.error.code).toBe('SECURE_INPUT_INVALID')
    // The real one still works.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ok = (await execute('payBill', { reservationId, paymentMethod: ask.ref }, agentCtx('u_alice'))) as any
    expect(ok.success).toBe(true)
  })

  it('a declined card is refused on the page; the session stays open for another card', async () => {
    const { ask } = await startPayment('u_alice')
    await signIn('u_alice')
    const declined = await enter(idOf(ask.url)!, { card: { ...CARD, number: '4000 0000 0000 0002' } })
    expect(declined).toMatchObject({ status: 422, body: { error: 'CARD_DECLINED' } })
    const bad = await enter(idOf(ask.url)!, { card: { ...CARD, number: '4242 4242 4242 4241' } })
    expect(bad.body.error).toBe('CARD_INVALID')
    expect((await enter(idOf(ask.url)!, { card: CARD })).status).toBe(200)
  })

  it('a charge declined by the gateway: CARD_DECLINED, and the bill stays unpaid', async () => {
    const { execute } = await import('@navwebmcp/server')
    const { reservationId, ask } = await startPayment('u_alice')
    await signIn('u_alice')
    await enter(idOf(ask.url)!, { card: { ...CARD, number: '4000 0000 0000 0341' } })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = (await execute('payBill', { reservationId, paymentMethod: ask.ref }, agentCtx('u_alice'))) as any
    expect(r.error.code).toBe('CARD_DECLINED')
    const { store } = await import('@/lib/store')
    expect(store.bills.get(reservationId)!.paidAt).toBeUndefined()
  })

  it('the page: only the user it was made for, same origin, once; cancel ends it', async () => {
    const { execute } = await import('@navwebmcp/server')
    const { reservationId, ask } = await startPayment('u_alice')
    const id = idOf(ask.url)!
    await signIn('u_bob')
    expect((await enter(id, { card: CARD })).status).toBe(403)
    await signIn('u_alice')
    expect((await enter(id, { card: CARD }, 'https://evil.example')).status).toBe(403)
    expect((await enter(id, { cancel: true })).body).toMatchObject({ ok: true, status: 'cancelled' })
    expect((await enter(id, { card: CARD })).status).toBe(409)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = (await execute('payBill', { reservationId, paymentMethod: ask.ref }, agentCtx('u_alice'))) as any
    expect(r.error.code).toBe('SECURE_INPUT_EXPIRED')
  })

  it("a customer can't start paying someone else's bill", async () => {
    const { execute } = await import('@navwebmcp/server')
    const reservationId = await billFor('u_bob')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = (await execute('payBill', { reservationId }, agentCtx('u_alice'))) as any
    expect(r.error.code).toBe('FORBIDDEN')
  })

  it('publishes paymentMethod as a ref only', async () => {
    await import('@/lib/operations/index')
    const { getOpByName, toJsonSchema, inputObject } = await import('@navwebmcp/server')
    const schema = toJsonSchema(inputObject(getOpByName().get('payBill')!.inputSchema)) as { properties: Record<string, { type?: string; pattern?: string }>; required?: string[] }
    expect(schema.properties.paymentMethod).toMatchObject({ type: 'string', pattern: '^sec_[0-9a-f]{32}$' })
    expect(schema.required ?? []).not.toContain('paymentMethod')
  })
})

describe('secure input over MCP', () => {
  async function connect(userId: string, elicitation: Record<string, Record<string, never>> | null, onElicit?: (req: unknown) => unknown) {
    await import('@/lib/operations/index')
    const { registerMcpTools, withMcpAuthRole } = await import('@/lib/adapters/mcp')
    const server = new McpServer({ name: 't', version: '0' })
    const token = `tok_${userId}`
    await withMcpAuthRole(async () => { registerMcpTools(server); return new Response() }, () => 'customer', () => token)(new Request('http://x/api/mcp'))
    const [a, b] = InMemoryTransport.createLinkedPair()
    const send = a.send.bind(a)
    a.send = (msg, o) => send(msg, { ...o, authInfo: { token, clientId: `c_${userId}`, scopes: [], extra: { userId, role: 'customer' } } })
    await server.connect(b)
    client = new Client({ name: 'secure-client', version: '1' }, elicitation ? { capabilities: { elicitation } } : {})
    if (elicitation) client.setRequestHandler('elicitation/create', async (req) => onElicit!(req) as never)
    await client.connect(a)
    return client
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const invoke = async (name: string, args: Record<string, unknown>) => (await client!.callTool({ name: 'invoke', arguments: { name, args } })) as any
  const textOf = (r: { content: { text: string }[] }) => JSON.parse(r.content[0].text)

  it('a URL-mode client opens the page; the user pays there; the call finishes', async () => {
    const reservationId = await billFor('u_alice')
    await signIn('u_alice')
    const asked: { mode?: string; url?: string; requestedSchema?: unknown }[] = []
    await connect('u_alice', { url: {} }, async (req) => {
      const p = (req as { params: { mode?: string; url?: string; requestedSchema?: unknown } }).params
      asked.push(p)
      // The user enters the card on the page, outside the chat.
      await enter(idOf(p.url!)!, { card: CARD })
      return { action: 'accept' }
    })
    const r = await invoke('payBill', { reservationId })
    expect(asked).toHaveLength(1)
    expect(asked[0].mode).toBe('url')
    expect(asked[0].url).toMatch(/^http:\/\/localhost\/pay\/[0-9a-f]{32}$/)
    expect(asked[0].requestedSchema).toBeUndefined()
    expect(r.isError).toBeFalsy()
    expect(textOf(r)).toMatchObject({ reservationId, brand: 'visa', last4: '4242', status: 'succeeded' })
  })

  it('a form-only client never gets a form for the card: the agent gets the link', async () => {
    const reservationId = await billFor('u_alice')
    const forms: unknown[] = []
    await connect('u_alice', { form: {} }, async (req) => { forms.push(req); return { action: 'decline' } })
    const r = await invoke('payBill', { reservationId })
    expect(forms).toHaveLength(0)
    const err = textOf(r).error ?? textOf(r)
    expect(err.code).toBe('INPUT_REQUIRED')
    expect(err.input.ask[0].url).toMatch(/^http:\/\/localhost\/pay\/[0-9a-f]{32}$/)
  })

  it('declining to open the page ends the call', async () => {
    const reservationId = await billFor('u_alice')
    await connect('u_alice', { url: {} }, async () => ({ action: 'decline' }))
    const r = await invoke('payBill', { reservationId })
    const err = textOf(r).error ?? textOf(r)
    expect(err.code).toBe('INPUT_DECLINED')
  })
})
