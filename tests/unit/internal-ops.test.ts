// @vitest-environment node
// Public and internal operations (NavWebMcp 3.9.0): an op with visibility
// "internal" never shows on, or runs from, a public surface (tools/list,
// explore, search, describe_tool, getCapabilities and its capabilityHash,
// load_tools, invoke, WebMCP, /api/call). Another service with a service
// token that lists it can discover and call it, unmetered, but never one only
// a person can complete; a composite can still run one it declares in `uses`
// for its caller. Nothing names an internal op to a caller who can't reach it.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import { adminCtx, customerCtx } from '@/tests/helpers'
import type { OperationContext } from '@navwebmcp/server'

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))

beforeEach(() => {
  jar.clear()
  delete process.env.REDIS_URL
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

/** What compositeFail's handler saw from its internal step (it is raw). */
const seen: { failure?: Any } = {}

/** The server registry, plus fixtures: internal ops, and public composites
 *  that run them through makeDispatch (declared in `uses`, or not). */
async function setup() {
  await import('@/lib/operations/server')
  const s = await import('@navwebmcp/server')
  const { z } = await import('zod')
  if (!s.getOpByName().has('internalEcho')) {
    const all: ('customer' | 'support' | 'admin')[] = ['customer', 'support', 'admin']
    const Echo = { echo: z.string(), caller: z.string() }
    s.registerOperations(
      s.defineOperation({
        name: 'internalEcho', title: 'Internal echo', description: 'Echoes, for other services.',
        permission: 'read', roles: all, visibility: 'internal',
        inputSchema: { text: z.string() }, outputSchema: Echo,
        handler: async ({ text }, ctx) => s.ok({ echo: text, caller: ctx.userId }),
      }),
      s.defineOperation({
        name: 'internalAdmin', title: 'Internal admin', description: 'Admins only.',
        permission: 'read', roles: ['admin'], visibility: 'internal',
        inputSchema: {}, outputSchema: { ran: z.boolean() },
        handler: async () => s.ok({ ran: true }),
      }),
      s.defineOperation({
        name: 'internalFail', title: 'Internal fail', description: 'Takes a number.',
        permission: 'read', roles: all, visibility: 'internal',
        inputSchema: { n: z.number() }, outputSchema: { n: z.number() },
        handler: async ({ n }) => s.ok({ n }),
      }),
      s.defineOperation({
        name: 'compositeEcho', title: 'Composite echo', description: 'Runs internalEcho.',
        permission: 'read', roles: all, uses: ['internalEcho'],
        inputSchema: { text: z.string() }, outputSchema: Echo,
        handler: async ({ text }, ctx) => s.makeDispatch(ctx)('internalEcho', { text }) as Any,
      }),
      s.defineOperation({
        name: 'compositeAdmin', title: 'Composite admin', description: 'Runs internalAdmin.',
        permission: 'read', roles: all, uses: ['internalAdmin'],
        inputSchema: {}, outputSchema: { ran: z.boolean() },
        handler: async (_i, ctx) => s.makeDispatch(ctx)('internalAdmin', {}) as Any,
      }),
      s.defineOperation({
        name: 'compositeNoUses', title: 'Composite without uses', description: 'Runs internalEcho undeclared.',
        permission: 'read', roles: all,
        inputSchema: {}, outputSchema: Echo,
        handler: async (_i, ctx) => s.makeDispatch(ctx)('internalEcho', { text: 'x' }) as Any,
      }),
      s.defineOperation({
        name: 'runByName', title: 'Run by name', description: 'Dispatches a caller-given name, without dispatchesOps.',
        permission: 'read', roles: all, openOutput: true,
        inputSchema: { name: z.string() }, outputSchema: {},
        handler: async ({ name }, ctx) => s.makeDispatch(ctx)(name, {}) as Any,
      }),
      s.defineOperation({
        name: 'compositeFail', title: 'Composite fail', description: 'Its internal step fails.',
        permission: 'read', roles: all, uses: ['internalFail'],
        inputSchema: {}, outputSchema: { n: z.number() },
        handler: async (_i, ctx) => {
          const r = await s.makeDispatch(ctx)('internalFail', { n: 'not a number' })
          seen.failure = r
          return r as Any
        },
      }),
      s.defineOperation({
        name: 'compositeTwoSteps', title: 'Two steps', description: 'An internal step, then a public one.',
        permission: 'read', roles: all, uses: ['internalEcho'], openOutput: true,
        inputSchema: {}, outputSchema: {},
        handler: async (_i, ctx) => {
          const a = await s.makeDispatch(ctx)('internalEcho', { text: 'a' }) as Any
          const b = await s.makeDispatch(ctx)('getWaitTime', { partySize: 2 }) as Any
          return s.ok({ internal: a.success, public: b.success ? 'ok' : b.error.code }) as Any
        },
      }),
      s.defineOperation({
        name: 'compositeCancel', title: 'Composite cancel', description: 'Cancels, confirmed.',
        permission: 'write', roles: all, openOutput: true,
        inputSchema: { reservationId: z.string() }, outputSchema: {},
        handler: async ({ reservationId }, ctx) => s.makeDispatch(ctx)('cancelAnyReservation', { reservationId, confirm: true }) as Any,
      }),
    )
  }
  return s
}

const MISSING = (name: string) => `No operation named '${name}'.`

describe('defineOperation', () => {
  it('refuses an internal op that would need a person or a page', async () => {
    const s = await import('@navwebmcp/server')
    const { z } = await import('zod')
    const base: Any = { title: 't', description: 'd', permission: 'write' as const, roles: ['admin'], visibility: 'internal' as const, inputSchema: {}, outputSchema: { x: z.boolean() }, handler: async () => s.ok({ x: true }) }
    expect(() => s.defineOperation({ ...base, name: 'a', requiresConfirmation: true })).toThrow(/internal.*requiresConfirmation/)
    expect(() => s.defineOperation({ ...base, name: 'b', alwaysOn: true })).toThrow(/alwaysOn/)
    expect(() => s.defineOperation({ ...base, name: 'c', runsInPage: true })).toThrow(/runsInPage/)
    expect(() => s.defineOperation({ ...base, name: 'd' })).not.toThrow()
  })

  it('refuses uses on an op that dispatches for its caller', async () => {
    const s = await import('@navwebmcp/server')
    const { z } = await import('zod')
    expect(() => s.defineOperation({
      name: 'x', title: 't', description: 'd', permission: 'read', roles: ['admin'], dispatchesOps: true, uses: ['y'],
      inputSchema: {}, outputSchema: { x: z.boolean() }, handler: async () => s.ok({ x: true }),
    } as Any)).toThrow(/dispatchesOps.*uses/)
  })

  it('the server registry has getStoreStats as its one demo internal op; the browser registry has none', async () => {
    await import('@/lib/operations/index')
    const browser = await import('@navwebmcp/server')
    expect(browser.registry.filter((o) => o.visibility === 'internal')).toEqual([])
    const { INTERNAL_OPERATIONS } = await import('@/lib/operations/server')
    expect(INTERNAL_OPERATIONS.map((o) => o.name)).toEqual(['getStoreStats'])
    expect(browser.registry.filter((o) => o.visibility === 'internal').map((o) => o.name)).toEqual(['getStoreStats'])
  })

  it('every uses entry names a registered internal op', async () => {
    const s = await import('@navwebmcp/server')
    await import('@/lib/operations/server')
    for (const op of s.registry) {
      for (const u of op.uses ?? []) expect(s.getOpByName().get(u)?.visibility, `${op.name} uses ${u}`).toBe('internal')
    }
  })
})

describe('hidden from every public discovery surface', () => {
  it('getCapabilities and capabilityHash: as if the op did not exist', async () => {
    const s = await setup()
    const r = await s.execute('getCapabilities', {}, adminCtx) as Any
    const names = r.data.tools.map((t: Any) => t.name)
    expect(names).toContain('compositeEcho')
    for (const n of ['getStoreStats', 'internalEcho', 'internalAdmin']) expect(names).not.toContain(n)
    const publicOnly = s.registry.filter((o) => o.visibility !== 'internal')
    expect(r.data.capabilityHash).toBe(s.capabilityManifest('admin', publicOnly).capabilityHash)
  })

  it('explore, search (query and pattern) never name it', async () => {
    const s = await setup()
    for (const [op, args] of [
      ['explore', {}], ['explore', { path: 'admin' }], ['explore', { path: '*' }],
      ['search', { query: 'store stats record counts' }], ['search', { pattern: '**/*Store*' }],
    ] as const) {
      const r = await s.execute(op, args as Any, adminCtx)
      expect(r.success, `${op} ${JSON.stringify(args)}`).toBe(true)
      expect(JSON.stringify(r), `${op} ${JSON.stringify(args)}`).not.toContain('getStoreStats')
    }
  })

  it('describe_tool and load_tools answer it as a missing name', async () => {
    const s = await setup()
    const d = await s.execute('describe_tool', { name: 'getStoreStats' }, adminCtx) as Any
    expect(d.data).toMatchObject({ error: 'UNKNOWN_TOOL', message: MISSING('getStoreStats') })
    const l = await s.execute('load_tools', { names: ['getStoreStats'] }, adminCtx) as Any
    expect(l.data.results[0]).toMatchObject({ status: 'UNKNOWN_TOOL', message: MISSING('getStoreStats') })
    expect(s.getLoaded(adminCtx.token).has('getStoreStats')).toBe(false)
  })

  it('suggestions never point at it', async () => {
    const s = await setup()
    const r = await s.execute('getStoreStat', {}, adminCtx) as Any
    expect(r.error.code).toBe('UNKNOWN_TOOL')
    expect(r.error.suggestions ?? []).not.toContain('getStoreStats')
  })

  it('principalRefusal keeps its 3.8 meaning; canAccess adds visibility', async () => {
    const s = await setup()
    const op = s.getOpByName().get('getStoreStats')!
    expect(s.principalRefusal('admin', op)).toBeNull()
    expect(s.canAccess('admin', op)).toBe(false)
    expect(s.hiddenFrom('admin', op)).toBe(true)
  })

  it("an agent token's scope can't name it", async () => {
    const s = await setup()
    const problems = s.checkScope({ operations: ['getStoreStats'] }, 'admin', s.registry, [])
    expect(problems).toEqual([{ path: 'scope.operations.0', message: "No operation 'getStoreStats'." }])
  })
})

describe('never runs from a public call', () => {
  const agent = (base: OperationContext, channel: 'mcp' | 'webmcp' | 'ui'): OperationContext => ({
    ...base,
    actor: channel === 'ui'
      ? { type: 'human', userId: base.userId, role: base.role, assurance: 'asserted' }
      : { type: 'agent', userId: base.userId, role: base.role, assurance: channel === 'mcp' ? 'verified' : 'asserted', agent: { clientId: 'c_x' } },
    meta: { requestId: 'r1', channel },
  })

  it('UNKNOWN_TOOL at the top level, on every channel, with the same message as a missing name', async () => {
    const s = await setup()
    for (const ctx of [adminCtx, agent(adminCtx, 'mcp'), agent(adminCtx, 'webmcp'), agent(adminCtx, 'ui')]) {
      const d = await s.executeDetailed('getStoreStats', {}, ctx)
      expect(d.stage).toBe('lookup')
      expect((d.result as Any).error).toMatchObject({ code: 'UNKNOWN_TOOL', message: MISSING('getStoreStats') })
    }
  })

  it('invoke (single and batch) is held to the same: it calls for its caller', async () => {
    const s = await setup()
    const one = await s.execute('invoke', { name: 'getStoreStats', args: {} }, adminCtx) as Any
    expect(one.error.code).toBe('UNKNOWN_TOOL')
    const batch = await s.execute('invoke', { calls: [{ name: 'getWaitTime', args: { partySize: 2 } }, { name: 'internalEcho', args: { text: 'x' } }] }, adminCtx) as Any
    expect(batch.data.results[0].success).toBe(true)
    expect(batch.data.results[1].error.code).toBe('UNKNOWN_TOOL')
  })

  it('is not charged as itself: credits admit it as an unknown name', async () => {
    const s = await setup()
    const admit = vi.fn(async () => ({ admitted: true as const, credits: undefined as Any, finish: async () => null }))
    s.installCredits({ admit, peek: async () => null } as Any)
    await s.execute('getStoreStats', {}, adminCtx)
    expect((admit.mock.calls[0] as Any)[0]).toMatchObject({ operation: 'getStoreStats', op: undefined })
  })
})

describe('a composite runs the internal ops it declares in uses, for its caller', () => {
  it('through makeDispatch, and through invoke → composite', async () => {
    const s = await setup()
    const r = await s.execute('compositeEcho', { text: 'hi' }, customerCtx) as Any
    expect(r).toMatchObject({ success: true, data: { echo: 'hi', caller: 'u_alice' } })
    const viaInvoke = await s.execute('invoke', { name: 'compositeEcho', args: { text: 'hi' } }, customerCtx) as Any
    expect(viaInvoke).toMatchObject({ success: true, data: { echo: 'hi' } })
  })

  it("the internal op's roles still apply to the user", async () => {
    const s = await setup()
    const r = await s.execute('compositeAdmin', {}, customerCtx) as Any
    // FORBIDDEN, without naming the internal step (it is masked).
    expect(r.error).toMatchObject({ code: 'FORBIDDEN', message: "A step inside 'compositeAdmin' failed (FORBIDDEN)." })
    expect((await s.execute('compositeAdmin', {}, adminCtx) as Any).data).toEqual({ ran: true })
  })

  it('an undeclared internal op, or one reached by a caller-given name, is UNKNOWN_TOOL', async () => {
    const s = await setup()
    // The step got UNKNOWN_TOOL; the caller sees that without the step's name.
    expect((await s.execute('compositeNoUses', {}, adminCtx) as Any).error.message).toBe("A step inside 'compositeNoUses' failed (UNKNOWN_TOOL).")
    // A name the caller gave answers exactly like a made-up one.
    const made = await s.execute('runByName', { name: 'noSuchOpZz' }, adminCtx) as Any
    const hidden = await s.execute('runByName', { name: 'getStoreStats' }, adminCtx) as Any
    expect(hidden.error.message.replace('getStoreStats', '?')).toBe(made.error.message.replace('noSuchOpZz', '?'))
    expect((await s.execute('runByName', { name: 'getStoreStats' }, adminCtx) as Any).error.code).toBe('UNKNOWN_TOOL')
    expect((await s.execute('runByName', { name: 'getWaitTime' }, adminCtx) as Any).error?.code).not.toBe('UNKNOWN_TOOL')
  })

  it("an internal step's error reaches the caller masked; the composite and the audit trail see it raw", async () => {
    const s = await setup()
    const audit: Any[] = []
    s.installAuditRecorder((async (c: Any) => { audit.push(c) }) as Any)
    const direct = await s.execute('compositeFail', {}, customerCtx) as Any
    expect(seen.failure.error.code).toBe('INVALID_INPUT')
    expect(JSON.stringify(seen.failure)).toContain('internalFail')
    expect(direct.error).toMatchObject({ code: 'HANDLER_ERROR', message: "A step inside 'compositeFail' failed (INVALID_INPUT)." })
    expect(JSON.stringify(direct)).not.toContain('internalFail')
    const viaInvoke = await s.execute('invoke', { calls: [{ name: 'compositeFail', args: {} }] }, customerCtx) as Any
    expect(viaInvoke.data.results[0].error.code).toBe('HANDLER_ERROR')
    expect(JSON.stringify(viaInvoke)).not.toContain('internalFail')
    const rawTop = audit.find((c) => c.operation === 'compositeFail')
    expect(rawTop.output.code).toBe('INVALID_INPUT')
  })

  it('a batch schedules a hidden op exactly like an unknown name', async () => {
    const s = await setup()
    const order = async (hidden: string) => {
      const seenOps: string[] = []
      s.installAuditRecorder((async (c: Any) => { seenOps.push(c.operation) }) as Any)
      await s.execute('invoke', { calls: [{ name: hidden, args: {} }, { name: 'getWaitTime', args: { partySize: 2 } }] }, adminCtx)
      return seenOps.filter((n) => n !== 'invoke').map((n) => (n === hidden ? 'X' : n))
    }
    expect(await order('getStoreStats')).toEqual(await order('noSuchOpAtAll'))
  })
})

describe('another service, with a service identity', () => {
  const MONITOR = { id: 'monitor', operations: ['getStoreStats', 'internalEcho'] }

  it('calls what its identity lists, internal or public, and nothing else', async () => {
    const s = await setup()
    const ctx = s.serviceContext(MONITOR, 'svc.test')
    expect((await s.execute('getStoreStats', {}, ctx) as Any).data.reservations.total).toBeGreaterThan(0)
    expect(await s.execute('internalEcho', { text: 'x' }, ctx)).toMatchObject({ success: true, data: { caller: 'service:monitor' } })
    const unlisted = await s.executeDetailed('internalAdmin', {}, ctx)
    expect(unlisted.stage).toBe('lookup')
    expect((unlisted.result as Any).error.code).toBe('UNKNOWN_TOOL')
    const pub = await s.executeDetailed('getWaitTime', { partySize: 2 }, ctx)
    expect(pub.stage).toBe('rbac')
    expect((pub.result as Any).error).toMatchObject({ code: 'FORBIDDEN', message: "Service 'monitor' is not permitted to call 'getWaitTime'." })
    // invoke dispatches for it, held to the same list.
    expect(await s.execute('invoke', { name: 'getStoreStats', args: {} }, ctx)).toMatchObject({ success: true })
    expect((await s.execute('invoke', { name: 'internalAdmin', args: {} }, ctx) as Any).error.code).toBe('UNKNOWN_TOOL')
  })

  it('discovers exactly those with the always-on tools', async () => {
    const s = await setup()
    const ctx = s.serviceContext(MONITOR, 'svc.test')
    const caps = await s.execute('getCapabilities', {}, ctx) as Any
    const names = caps.data.tools.map((t: Any) => t.name)
    expect(names).toEqual(expect.arrayContaining(['getStoreStats', 'internalEcho', 'describe_tool']))
    expect(names).not.toContain('internalAdmin')
    expect(names).not.toContain('getWaitTime')
    const admin = await s.execute('getCapabilities', {}, adminCtx) as Any
    expect(caps.data.capabilityHash).not.toBe(admin.data.capabilityHash)
    const d = await s.execute('describe_tool', { name: 'getStoreStats' }, ctx) as Any
    expect(d.data).toMatchObject({ name: 'getStoreStats', permission: 'read' })
    expect(d.data.error).toBeUndefined()
    const found = await s.execute('search', { query: 'store stats record counts' }, ctx)
    expect(JSON.stringify(found)).toContain('getStoreStats')
  })

  it("a listed composite's steps: what it uses runs, an unlisted public step doesn't", async () => {
    const s = await setup()
    const ctx = s.serviceContext({ id: 'billing', operations: ['compositeEcho', 'compositeTwoSteps'] }, 'svc.test')
    expect(await s.execute('compositeEcho', { text: 'y' }, ctx)).toMatchObject({ success: true, data: { echo: 'y', caller: 'service:billing' } })
    expect((await s.execute('internalEcho', { text: 'y' }, ctx) as Any).error.code).toBe('UNKNOWN_TOOL')
    expect((await s.execute('compositeTwoSteps', {}, ctx) as Any).data).toEqual({ internal: true, public: 'FORBIDDEN' })
    const listed = s.serviceContext({ id: 'billing', operations: ['compositeTwoSteps', 'getWaitTime'] }, 'svc.test')
    expect((await s.execute('compositeTwoSteps', {}, listed) as Any).data).toEqual({ internal: true, public: 'ok' })
  })

  it('without an owner, never calls an op only a person can complete, even when listed, nested, or as a dryRun', async () => {
    const s = await setup()
    const ctx = s.serviceContext({ id: 'ops', operations: ['cancelAnyReservation', 'compositeCancel', 'getReservation'] }, 'svc.test')
    const direct = await s.executeDetailed('cancelAnyReservation', { reservationId: 'res_001', confirm: true }, ctx)
    expect(direct.stage).toBe('rbac')
    expect((direct.result as Any).error).toMatchObject({ code: 'FORBIDDEN', message: "'cancelAnyReservation' needs a person's approval, and service 'ops' has no owner to approve it." })
    const dry = await s.execute('cancelAnyReservation', { reservationId: 'res_001', dryRun: true }, ctx) as Any
    expect(dry.error.code).toBe('FORBIDDEN')
    expect(dry.error.confirmation).toBeUndefined()
    const nested = await s.execute('compositeCancel', { reservationId: 'res_001' }, ctx) as Any
    expect(nested.error.code).toBe('FORBIDDEN')
    const caps = await s.execute('getCapabilities', {}, ctx) as Any
    expect(caps.data.tools.map((t: Any) => t.name)).not.toContain('cancelAnyReservation')
    expect(s.needsPerson(s.getOpByName().get('cancelAnyReservation')!)).toBe(true)
    const { store } = await import('@/lib/store')
    expect(store.snapshot().reservations.find((x) => x.id === 'res_001')?.status).toBe('checked-in')
  })

  it('getContext says it is a service; the hourly limit holds', async () => {
    const s = await setup()
    const ctx = s.serviceContext({ ...MONITOR, maxCallsPerHour: 2 }, 'svc.test')
    expect((await s.execute('getContext', {}, ctx) as Any).data).toMatchObject({ service: { id: 'monitor' }, user: null })
    await s.execute('getStoreStats', {}, ctx)
    const third = await s.executeDetailed('getStoreStats', {}, ctx)
    expect(third.stage).toBe('rate')
    expect((third.result as Any).error.code).toBe('RATE_LIMITED')
  })

  it("isn't metered, and is audited as the service on the service channel", async () => {
    const s = await setup()
    const admit = vi.fn(async () => ({ admitted: true as const, credits: undefined as Any, finish: async () => null }))
    s.installCredits({ admit, peek: async () => null } as Any)
    const audit = vi.fn(async () => undefined)
    s.installAuditRecorder(audit as Any)
    await s.execute('getStoreStats', {}, s.serviceContext(MONITOR, 'svc.test'))
    expect(admit).not.toHaveBeenCalled()
    expect((audit.mock.calls[0] as Any)[0]).toMatchObject({
      operation: 'getStoreStats', success: true,
      actor: { type: 'system', userId: 'service:monitor', assurance: 'verified', service: { id: 'monitor' } },
      meta: { channel: 'service' },
    })
    await s.execute('getWaitTime', { partySize: 2 }, customerCtx)
    expect(admit).toHaveBeenCalledTimes(1)
  })
})

describe('MCP tools/list', () => {
  let client: Client | undefined
  afterEach(async () => { await client?.close(); client = undefined })

  it('never lists it, even when an admin loads it', async () => {
    await setup()
    const { registerMcpTools, withMcpAuthRole } = await import('@/lib/adapters/mcp')
    const { addLoaded } = await import('@navwebmcp/server')
    addLoaded('tok_mcp', ['getStoreStats', 'getWaitTime', 'internalEcho'])
    const server = new McpServer({ name: 'test', version: '0.0.0' })
    await withMcpAuthRole(async () => { registerMcpTools(server); return new Response() }, () => 'admin', () => 'tok_mcp')(
      new Request('http://localhost/api/mcp')
    )
    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    await server.connect(serverT)
    client = new Client({ name: 'test-client', version: '0.0.0' })
    await client.connect(clientT)
    const names = (await client.listTools()).tools.map((t) => t.name)
    expect(names).toContain('getWaitTime')
    expect(names).not.toContain('getStoreStats')
    expect(names).not.toContain('internalEcho')
  })
})

describe('service tokens', () => {
  it('round-trip, sorted and de-duplicated, with an expiry', async () => {
    const { issueServiceToken, claimsForServiceToken } = await import('@/lib/auth-tokens')
    const t = issueServiceToken('monitor', ['getStoreStats', 'getOccupancy', 'getStoreStats'], 600)
    expect(t.startsWith('svc.')).toBe(true)
    const c = claimsForServiceToken(t)!
    expect(c).toMatchObject({ id: 'monitor', operations: ['getOccupancy', 'getStoreStats'] })
    expect(c.exp - Date.now()).toBeLessThanOrEqual(600_000)
    expect(claimsForServiceToken(t, Date.now() + 601_000)).toBeNull()
  })

  it('refuse tampering, and are never an agent token or vice versa', async () => {
    const { issueServiceToken, claimsForServiceToken, claimsForToken, issueToken } = await import('@/lib/auth-tokens')
    const { getUserById } = await import('@/lib/auth')
    const t = issueServiceToken('monitor', ['getStoreStats'])
    const [prefix, payload, sig] = t.split('.')
    const forged = Buffer.from(Buffer.from(payload, 'base64url').toString().replace('getStoreStats', 'issueRefund')).toString('base64url')
    expect(claimsForServiceToken(`${prefix}.${forged}.${sig}`)).toBeNull()
    expect(claimsForToken(t)).toBeNull()
    expect(claimsForServiceToken(issueToken(getUserById('u_bob')!))).toBeNull()
    expect(() => issueServiceToken('Bad Id', ['getStoreStats'])).toThrow()
    expect(() => issueServiceToken('monitor', [])).toThrow()
  })
})

describe('HTTP', () => {
  async function serviceCall(body: unknown, token?: string) {
    const { POST } = await import('@/app/api/service/call/route')
    return POST(new Request('http://localhost/api/service/call', {
      method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    }) as Any)
  }

  async function signIn(userId: string) {
    const { createSession, newSessionId } = await import('@/lib/auth-tokens')
    const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
    jar.set(SESSION_COOKIE, createSession(getUserById(userId)!, newSessionId()))
  }

  it('/api/service/call: 401 without a valid service token, then the listed ops', async () => {
    const { issueServiceToken, issueToken } = await import('@/lib/auth-tokens')
    const { getUserById } = await import('@/lib/auth')
    expect((await serviceCall({ name: 'getStoreStats' })).status).toBe(401)
    expect((await serviceCall({ name: 'getStoreStats' }, issueToken(getUserById('u_bob')!))).status).toBe(401)
    const token = issueServiceToken('monitor', ['getStoreStats'])
    const ok = await serviceCall({ name: 'getStoreStats', params: {} }, token)
    expect(ok.status).toBe(200)
    expect((await ok.json()).data.tables.total).toBeGreaterThan(0)
    expect((await serviceCall({ name: 'getWaitTime', params: { partySize: 2 } }, token)).status).toBe(403)
    const caps = await (await serviceCall({ name: 'getCapabilities', params: {} }, token)).json()
    expect(caps.data.tools.map((t: Any) => t.name)).toContain('getStoreStats')
  })

  it('/api/call: an admin session gets 404 UNKNOWN_TOOL for it', async () => {
    await signIn('u_bob')
    const { POST } = await import('@/app/api/call/route')
    for (const channel of ['ui', 'webmcp']) {
      const res = await POST(new Request('http://localhost/api/call', {
        method: 'POST', body: JSON.stringify({ name: 'getStoreStats', params: {} }), headers: { 'Content-Type': 'application/json', 'x-navwebmcp-channel': channel },
      }) as Any)
      expect(res.status).toBe(404)
      expect((await res.json()).error).toMatchObject({ code: 'UNKNOWN_TOOL', message: MISSING('getStoreStats') })
    }
  })

  it('/api/admin/service-tokens: admins mint for registered ops only', async () => {
    const route = await import('@/app/api/admin/service-tokens/route')
    const mint = (body: unknown) => route.POST(new Request('http://localhost/api/admin/service-tokens', { headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' }, method: 'POST', body: JSON.stringify(body) }) as Any)
    await signIn('u_alice')
    expect((await mint({ id: 'monitor', operations: ['getStoreStats'] })).status).toBe(403)
    await signIn('u_bob')
    expect((await mint({ id: 'monitor', operations: ['noSuchOp'] })).status).toBe(400)
    const res = await mint({ id: 'monitor', operations: ['getStoreStats'], expiresInS: 900 })
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data).toMatchObject({ service: 'monitor', operations: ['getStoreStats'] })
    expect((await serviceCall({ name: 'getStoreStats', params: {} }, data.token)).status).toBe(200)
  })
})

describe('nothing names an internal op to people and agents who cannot reach it', () => {
  it("the activity feed: a non-admin sees an internal call only as 'internal', even their own", async () => {
    const s = await setup()
    const { auditLog, scopeFeed } = await import('@/lib/auditlog')
    await s.execute('getStoreStats', {}, s.serviceContext({ id: 'monitor', operations: ['getStoreStats'] }, 'svc.t'))
    await s.execute('compositeEcho', { text: 'hi' }, customerCtx)
    const entries = auditLog.getEntries()
    const customer = scopeFeed(entries, { id: 'u_alice', role: 'customer' })
    const text = JSON.stringify(customer)
    expect(text).not.toContain('getStoreStats')
    expect(text).not.toContain('internalEcho')
    expect(customer.filter((e) => e.operation === 'internal').length).toBe(2)
    expect(customer.find((e) => e.operation === 'compositeEcho')?.redacted).toBeUndefined()
    const admin = JSON.stringify(scopeFeed(entries, { id: 'u_bob', role: 'admin' }))
    expect(admin).toContain('getStoreStats')
    expect(admin).toContain('internalEcho')
  })

  it("admin audit tools: an admin's agent never sees internal or service calls; the admin in the app does", async () => {
    const s = await setup()
    await import('@/lib/audit')
    await import('@/lib/telemetry')
    await import('@/lib/management/service')
    await s.execute('getStoreStats', {}, s.serviceContext({ id: 'monitor', operations: ['getStoreStats'] }, 'svc.t'))
    await s.execute('compositeEcho', { text: 'hi' }, customerCtx)
    const adminAgent: OperationContext = { ...adminCtx, actor: { type: 'agent', userId: 'u_bob', role: 'admin', assurance: 'verified', agent: { clientId: 'c_admin' } } }
    const adminHuman: OperationContext = { ...adminCtx, actor: { type: 'human', userId: 'u_bob', role: 'admin', assurance: 'verified' } }
    const asAgent = await s.execute('queryAudit', {}, adminAgent) as Any
    expect(asAgent.success).toBe(true)
    const agentText = JSON.stringify(asAgent.data)
    for (const n of ['getStoreStats', 'internalEcho', '"service"', 'service:monitor']) expect(agentText).not.toContain(n)
    expect(agentText).toContain('compositeEcho')
    const asHuman = await s.execute('queryAudit', {}, adminHuman) as Any
    expect(JSON.stringify(asHuman.data)).toContain('getStoreStats')
    const usage = await s.execute('getUsageMetrics', {}, adminAgent) as Any
    expect(usage.success).toBe(true)
    expect(usage.data.operations.map((o: Any) => o.operation)).not.toContain('getStoreStats')
    expect(usage.data.byChannel.service).toBeUndefined()
    const usageHuman = await s.execute('getUsageMetrics', {}, adminHuman) as Any
    expect(usageHuman.data.byChannel.service.calls).toBeGreaterThan(0)
    expect(usageHuman.data.operations.map((o: Any) => o.operation)).toContain('internal:getStoreStats')
  })

  it("no oracle: an agent's attempt at an internal name shows like one at a made-up name", async () => {
    const s = await setup()
    await import('@/lib/audit')
    await import('@/lib/telemetry')
    await import('@/lib/management/service')
    const { auditLog, scopeFeed } = await import('@/lib/auditlog')
    const agent: OperationContext = { ...customerCtx, actor: { type: 'agent', userId: 'u_alice', role: 'customer', assurance: 'verified', agent: { clientId: 'c_a' } } }
    await s.execute('getStoreStats', {}, agent)
    await s.execute('noSuchOpZz', {}, agent)
    const feed = scopeFeed(auditLog.getEntries(), { id: 'u_alice', role: 'customer' })
    const shape = (n: string) => { const e = feed.find((x) => x.operation === n) as Any; return e && { success: e.success, errorCode: e.errorCode, redacted: e.redacted, write: e.write } }
    expect(shape('getStoreStats')).toEqual(shape('noSuchOpZz'))
    const adminAgent: OperationContext = { ...adminCtx, actor: { type: 'agent', userId: 'u_bob', role: 'admin', assurance: 'verified', agent: { clientId: 'c_admin' } } }
    const trail = (await s.execute('queryAudit', {}, adminAgent) as Any).data.events
    expect(trail.some((e: Any) => e.action === 'getStoreStats')).toBe(true)
    expect(trail.some((e: Any) => e.action === 'noSuchOpZz')).toBe(true)
    const ops = (await s.execute('getUsageMetrics', {}, adminAgent) as Any).data.operations.map((o: Any) => o.operation)
    // 3.11.3: both are counted under the one fixed label for names the caller can't use.
    expect(ops).toContain('unknown')
    expect(ops).not.toContain('getStoreStats')
    expect(ops).not.toContain('noSuchOpZz')
  })

  it("an admin agent sees a composite's raw internal error masked in the trail", async () => {
    const s = await setup()
    await import('@/lib/audit')
    await import('@/lib/management/service')
    await s.execute('compositeFail', {}, customerCtx)
    const adminAgent: OperationContext = { ...adminCtx, actor: { type: 'agent', userId: 'u_bob', role: 'admin', assurance: 'verified', agent: { clientId: 'c_admin' } } }
    const trail = (await s.execute('queryAudit', {}, adminAgent) as Any).data.events
    const ev = trail.find((e: Any) => e.action === 'compositeFail')
    expect(ev.output).toEqual({ masked: true, code: 'INVALID_INPUT' })
    expect(JSON.stringify(trail)).not.toContain('internalFail')
  })

  it("queryAudit's published output schema accepts a service actor exactly (no undeclared keys)", async () => {
    const s = await setup()
    await import('@/lib/audit')
    await import('@/lib/management/service')
    await s.execute('getStoreStats', {}, s.serviceContext({ id: 'monitor', operations: ['getStoreStats'] }, 'svc.t'))
    const r = await s.execute('queryAudit', {}, { ...adminCtx, actor: { type: 'human', userId: 'u_bob', role: 'admin', assurance: 'verified' } }) as Any
    const op = s.getOpByName().get('queryAudit')!
    const wire = JSON.parse(JSON.stringify(r.data))
    expect(wire.events.some((e: Any) => e.actor.service?.id === 'monitor')).toBe(true)
    const parsed = s.outputObject(op.outputSchema).safeParse(wire)
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true)
    expect(parsed.data).toEqual(wire)
  })
})

describe('service-token hardening', () => {
  async function signIn(userId: string) {
    const { createSession, newSessionId } = await import('@/lib/auth-tokens')
    const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
    jar.set(SESSION_COOKIE, createSession(getUserById(userId)!, newSessionId()))
  }
  async function serviceCall(token: string) {
    const { POST } = await import('@/app/api/service/call/route')
    return POST(new Request('http://localhost/api/service/call', {
      method: 'POST', body: JSON.stringify({ name: 'getStoreStats', params: {} }), headers: { 'Content-Type': 'application/json', authorization: `Bearer ${token}` },
    }) as Any)
  }
  const tokensRoute = async () => {
    const route = await import('@/app/api/admin/service-tokens/route')
    return {
      mint: (body: unknown) => route.POST(new Request('http://localhost/api/admin/service-tokens', { headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' }, method: 'POST', body: JSON.stringify(body) }) as Any),
      revoke: (body: unknown) => route.DELETE(new Request('http://localhost/api/admin/service-tokens', { headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' }, method: 'DELETE', body: JSON.stringify(body) }) as Any),
    }
  }

  it("can't be minted for an op with a secure field (3.10.0: a confirmed one is fine)", async () => {
    await signIn('u_bob')
    const { mint } = await tokensRoute()
    const res = await mint({ id: 'ops', operations: ['getStoreStats', 'payBill'] })
    expect(res.status).toBe(400)
    expect((await res.json()).error.message).toContain("'payBill' needs a person to enter something on the site")
    expect((await mint({ id: 'ops', operations: ['getStoreStats', 'cancelAnyReservation'] })).status).toBe(200)
  })

  it('a revocation refuses every earlier token for the service; a new one works', async () => {
    await signIn('u_bob')
    const { mint, revoke } = await tokensRoute()
    const old = (await (await mint({ id: 'monitor', operations: ['getStoreStats'] })).json()).data.token
    expect((await serviceCall(old)).status).toBe(200)
    expect((await revoke({ id: 'monitor' })).status).toBe(200)
    expect((await serviceCall(old)).status).toBe(401)
    await new Promise((r) => setTimeout(r, 5))
    const fresh = (await (await mint({ id: 'monitor', operations: ['getStoreStats'] })).json()).data.token
    expect((await serviceCall(fresh)).status).toBe(200)
    await signIn('u_alice')
    expect((await revoke({ id: 'monitor' })).status).toBe(403)
  })

  it('in production without AUTH_SECRET there are no service tokens', async () => {
    const { issueServiceToken, claimsForServiceToken } = await import('@/lib/auth-tokens')
    const t = issueServiceToken('monitor', ['getStoreStats'])
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('AUTH_SECRET', '')
    try {
      expect(claimsForServiceToken(t)).toBeNull()
      expect(() => issueServiceToken('monitor', ['getStoreStats'])).toThrow(/AUTH_SECRET/)
      // 3.11.1: nor any session to mint one with (nothing is signed or verified).
      vi.unstubAllEnvs()
      await signIn('u_bob')
      vi.stubEnv('NODE_ENV', 'production')
      vi.stubEnv('AUTH_SECRET', '')
      vi.stubEnv('DEMO_MODE', 'on')
      const { mint } = await tokensRoute()
      expect((await mint({ id: 'monitor', operations: ['getStoreStats'] })).status).toBe(401)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('the in-flight gate holds a service to SERVICE_MAX_INFLIGHT, credits on or off', async () => {
    vi.stubEnv('SERVICE_MAX_INFLIGHT', '1')
    try {
      const { withRequestGate } = await import('@/lib/credits/gate')
      let release!: () => void
      const held = withRequestGate('s:monitor', 'service', () => new Promise<string>((r) => { release = () => r('first') }), () => 'refused')
      const second = await withRequestGate('s:monitor', 'service', async () => 'second', () => 'refused')
      expect(second).toBe('refused')
      release()
      expect(await held).toBe('first')
      expect(await withRequestGate('s:monitor', 'service', async () => 'third', () => 'refused')).toBe('third')
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('server entry points load the server registry', () => {
  it('every file under app/ and lib/ that runs operations imports @/lib/operations/server', async () => {
    const { readdirSync, readFileSync, statSync } = await import('node:fs')
    const { join } = await import('node:path')
    const files: string[] = []
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f)
        if (statSync(p).isDirectory()) { if (f !== 'node_modules' && !f.startsWith('.')) walk(p) }
        else if (/\.(ts|tsx)$/.test(f) && !/\.generated\./.test(f)) files.push(p)
      }
    }
    walk('app'); walk('lib')
    const runs = files.filter((f) => {
      const code = readFileSync(f, 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
      return /\bexecute(Detailed)?\(|\bregisterMcpTools\(|\brunDeferred\(/.test(code) && !/export (async )?function (execute|runDeferred|registerMcpTools)|export const runDeferred/.test(code)
    })
    expect(runs.length).toBeGreaterThan(2)
    const missing = runs.filter((f) => {
      const code = readFileSync(f, 'utf8')
      return !code.includes('@/lib/operations/server') && !code.includes('from "@/lib/adapters/mcp"') && !code.includes('from "@/lib/deferred/run"')
    })
    expect(missing).toEqual([])
  })
})
