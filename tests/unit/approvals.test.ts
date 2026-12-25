// @vitest-environment node
// Elicitation in both modes (NavWebMcp 3.6.0): the client's declared modes, the
// "Are you sure?" form for cancel and delete, and approvals on the site's own
// page (URL elicitation) for money and access, with the token flow and its link
// as the fallback. The decision route's checks: the same user, once, in time,
// same origin.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import type { Role } from '@/lib/auth'

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))

let client: Client | undefined
const ENV = ['APP_BASE_URL', 'CONFIRMATION_SITE_WAIT_MS', 'CONFIRMATION_SITE_TTL_SECONDS', 'REQUIRE_CONFIRMATION_TOKEN']

beforeEach(async () => {
  jar.clear()
  delete process.env.REDIS_URL
  for (const k of ENV) delete process.env[k]
  process.env.CONFIRMATION_SITE_WAIT_MS = '200'
  process.env.APP_BASE_URL = 'http://localhost'
  const { resetMemoryApprovals } = await import('@navwebmcp/server')
  resetMemoryApprovals()
})
afterEach(async () => {
  await client?.close()
  client = undefined
  for (const k of ENV) delete process.env[k]
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Elicit = (req: any, round: number) => any | Promise<any>

async function connect(role: Role, userId: string, elicitation: Record<string, Record<string, never>> | null, onElicit?: Elicit) {
  await import('@/lib/operations/index')
  const { registerMcpTools, withMcpAuthRole } = await import('@/lib/adapters/mcp')
  const server = new McpServer({ name: 't', version: '0' })
  const token = `tok_${userId}`
  await withMcpAuthRole(async () => { registerMcpTools(server); return new Response() }, () => role, () => token)(new Request('http://x/api/mcp'))
  const [a, b] = InMemoryTransport.createLinkedPair()
  const send = a.send.bind(a)
  a.send = (msg, o) => send(msg, { ...o, authInfo: { token, clientId: `c_${userId}`, scopes: [], extra: { userId, role } } })
  await server.connect(b)
  client = new Client({ name: 'approvals-client', version: '1' }, elicitation ? { capabilities: { elicitation } } : {})
  let round = 0
  if (elicitation) client.setRequestHandler('elicitation/create', async (req) => onElicit!(req, round++))
  await client.connect(a)
  return client
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const invoke = async (name: string, args: Record<string, unknown>) => (await client!.callTool({ name: 'invoke', arguments: { name, args } })) as any
const textOf = (r: { content: { text: string }[] }) => JSON.parse(r.content[0].text)
const idOf = (url: string) => url.match(/\/approve\/([0-9a-f]{32})$/)?.[1]

async function signIn(userId: string) {
  const { createSession, newSessionId } = await import('@/lib/auth-tokens')
  const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
  jar.set(SESSION_COOKIE, createSession(getUserById(userId)!, newSessionId()))
}

async function decide(id: string, decision: 'approved' | 'declined', origin = 'http://localhost') {
  const { POST } = await import('@/app/api/approvals/[id]/route')
  const res = await POST(new Request(`http://localhost/api/approvals/${id}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ decision }),
  }), { params: Promise.resolve({ id }) })
  return { status: res.status, body: await res.json() }
}

async function bookFor(userId: string) {
  await import('@/lib/operations/index')
  const { execute } = await import('@navwebmcp/server')
  for (let i = 1; i < 30; i++) {
    const d = new Date(); d.setDate(d.getDate() + i)
    const date = d.toISOString().slice(0, 10)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = (await execute('searchAvailability', { date, partySize: 2 }, { userId, role: 'customer', token: '' })) as any
    for (const slot of s.data?.slots ?? []) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const r = (await execute('book', { date, time: slot.time, partySize: 2, name: 'Approver' }, { userId, role: 'customer', token: '' })) as any
      if (r.success) return r.data.reservation.id as string
    }
  }
  throw new Error('could not book')
}

const refund = { paymentId: 'pay_001', reason: 'Approval test', amount: 1 }

describe('elicitation modes (3.6.0)', { timeout: 20_000 }, () => {
  it('reads the modes a client declared; an empty object is form only', async () => {
    const { elicitationModes } = await import('@navwebmcp/server/mcp')
    expect(elicitationModes({})).toEqual({ form: false, url: false })
    expect(elicitationModes({ elicitation: {} })).toEqual({ form: true, url: false })
    expect(elicitationModes({ elicitation: { form: {} } })).toEqual({ form: true, url: false })
    expect(elicitationModes({ elicitation: { url: {} } })).toEqual({ form: false, url: true })
    expect(elicitationModes({ elicitation: { form: {}, url: {} } })).toEqual({ form: true, url: true })
  })

  it('describe_tool says who approves each confirmed write', async () => {
    await connect('admin', 'u_bob', null)
    const d = textOf(await client!.callTool({ name: 'describe_tool', arguments: { name: ['issueRefund', 'cancelReservation', 'revokeAgentClient', 'listReservations'] } }) as never)
    const by = Object.fromEntries((Array.isArray(d) ? d : d.tools ?? d.results ?? []).map((t: { name: string; approval?: string }) => [t.name, t.approval]))
    expect(by).toMatchObject({ issueRefund: 'site', cancelReservation: 'client', revokeAgentClient: 'site' })
    expect(by.listReservations).toBeUndefined()
  })
})

describe('cancel and delete: "Are you sure?" in the client', { timeout: 20_000 }, () => {
  it('a form client gets the question, and yes runs it', async () => {
    const id = await bookFor('u_alice')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const asked: any[] = []
    await connect('customer', 'u_alice', { form: {} }, (req) => { asked.push(req.params); return { action: 'accept', content: { approve: true } } })
    const r = await invoke('cancelReservation', { reservationId: id })
    expect(asked).toHaveLength(1)
    expect(asked[0].mode ?? 'form').toBe('form')
    expect(asked[0].message).toMatch(/^Are you sure\? [\s\S]*This can't be undone\.$/)
    expect(asked[0].requestedSchema.properties.approve).toMatchObject({ type: 'boolean', title: 'Yes, cancel reservation' })
    expect(r.isError).toBeFalsy()
  })

  it('no runs nothing: CONFIRMATION_DENIED', async () => {
    const id = await bookFor('u_alice')
    await connect('customer', 'u_alice', {}, () => ({ action: 'accept', content: { approve: false } }))
    const r = await invoke('cancelReservation', { reservationId: id })
    expect(r.isError).toBe(true)
    expect(textOf(r).code).toBe('CONFIRMATION_DENIED')
  })

  it('a client that only opens URLs gets the site approval instead, never a form', async () => {
    const id = await bookFor('u_alice')
    await signIn('u_alice')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const asked: any[] = []
    await connect('customer', 'u_alice', { url: {} }, async (req) => {
      asked.push(req.params)
      expect((await decide(idOf(req.params.url)!, 'approved')).status).toBe(200)
      return { action: 'accept' }
    })
    const r = await invoke('cancelReservation', { reservationId: id })
    expect(asked).toHaveLength(1)
    expect(asked[0].mode).toBe('url')
    expect(asked[0].requestedSchema).toBeUndefined()
    expect(r.isError).toBeFalsy()
  })
})

describe('money and access: approval on the site', { timeout: 20_000 }, () => {
  it('a URL client is sent to the page; a retry before the decision asks again; once approved it runs, audited user-site', async () => {
    await signIn('u_bob')
    const urls: string[] = []
    await connect('admin', 'u_bob', { form: {}, url: {} }, async (req, round) => {
      expect(req.params.mode).toBe('url')
      urls.push(req.params.url)
      // Round 0: the user agrees to open the page but hasn't decided yet.
      if (round === 1) expect((await decide(idOf(req.params.url)!, 'approved')).status).toBe(200)
      return { action: 'accept' }
    })
    const r = await invoke('issueRefund', refund)
    expect(urls).toHaveLength(2)
    expect(urls[0]).toBe(urls[1])
    expect(idOf(urls[0])).toBeTruthy()
    expect(urls[0]).not.toMatch(/bob|pay_001|refund/i)
    expect(r.isError).toBeFalsy()
    const { queryAudit } = await import('@/lib/audit')
    // 3.8.0: the page's route ran it once; the agent's retry got that outcome, as a replay.
    const ran = (await queryAudit({ action: 'issueRefund' })).events.filter((e: { approvedBy?: string }) => e.approvedBy === 'user-site')
    expect(ran).toHaveLength(1)
    expect(ran[0]).toMatchObject({ outcome: 'success', approvedBy: 'user-site' })
  })

  it('declined on the page: CONFIRMATION_DENIED, nothing runs', async () => {
    await signIn('u_bob')
    await connect('admin', 'u_bob', { url: {} }, async (req) => {
      await decide(idOf(req.params.url)!, 'declined')
      return { action: 'accept' }
    })
    const r = await invoke('issueRefund', refund)
    expect(textOf(r).code).toBe('CONFIRMATION_DENIED')
  })

  it('a batch of two site approvals: declining to open one page does not deny the other', async () => {
    await signIn('u_bob')
    const urls: string[] = []
    await connect('admin', 'u_bob', { url: {} }, async (req) => {
      const url = req.params.url as string
      if (!urls.includes(url)) urls.push(url)
      // The first page is opened and approved; the second is not opened.
      if (url === urls[0]) { await decide(idOf(url)!, 'approved'); return { action: 'accept' } }
      return { action: 'decline' }
    })
    const r = (await client!.callTool({ name: 'invoke', arguments: { calls: [
      { name: 'issueRefund', args: { ...refund, reason: 'First' } },
      { name: 'issueRefund', args: { ...refund, reason: 'Second' } },
    ] } })) as { content: { text: string }[] }
    const results = textOf(r).results as { success: boolean; error?: { code: string } }[]
    expect(urls).toHaveLength(2)
    expect(results[0].success).toBe(true)
    expect(results[1].error?.code).toBe('CONFIRMATION_DENIED')
  })

  it('the user won\'t open the page: CONFIRMATION_DENIED', async () => {
    await connect('admin', 'u_bob', { url: {} }, () => ({ action: 'cancel' }))
    const r = await invoke('issueRefund', refund)
    expect(textOf(r).code).toBe('CONFIRMATION_DENIED')
  })

  it('a form-only client gets no form for it: the token flow with the link; the token waits for the site', async () => {
    await signIn('u_bob')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const asked: any[] = []
    await connect('admin', 'u_bob', { form: {} }, (req) => { asked.push(req.params); return { action: 'accept', content: { approve: true } } })
    const first = textOf(await invoke('issueRefund', refund))
    expect(asked).toHaveLength(0)
    expect(first.code).toBe('CONFIRMATION_REQUIRED')
    const { token, approvalUrl } = first.confirmation
    expect(idOf(approvalUrl)).toBeTruthy()

    const early = textOf(await invoke('issueRefund', { ...refund, confirmationToken: token }))
    expect(early.code).toBe('CONFIRMATION_REQUIRED')
    expect(early.confirmation).toMatchObject({ token, approvalUrl })

    expect((await decide(idOf(approvalUrl)!, 'approved')).status).toBe(200)
    const after = await invoke('issueRefund', { ...refund, confirmationToken: token })
    expect(after.isError).toBeFalsy()
    // Once only (3.8.0: the page's route ran it; the token gets that outcome, every time).
    const again = await invoke('issueRefund', { ...refund, confirmationToken: token })
    expect(again.isError).toBeFalsy()
    expect(textOf(again)).toEqual(textOf(after))
  })

  it('an agent\'s confirm: true never approves it, even with REQUIRE_CONFIRMATION_TOKEN=false', async () => {
    process.env.REQUIRE_CONFIRMATION_TOKEN = 'false'
    await connect('admin', 'u_bob', null)
    const r = textOf(await invoke('issueRefund', { ...refund, confirm: true }))
    expect(r.code).toBe('CONFIRMATION_REQUIRED')
    expect(r.confirmation.approvalUrl).toMatch(/^http:\/\/localhost\/approve\//)
    // A client-approved write still trusts it, as before.
    const id = await bookFor('u_alice')
    await client!.close()
    await connect('customer', 'u_alice', null)
    expect((await invoke('cancelReservation', { reservationId: id, confirm: true })).isError).toBeFalsy()
  })

  it('a dry run gives the link too (review_action shows it)', async () => {
    await connect('admin', 'u_bob', null)
    const r = await invoke('issueRefund', { ...refund, dryRun: true })
    expect(r.structuredContent.confirmation.approvalUrl).toMatch(/^http:\/\/localhost\/approve\/[0-9a-f]{32}$/)
  })

  it('a person in the UI approves as before: no page', async () => {
    await import('@/lib/operations/index')
    await signIn('u_bob')
    const { POST } = await import('@/app/api/call/route')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await POST(new Request('http://localhost/api/call', { headers: { 'Content-Type': 'application/json', 'x-navwebmcp-channel': 'ui' }, method: 'POST', body: JSON.stringify({ name: 'issueRefund', params: { ...refund, confirm: true } }) }) as any)
    const r = await res.json()
    expect(r.success).toBe(true)
  })
})

describe('the decision route', { timeout: 20_000 }, () => {
  async function pending(): Promise<string> {
    await connect('admin', 'u_bob', null)
    return idOf(textOf(await invoke('issueRefund', refund)).confirmation.approvalUrl)!
  }

  it('refuses another user, a cross-origin post, the signed-out, and a second decision', async () => {
    const id = await pending()
    expect((await decide(id, 'approved')).status).toBe(401)
    await signIn('u_alice')
    expect((await decide(id, 'approved'))).toMatchObject({ status: 403, body: { error: 'OTHER_USER' } })
    await signIn('u_bob')
    expect((await decide(id, 'approved', 'https://evil.example')).status).toBe(403)
    expect((await decide(id, 'declined')).status).toBe(200)
    expect((await decide(id, 'approved'))).toMatchObject({ status: 409, body: { status: 'declined' } })
    expect((await decide('0'.repeat(32), 'approved')).status).toBe(404)
  })

  it('refuses an expired approval', async () => {
    process.env.CONFIRMATION_SITE_TTL_SECONDS = '1'
    const id = await pending()
    await signIn('u_bob')
    await new Promise((r) => setTimeout(r, 1100))
    expect((await decide(id, 'approved')).status).toBe(410)
  })
})

describe('form polish', { timeout: 20_000 }, () => {
  it('book\'s form: a date picker, and the user\'s own name pre-filled', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let form: any
    await connect('customer', 'u_alice', {}, (req) => { form = req.params; return { action: 'decline' } })
    const r = await invoke('book', {})
    expect(textOf(r).code).toBe('INPUT_DECLINED')
    expect(form.mode ?? 'form').toBe('form')
    expect(form.requestedSchema.properties.date).toMatchObject({ type: 'string', format: 'date' })
    const { getUserById } = await import('@/lib/auth')
    expect(form.requestedSchema.properties.name.default).toBe(getUserById('u_alice')!.displayName)
  })

  it('a multi-select of numbers or booleans gets them back as numbers or booleans; a list of anything else is not offered as a form', async () => {
    const { inputForm, coerce } = await import('@navwebmcp/server/mcp')
    const ask = (items: Record<string, unknown>) => inputForm({
      known: {}, later: [],
      ask: [{ field: 'sizes', prompt: 'Which sizes?', schema: { type: 'array', items }, options: [{ value: 1, label: 'One' }, { value: 2, label: 'Two' }] }],
    })
    const nums = ask({ type: 'integer' })!
    expect(nums.types.sizes).toBe('array:integer')
    expect(coerce(['1', '2'], nums.types.sizes)).toEqual([1, 2])
    expect(coerce(['true', 'false'], 'array:boolean')).toEqual([true, false])
    expect(coerce(['vip'], ask({ type: 'string' })!.types.sizes)).toEqual(['vip'])
    expect(ask({ type: 'object' })).toBeUndefined()
  })

  it('a list with choices is a multi-select', async () => {
    const { inputForm } = await import('@navwebmcp/server/mcp')
    const f = inputForm({
      known: {}, later: [],
      ask: [{ field: 'tags', prompt: 'Which tags?', schema: { type: 'array', items: { type: 'string' }, maxItems: 2 }, options: [{ value: 'vip', label: 'VIP' }, { value: 'window', label: 'Window seat' }] }],
    })
    expect(f!.schema.properties.tags).toEqual({
      type: 'array', title: 'Which tags?', maxItems: 2,
      items: { anyOf: [{ const: 'vip', title: 'VIP' }, { const: 'window', title: 'Window seat' }] },
    })
  })
})

// 3.8.0: the server runs the approved write itself and announces it; the agent
// needs no token, and a retry with one gets the same outcome.
describe('approved on the site: the server runs it, action.completed tells the agent', { timeout: 20_000 }, () => {
  async function actionEvents(userId: string, clientId: string, since: number) {
    await import('@/lib/events')
    const { eventLog } = await import('@navwebmcp/server')
    const { visible } = await import('@/lib/events/poll')
    const { EVENT_TYPE_BY_NAME } = await import('@/lib/events/types')
    const type = EVENT_TYPE_BY_NAME.get('action.completed')!
    const entries = await eventLog().read('action.completed', '0-0', since, 500)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return entries.map((e) => e.event).filter((e) => visible(type, { userId, role: 'admin', clientId }, e.owner, e.audience)) as { data: Record<string, any> }[]
  }
  const refundsOf = async (reason: string) => {
    const { financeAdjustments } = await import('@/lib/seed')
    return [...financeAdjustments().values()].filter((a) => a.type === 'refund' && a.reason === reason)
  }

  it('approve: it runs once, as the agent; the event carries the result; the token replays it', async () => {
    const since = Date.now()
    const mine = { ...refund, reason: `Deferred ${since}` }
    await signIn('u_bob')
    await connect('admin', 'u_bob', null)
    const first = textOf(await invoke('issueRefund', mine))
    expect(first.code).toBe('CONFIRMATION_REQUIRED')
    const { actionId, approvalUrl, token } = first.confirmation
    expect(actionId).toBe(idOf(approvalUrl))

    const page = await decide(actionId, 'approved')
    expect(page.body).toMatchObject({ ok: true, status: 'approved', outcome: { status: 'succeeded' } })
    expect(await refundsOf(mine.reason)).toHaveLength(1)

    const ev = await actionEvents('u_bob', 'c_u_bob', since)
    expect(ev).toHaveLength(1)
    expect(ev[0].data).toMatchObject({ actionId, kind: 'approval', operation: 'issueRefund', status: 'succeeded', clientId: 'c_u_bob' })
    expect(ev[0].data.result).toBeTruthy()
    expect(await actionEvents('u_bob', 'c_someone_else', since)).toHaveLength(0)

    const { queryAudit } = await import('@/lib/audit')
    const ran = (await queryAudit({ action: 'issueRefund' })).events.filter((e: { approvedBy?: string; actor?: { type?: string } }) => e.approvedBy === 'user-site')
    expect(ran[0]).toMatchObject({ outcome: 'success', approvedBy: 'user-site' })

    // Without events, the old way still works, and never refunds twice.
    const retry = await invoke('issueRefund', { ...mine, confirmationToken: token })
    expect(retry.isError).toBeFalsy()
    expect(textOf(retry)).toEqual(ev[0].data.result)
    expect(await refundsOf(mine.reason)).toHaveLength(1)
  })

  it('decline: nothing runs; the event says declined', async () => {
    const since = Date.now()
    const mine = { ...refund, reason: `Declined ${since}` }
    await signIn('u_bob')
    await connect('admin', 'u_bob', null)
    const { actionId } = textOf(await invoke('issueRefund', mine)).confirmation
    expect((await decide(actionId, 'declined')).body).toMatchObject({ ok: true, status: 'declined' })
    const ev = await actionEvents('u_bob', 'c_u_bob', since)
    expect(ev.map((e) => e.data)).toEqual([expect.objectContaining({ actionId, status: 'declined' })])
    expect(await refundsOf(mine.reason)).toHaveLength(0)
  })

  it('a dry run records no call: approving its link runs nothing', async () => {
    await signIn('u_bob')
    await connect('admin', 'u_bob', null)
    const mine = { ...refund, reason: `DryRun ${Date.now()}` }
    const r = await invoke('issueRefund', { ...mine, dryRun: true })
    expect(r.structuredContent.confirmation.actionId).toBeUndefined()
    const page = await decide(idOf(r.structuredContent.confirmation.approvalUrl)!, 'approved')
    expect(page.body.outcome).toBeUndefined()
    expect(await refundsOf(mine.reason)).toHaveLength(0)
  })
})
