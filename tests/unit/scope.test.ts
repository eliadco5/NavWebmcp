// @vitest-environment node
// Least-privilege agent tokens (NavWebMcp 2.10.0): the scope signed into the
// token, every scope dimension in execute(), discovery filtered by it, the
// limits (maxRefundAmount, maxCallsPerHour), events, minting through
// /api/agent-clients, and the per-write audit reason.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { adminCtx, customerCtx, supportCtx, executeApproved } from '@/tests/helpers'
import type { OperationContext } from '@navwebmcp/server'
import type { TokenScope } from '@navwebmcp/server'

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))

const DATE = '2026-12-03'

beforeEach(async () => {
  jar.clear()
  delete process.env.REDIS_URL
  await import('@/lib/operations/index')
})

async function exec() {
  return (await import('@navwebmcp/server')).execute
}

/** An agent context with a scope, like the MCP adapter builds from the token. */
function scoped(base: OperationContext, scope: TokenScope, clientId = 'c_scoped'): OperationContext {
  return {
    ...base,
    scope,
    actor: { type: 'agent', userId: base.userId, role: base.role, assurance: 'verified', agent: { clientId } },
  }
}

type Err = { success: false; error: { code: string; details?: { path: string }[]; message: string } }

describe('the token carries its scope', () => {
  it('round-trips a scope and an exact, shortened expiry', async () => {
    const { issueToken, claimsForToken } = await import('@/lib/auth-tokens')
    const { getUserById } = await import('@/lib/auth')
    const before = Date.now()
    const t = issueToken(getUserById('u_bob')!, { clientId: 'c_x', scope: { permissions: ['read'], modules: ['reservation.*'] }, expiresInS: 900 })
    const c = claimsForToken(t)!
    expect(c.scope).toEqual({ permissions: ['read'], modules: ['reservation.*'] })
    expect(c.exp).toBeGreaterThanOrEqual(before + 900_000)
    expect(c.exp).toBeLessThan(before + 905_000)
  })

  it('never outlives the default 8 hours', async () => {
    const { issueToken, claimsForToken } = await import('@/lib/auth-tokens')
    const { getUserById } = await import('@/lib/auth')
    const c = claimsForToken(issueToken(getUserById('u_bob')!, { expiresInS: 7 * 24 * 3600 }))!
    expect(c.exp - Date.now()).toBeLessThanOrEqual(8 * 3600_000)
  })

  it('a token without a scope keeps the 6-field form and has no scope', async () => {
    const { issueToken, claimsForToken } = await import('@/lib/auth-tokens')
    const { getUserById } = await import('@/lib/auth')
    const t = issueToken(getUserById('u_alice')!, { sid: 's_1' })
    const payload = Buffer.from(t.split('.')[1], 'base64url').toString('utf8')
    expect(payload.split('.')).toHaveLength(6)
    expect(claimsForToken(t)?.scope).toBeUndefined()
    // An empty scope restricts nothing, so it isn't written either.
    expect(claimsForToken(issueToken(getUserById('u_alice')!, { scope: {} }))?.scope).toBeUndefined()
  })

  it('a scope edited into the token breaks its signature', async () => {
    const { issueToken, claimsForToken } = await import('@/lib/auth-tokens')
    const { getUserById } = await import('@/lib/auth')
    const t = issueToken(getUserById('u_bob')!, { clientId: 'c_x', scope: { permissions: ['read'] } })
    const [prefix, body, sig] = t.split('.')
    const fields = Buffer.from(body, 'base64url').toString('utf8').split('.')
    fields[6] = Buffer.from(JSON.stringify({ permissions: ['read', 'write'] })).toString('base64url')
    const forged = `${prefix}.${Buffer.from(fields.join('.')).toString('base64url')}.${sig}`
    expect(claimsForToken(forged)).toBeNull()
  })
})

