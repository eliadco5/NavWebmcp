// @vitest-environment node
// Public and internal operations (NavWebMcp 3.9.0): an op with visibility
// "internal" never shows on, or runs from, a public surface (tools/list,
// explore, search, describe_tool, getCapabilities and its capabilityHash,
// load_tools, invoke, WebMCP, /api/call). Another service with a service
// token that lists it can discover and call it, unmetered; a composite can
// still run it for its caller through makeDispatch.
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

/** The demo registry, plus fixtures: two internal ops and two public
 *  composites that run them through makeDispatch. */
async function setup() {
  await import('@/lib/operations/index')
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
        name: 'compositeEcho', title: 'Composite echo', description: 'Runs internalEcho.',
        permission: 'read', roles: all,
        inputSchema: { text: z.string() }, outputSchema: Echo,
        handler: async ({ text }, ctx) => s.makeDispatch(ctx)('internalEcho', { text }) as Any,
      }),
      s.defineOperation({
        name: 'compositeAdmin', title: 'Composite admin', description: 'Runs internalAdmin.',
        permission: 'read', roles: all,
        inputSchema: {}, outputSchema: { ran: z.boolean() },
        handler: async (_i, ctx) => s.makeDispatch(ctx)('internalAdmin', {}) as Any,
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

  it('leaves every demo operation public except getStoreStats', async () => {
    const s = await setup()
    const internal = s.registry.filter((o) => o.visibility === 'internal').map((o) => o.name).sort()
    expect(internal).toEqual(['getStoreStats', 'internalAdmin', 'internalEcho'])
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

describe('a composite still runs it for its caller', () => {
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
    expect(r.error.code).toBe('FORBIDDEN')
    expect((await s.execute('compositeAdmin', {}, adminCtx) as Any).data).toEqual({ ran: true })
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

  it('runs a listed composite whole: it needn\'t list what the composite calls', async () => {
    const s = await setup()
    const ctx = s.serviceContext({ id: 'billing', operations: ['compositeEcho'] }, 'svc.test')
    expect(await s.execute('compositeEcho', { text: 'y' }, ctx)).toMatchObject({ success: true, data: { echo: 'y', caller: 'service:billing' } })
    expect((await s.execute('internalEcho', { text: 'y' }, ctx) as Any).error.code).toBe('UNKNOWN_TOOL')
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
      method: 'POST', body: JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {},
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
        method: 'POST', body: JSON.stringify({ name: 'getStoreStats', params: {} }), headers: { 'x-navwebmcp-channel': channel },
      }) as Any)
      expect(res.status).toBe(404)
      expect((await res.json()).error).toMatchObject({ code: 'UNKNOWN_TOOL', message: MISSING('getStoreStats') })
    }
  })

  it('/api/admin/service-tokens: admins mint for registered ops only', async () => {
    const route = await import('@/app/api/admin/service-tokens/route')
    const mint = (body: unknown) => route.POST(new Request('http://localhost/api/admin/service-tokens', { method: 'POST', body: JSON.stringify(body) }) as Any)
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