describe('execute() enforces every scope dimension after RBAC', () => {
  it('permissions: a read-only token reads but cannot write', async () => {
    const execute = await exec()
    const ctx = scoped(customerCtx, { permissions: ['read'] })
    expect((await execute('searchAvailability', { date: DATE, partySize: 2 }, ctx)).success).toBe(true)
    const r = await execute('createReservation', { slotId: 'slot_x', name: 'X', partySize: 2 }, ctx) as Err
    expect(r.error.code).toBe('FORBIDDEN')
    expect(r.error.details).toEqual([expect.objectContaining({ path: 'scope.permissions' })])
  })

  it('modules: covers the module and everything under it', async () => {
    const execute = await exec()
    const ctx = scoped(adminCtx, { modules: ['reservation'] })
    expect((await execute('searchAvailability', { date: DATE, partySize: 2 }, ctx)).success).toBe(true)
    const r = await execute('getDailyRevenueSummary', { date: DATE }, ctx) as Err
    expect(r.error.code).toBe('FORBIDDEN')
    expect(r.error.details?.[0].path).toBe('scope.modules')
  })

  it('operations: only the named ones; with modules, either one admits', async () => {
    const execute = await exec()
    const only = scoped(adminCtx, { operations: ['searchAvailability'] })
    expect((await execute('searchAvailability', { date: DATE, partySize: 2 }, only)).success).toBe(true)
    expect(((await execute('listReservations', {}, only)) as Err).error.details?.[0].path).toBe('scope.operations')
    const both = scoped(adminCtx, { modules: ['crm'], operations: ['searchAvailability'] })
    expect((await execute('searchAvailability', { date: DATE, partySize: 2 }, both)).success).toBe(true)
    expect(((await execute('listReservations', {}, both)) as Err).error.details?.[0].path).toBe('scope')
  })

  it('a scope never widens the role', async () => {
    const execute = await exec()
    const r = await execute('issueRefund', { paymentId: 'pay_001', reason: 'Too cold' }, scoped(customerCtx, { operations: ['issueRefund'] })) as Err
    expect(r.error.code).toBe('FORBIDDEN')
    expect(r.error.message).toMatch(/Role 'customer'/)
  })

  it('the always-on tools stay callable; invoke and composites are held to the scope', async () => {
    const execute = await exec()
    const ctx = scoped(customerCtx, { permissions: ['read'] })
    expect((await execute('getCapabilities', {}, ctx)).success).toBe(true)
    const viaInvoke = await execute('invoke', { name: 'createReservation', args: { slotId: 'slot_x', name: 'X', partySize: 2 } }, ctx)
    expect(JSON.stringify(viaInvoke)).toContain('scope.permissions')
    // book is in reservation.booking; createReservation, which it calls, too.
    // A token for book alone can't reach createReservation through it.
    const bookOnly = scoped(customerCtx, { operations: ['book'] })
    const r = await execute('book', { date: DATE, time: '18:00', partySize: 2, name: 'Nested', offersShown: true }, bookOnly)
    expect(JSON.stringify(r)).toMatch(/scope doesn't include '(searchAvailability|createReservation)'/)
  })

  it('UNKNOWN_TOOL suggestions never name an operation outside the scope', async () => {
    const { suggestOpNames } = await import('@navwebmcp/server')
    expect(suggestOpNames('reservation', 'customer').length).toBeGreaterThan(0)
    expect(suggestOpNames('reservation', { role: 'customer', scope: { modules: ['crm'] } })).toEqual([])
  })
})

describe('discovery applies the scope', () => {
  it('getCapabilities: only scoped tools, its own hash, and the scope itself', async () => {
    const execute = await exec()
    const full = (await execute('getCapabilities', {}, adminCtx)) as { data: Record<string, unknown> & { tools: { name: string }[] } }
    const ctx = scoped(adminCtx, { modules: ['finance'], limits: { maxRefundAmount: 50 } })
    const narrow = (await execute('getCapabilities', {}, ctx)) as typeof full
    expect(full.data.scope).toBeUndefined()
    expect(narrow.data.scope).toEqual({ modules: ['finance'], limits: { maxRefundAmount: 50 } })
    expect(narrow.data.capabilityHash).not.toBe(full.data.capabilityHash)
    const names = narrow.data.tools.map((t) => t.name)
    expect(names).toContain('issueRefund')
    expect(names).toContain('explore') // always-on
    expect(names).not.toContain('searchAvailability')
    expect(narrow.data.count).toBeLessThan(full.data.count as number)
  })

  it('explore, search, describe_tool and load_tools agree', async () => {
    const execute = await exec()
    const ctx = scoped(supportCtx, { modules: ['tasks'] })
    const top = (await execute('explore', {}, ctx)) as { data: { modules: { path: string }[] } }
    expect(top.data.modules.map((m) => m.path)).toEqual(['tasks'])
    const found = (await execute('search', { query: 'reservation' }, ctx)) as { data: { functions: { module: string }[] } }
    expect(found.data.functions.every((f) => f.module.startsWith('tasks'))).toBe(true)
    const d = (await execute('describe_tool', { name: 'listAllReservations' }, ctx)) as { data: { error?: string; message?: string } }
    expect(d.data).toMatchObject({ error: 'FORBIDDEN' })
    expect(d.data.message).toMatch(/scope/)
    const l = (await execute('load_tools', { names: ['listAllReservations', 'createTask'] }, ctx)) as { data: { results: { name: string; status: string }[] } }
    expect(l.data.results).toEqual([
      expect.objectContaining({ name: 'listAllReservations', status: 'FORBIDDEN' }),
      expect.objectContaining({ name: 'createTask', status: 'LOADED' }),
    ])
  })
})

describe('limits', () => {
  it('maxRefundAmount: refused in the preview and on the write, allowed under it', async () => {
    const execute = await exec()
    const ctx = scoped(adminCtx, { limits: { maxRefundAmount: 100 } })
    const preview = await execute('issueRefund', { paymentId: 'pay_001', reason: 'Too cold', dryRun: true }, ctx) as Err
    expect(preview.error.code).toBe('FORBIDDEN')
    expect(preview.error.details?.[0].path).toBe('scope.limits.maxRefundAmount')
    // The full 120.50 is over the limit, however it is approved.
    const full = await executeApproved(execute, 'issueRefund', { paymentId: 'pay_001', reason: 'Too cold' }, ctx) as Err
    expect(full.error.code).toBe('FORBIDDEN')
    const partial = await executeApproved(execute, 'issueRefund', { paymentId: 'pay_001', reason: 'Too cold', amount: 40 }, ctx)
    expect(partial).toMatchObject({ success: true, data: { refundAmount: 40, isPartial: true } })
  })

  it('maxCallsPerHour: RATE_LIMITED past the limit, per client; nested calls are not counted', async () => {
    const execute = await exec()
    const ctx = scoped(customerCtx, { limits: { maxCallsPerHour: 2 } }, 'c_rate')
    // One invoke running three reads is one call.
    const batch = await execute('invoke', { calls: [
      { name: 'searchAvailability', args: { date: DATE, partySize: 2 } },
      { name: 'searchAvailability', args: { date: DATE, partySize: 3 } },
      { name: 'searchAvailability', args: { date: DATE, partySize: 4 } },
    ] }, ctx)
    expect(batch.success).toBe(true)
    expect((await execute('getContext', {}, ctx)).success).toBe(true)
    const third = await execute('getContext', {}, ctx) as Err & { error: { retryable: boolean } }
    expect(third.error.code).toBe('RATE_LIMITED')
    expect(third.error.retryable).toBe(true)
    expect(third.error.details?.[0].path).toBe('scope.limits.maxCallsPerHour')
    // Another client of the same user has its own count.
    expect((await execute('getContext', {}, scoped(customerCtx, { limits: { maxCallsPerHour: 2 } }, 'c_other'))).success).toBe(true)
  })
})

describe('events obey the scope', () => {
  it('at events/list, at subscribe time and at delivery', async () => {
    await import('@/lib/events')
    const { listEventTypes, checkSubscription, pollEvents } = await import('@/lib/events/poll')
    const tasksOnly = { role: 'support' as const, scope: { modules: ['tasks'] } }
    expect(listEventTypes(tasksOnly).map((e) => e.name)).toEqual(['task.assigned'])
    expect(listEventTypes({ role: 'support', scope: { permissions: ['read'] } })).toHaveLength(5)
    const viewer = { userId: 'u_carol', clientId: 'c_t', ...tasksOnly }
    expect(() => checkSubscription('reservation.created', {}, viewer)).toThrow(/scope/)
    // A cursor opened before the scope changed (a new token on the same client)
    // is still refused: the scope is checked again on every poll.
    const start = await pollEvents({ name: 'reservation.created', arguments: {}, cursor: null }, { userId: 'u_carol', role: 'support', clientId: 'c_t' })
    await expect(pollEvents({ name: 'reservation.created', arguments: {}, cursor: start.cursor }, viewer)).rejects.toThrow(/scope/)
  })
})

describe('the per-write reason', () => {
  // tests/setup.ts drops the recorder between tests; put it back.
  beforeEach(async () => {
    const { auditOperation } = await import('@/lib/audit')
    ;(await import('@navwebmcp/server')).installAuditRecorder(auditOperation)
  })
  async function trail(action: string) {
    return (await (await import('@/lib/audit')).queryAudit({ action })).events
  }

  it('is published on writes, recorded in the audit trail, and never reaches the handler', async () => {
    const execute = await exec()
    const { getOpByName } = await import('@navwebmcp/server')
    expect('reason' in getOpByName().get('createReservation')!.inputSchema).toBe(true)
    expect('reason' in getOpByName().get('searchAvailability')!.inputSchema).toBe(false)
    const { store } = await import('@/lib/store')
    const slot = store.searchAvailability(DATE, 2)[0]
    const r = await execute('createReservation', { slotId: slot.id, name: 'Why', partySize: 2, reason: 'The guest asked by phone.' }, customerCtx)
    expect(r.success).toBe(true)
    const [ev] = await trail('createReservation')
    expect(ev.reason).toBe('The guest asked by phone.')
  })

  it("an op's own reason input is the audit reason, and still reaches the handler", async () => {
    const execute = await exec()
    const r = await executeApproved(execute, 'issueRefund', { paymentId: 'pay_002', reason: 'Wrong order served' }, adminCtx)
    expect(r.success).toBe(true)
    const { financeAdjustments } = await import('@/lib/seed')
    expect([...financeAdjustments().values()].some((a) => a.reason === 'Wrong order served')).toBe(true)
    expect((await trail('issueRefund'))[0].reason).toBe('Wrong order served')
  })

  it("a composite's reason is recorded on the writes it makes", async () => {
    const execute = await exec()
    const r = await execute('book', { date: DATE, time: '18:00', partySize: 2, name: 'Comp', reason: 'Birthday dinner.' }, customerCtx)
    expect(r.success).toBe(true)
    expect((await trail('createReservation'))[0].reason).toBe('Birthday dinner.')
  })

  it('is at most 200 characters, and changing it does not break an idempotent retry', async () => {
    const execute = await exec()
    const long = await execute('createReservation', { slotId: 'slot_x', name: 'X', partySize: 2, reason: 'x'.repeat(201) }, customerCtx) as Err
    expect(long.error.code).toBe('INVALID_INPUT')
    const { store } = await import('@/lib/store')
    const slot = store.searchAvailability(DATE, 2)[0]
    const args = { slotId: slot.id, name: 'Idem', partySize: 2, idempotencyKey: 'k-reason' }
    const first = await execute('createReservation', { ...args, reason: 'First.' }, customerCtx)
    const again = await execute('createReservation', { ...args, reason: 'Retry.' }, customerCtx)
    expect(again).toMatchObject({ success: true, idempotency: { replayed: true } })
    expect((again as { data: unknown }).data).toEqual((first as { data: unknown }).data)
  })
})

describe('/api/agent-clients mints scoped tokens', () => {
  async function signIn(userId: string) {
    const { createSession, newSessionId } = await import('@/lib/auth-tokens')
    const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
    jar.set(SESSION_COOKIE, createSession(getUserById(userId)!, newSessionId()))
  }
  async function post(body: unknown) {
    const route = await import('@/app/api/agent-clients/route')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await route.POST(new Request('http://localhost/api/agent-clients', { headers: { 'Content-Type': 'application/json' }, method: 'POST', body: JSON.stringify(body) }) as any)
    return { status: res.status, body: await res.json() }
  }

  it('signs the scope into the token, records it on the client, and returns the expiry', async () => {
    await signIn('u_bob')
    const { status, body } = await post({ label: 'Read-only', scope: { permissions: ['read'], modules: ['finance.*'] }, expiresIn: 3600 })
    expect(status).toBe(200)
    expect(body.scope).toEqual({ permissions: ['read'], modules: ['finance.*'] })
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    expect((await authenticateAgentToken(body.agentToken))?.scope).toEqual(body.scope)
    const { getClient } = await import('@/lib/management/sessions')
    expect(await getClient(body.clientId)).toMatchObject({ scope: body.scope, expiresAt: body.expiresAt, kind: 'connected' })
    expect(Date.parse(body.expiresAt) - Date.now()).toBeLessThanOrEqual(3600_000)
  })

  it('refuses unknown modules and operations, ones beyond the role, and lifetimes past 8 hours', async () => {
    await signIn('u_alice')
    const bad = await post({ label: 'x', scope: { modules: ['nope'], operations: ['issueRefund'] } })
    expect(bad.status).toBe(400)
    expect(bad.body.error.details.map((d: { path: string }) => d.path)).toEqual(['scope.modules.0', 'scope.operations.0'])
    expect((await post({ label: 'x', expiresIn: 9 * 3600 })).status).toBe(400)
    expect((await post({ label: 'x', scope: { permissions: ['admin'] } })).status).toBe(400)
  })

  it('revoking the client rejects its token on the next call', async () => {
    await signIn('u_alice')
    const { body } = await post({ label: 'Short', scope: { permissions: ['read'] }, expiresIn: 900 })
    const route = await import('@/app/api/agent-clients/route')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await route.DELETE(new Request('http://localhost/api/agent-clients', { headers: { 'Content-Type': 'application/json' }, method: 'DELETE', body: JSON.stringify({ clientId: body.clientId }) }) as any)
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    expect(await authenticateAgentToken(body.agentToken)).toBeNull()
  })
})

describe('over MCP (SDK, in-memory transport)', () => {
  it('tools/list lists only what the scope allows, and a call outside it is refused', async () => {
    const { McpServer, InMemoryTransport } = await import('@modelcontextprotocol/server')
    const { Client } = await import('@modelcontextprotocol/client')
    const { registerMcpTools, withMcpAuthRole } = await import('@/lib/adapters/mcp')
    const { registerEvents } = await import('@/lib/adapters/mcp-events')
    const { addLoaded } = await import('@navwebmcp/server')
    const { z } = await import('zod')
    const TOKEN = 'tok_scoped_mcp'
    const scope: TokenScope = { permissions: ['read'], modules: ['reservation'] }
    addLoaded(TOKEN, ['searchAvailability', 'createReservation', 'getDailyRevenueSummary'])

    const server = new McpServer({ name: 'test', version: '0.0.0' })
    await withMcpAuthRole(async () => {
      registerMcpTools(server)
      registerEvents(server)
      return new Response()
    }, () => 'admin', () => TOKEN, () => scope)(new Request('http://localhost/api/mcp'))
    const [clientT, serverT] = InMemoryTransport.createLinkedPair()
    const send = clientT.send.bind(clientT)
    clientT.send = (msg, o) => send(msg, { ...o, authInfo: { token: TOKEN, clientId: 'c_mcp', scopes: [], extra: { userId: 'u_bob', role: 'admin', scope } } })
    await server.connect(serverT)
    const client = new Client({ name: 'test-client', version: '0.0.0' })
    await client.connect(clientT)
    try {
      const names = (await client.listTools()).tools.map((t) => t.name)
      expect(names).toContain('searchAvailability')
      expect(names).not.toContain('createReservation') // a write
      expect(names).not.toContain('getDailyRevenueSummary') // another module
      // Calling it by name anyway (invoke): refused by execute().
      const r = await client.callTool({ name: 'invoke', arguments: { name: 'createReservation', args: { slotId: 's', name: 'X', partySize: 2 } } })
      expect(JSON.stringify(r.content)).toContain('scope.permissions')
      const events = await client.request({ method: 'events/list', params: {} } as never, z.object({}).passthrough()) as { events: { name: string }[] }
      expect(events.events.map((e) => e.name)).toEqual(['reservation.created', 'reservation.cancelled'])
    } finally {
      await client.close()
    }
  })
})
