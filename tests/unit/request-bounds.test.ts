// @vitest-environment node
// Security phase P3 (NavWebMcp 3.11.3): what one small request can make the
// server do is bounded. One case per finding of the 2026-12-24 scan this phase
// closes (the attachment upload ones are in packages/bug-reporter-server/test):
//   - search globs that backtrack forever; repeated explore wildcards;
//     $ref expansion; uncapped JSON-RPC batches and resource reads
//   - unbounded OAuth token/revoke and SAML ACS bodies; MCP DELETE bodies
//   - uncapped client names and operation names; | in metric dimensions
//   - the client metadata (CIMD) cache
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import type { OperationContext } from '@navwebmcp/server'
import { adminCtx, customerCtx } from '@/tests/helpers'

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))

const ENV = ['AUTH_MODE', 'SAML_ENTRY_POINT', 'SAML_IDP_CERT', 'APP_BASE_URL']
const saved: Record<string, string | undefined> = {}
beforeEach(async () => {
  jar.clear()
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.REDIS_URL
  await import('@/lib/operations/index')
})
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  globalThis.__cimdFetch = undefined
})

async function execute(name: string, args: Record<string, unknown>, ctx: OperationContext = adminCtx) {
  return (await import('@navwebmcp/server')).execute(name, args, ctx) as Promise<{ success: boolean; data?: any; error?: any }> // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** A body stream of `total` bytes in `chunk`-sized pieces, with no Content-Length. */
function chunked(total: number, chunk = 4096) {
  let sent = 0
  return new ReadableStream<Uint8Array>({ pull(c) { if (sent >= total) return c.close(); sent += chunk; c.enqueue(new TextEncoder().encode('x'.repeat(chunk))) } })
}

describe('search globs match in bounded time', () => {
  const patterns = [
    '*'.repeat(200),
    `${'*a'.repeat(99)}!`,
    `${'?*'.repeat(99)}!`,
    `${'**/'.repeat(66)}!`,
    `**/${'*x'.repeat(98)}`,
  ]
  it.each(patterns.map((p) => [p.slice(0, 20), p]))('%s… returns within milliseconds', async (_label, pattern) => {
    const t0 = performance.now()
    const r = await execute('search', { pattern })
    expect(r.success).toBe(true)
    expect(performance.now() - t0).toBeLessThan(250)
  })

  it('the documented globs still find the same things', async () => {
    const { globMatcher } = await import('@navwebmcp/server')
    expect(globMatcher('*refund*').test('finance/adjustments/issueRefund')).toBe(true)
    expect(globMatcher('finance/**').test('finance/adjustments/issueRefund')).toBe(true)
    expect(globMatcher('finance/**').test('finance')).toBe(true)
    expect(globMatcher('**/*reservation*').test('reservation/booking/createReservation')).toBe(true)
    expect(globMatcher('refund').test('finance/adjustments/issueRefund')).toBe(true)
    expect(globMatcher('?eservation/**').test('reservation/booking/book')).toBe(true)
    expect(globMatcher('crm/**').test('finance/adjustments/issueRefund')).toBe(false)
  })
})

describe('one request, one copy of the tree', () => {
  it('50 copies of "*" in explore are no bigger than one', async () => {
    const one = JSON.stringify((await execute('explore', { path: ['*'] })).data).length
    const fifty = JSON.stringify((await execute('explore', { path: Array(50).fill('*') })).data).length
    expect(fifty).toBeLessThan(one + 200)
  })

  it('a path a wildcard in the same request covers is pointed at it, not expanded again', async () => {
    const r = await execute('explore', { path: ['*', 'reservation', 'finance.*'] })
    expect(r.data.results).toHaveLength(3)
    expect(r.data.results[1]).toMatchObject({ path: 'reservation', error: expect.stringMatching(/Already in '\*'/) })
  })

  it('describe_tool answers each name once', async () => {
    const r = await execute('describe_tool', { name: Array(50).fill('book') })
    expect(r.data.tools).toHaveLength(1)
  })

  it('a batch whose results pass the budget refuses the rest with FANOUT_LIMIT', async () => {
    const { FANOUT } = await import('@navwebmcp/server')
    const keep = FANOUT.maxResultBytes
    const one = JSON.stringify((await execute('explore', { path: '*' })).data).length
    FANOUT.maxResultBytes = one * 3 + 100
    try {
      const r = await execute('invoke', { calls: Array.from({ length: 30 }, () => ({ name: 'explore', args: { path: '*' } })) })
      const codes = r.data.results.map((x: { success: boolean; error?: { code: string } }) => (x.success ? 'ok' : x.error!.code))
      expect(codes).toContain('ok')
      expect(codes).toContain('FANOUT_LIMIT')
    } finally {
      FANOUT.maxResultBytes = keep
    }
  })

  it('a nested invoke costs at least as much up front as the same calls sent flat', async () => {
    const { chargeFor, profile } = await import('@/lib/credits/policy')
    const { getOpByName } = await import('@navwebmcp/server')
    const ops = getOpByName()
    const calls = Array.from({ length: 10 }, () => ({ name: 'listAllReservations', args: {} }))
    const flat = chargeFor(ops.get('invoke'), { calls }, (n) => ops.get(n), profile('agent'))
    const nested = chargeFor(ops.get('invoke'), { name: 'invoke', args: { calls } }, (n) => ops.get(n), profile('agent'))
    expect(nested.charge).toBeGreaterThanOrEqual(flat.charge - 1)
    expect(nested.estimatedOps).toBeGreaterThanOrEqual(flat.estimatedOps)
  })
})

describe('$ref expansion has a budget', () => {
  it('thousands of references to one large result are refused quickly, before the call runs', async () => {
    const refs = Array.from({ length: 2000 }, () => ({ $ref: '0.data' }))
    const t0 = performance.now()
    const r = await execute('invoke', { calls: [{ name: 'explore', args: { path: '*' } }, { name: 'getWaitTime', args: { partySize: 2, notes: refs } }] })
    expect(r.data.results[1]).toMatchObject({ success: false, error: { code: 'DEPENDENCY_FAILED' } })
    expect(performance.now() - t0).toBeLessThan(2000)
  })

  it('the documented chains still work', async () => {
    const r = await execute('invoke', { calls: [{ name: 'getContext', args: {} }, { name: 'searchAvailability', args: { date: { $ref: '0.data.today' }, partySize: 2 } }] }, customerCtx)
    expect(r.data.results[1].success).toBe(true)
  })
})

describe('logging does bounded work', () => {
  it('a call whose input would serialise to ~100 MB is clipped quickly into a small fresh preview', async () => {
    const big = { blob: 'y'.repeat(10_000) }
    const huge = { items: Array(10_000).fill(big) }
    const { clipForFeed, MAX_ENTRY_JSON } = await import('@/lib/auditlog')
    const t0 = performance.now()
    const clipped = clipForFeed(huge) as { truncated: boolean; preview: string }
    expect(performance.now() - t0).toBeLessThan(500)
    expect(clipped.truncated).toBe(true)
    expect(clipped.preview.length).toBe(MAX_ENTRY_JSON)
  })

  it('jsonSize is exact on ordinary values and stops at its cap', async () => {
    const { jsonSize } = await import('@navwebmcp/server')
    for (const v of [{ a: 1, b: 'x"y', c: [1, null, undefined, true], d: undefined }, [], {}, 'é\n', [{ n: 1.5 }]]) {
      expect(jsonSize(v)).toBe(JSON.stringify(v).length)
    }
    expect(jsonSize({ items: Array(10_000).fill({ s: 'z'.repeat(1000) }) }, 5000)).toBeLessThan(10_000)
  })
})

describe('caller-supplied labels are capped where they are stored', () => {
  it('a 60 KB operation name: UNKNOWN_TOOL, and a short label in the feed, the trail and the metrics', async () => {
    await import('@/lib/audit')
    await import('@/lib/telemetry')
    const long = 'a'.repeat(60_000)
    const r = await execute(long, {}, customerCtx)
    expect(r.error.code).toBe('UNKNOWN_TOOL')
    expect(JSON.stringify(r).length).toBeLessThan(4000)
    const { auditLog } = await import('@/lib/auditlog')
    expect(auditLog.getEntries()[0].operation.length).toBeLessThanOrEqual(128)
    const { queryAudit } = await import('@/lib/audit')
    const { events } = await queryAudit({ limit: 1 })
    expect(events[0].action.length).toBeLessThanOrEqual(128)
  })

  it('an audit event keeps at most 100 characters of an agent name and 128 of a request id', async () => {
    const { auditOperation } = await import('@/lib/audit')
    const e = await auditOperation({
      operation: 'getWaitTime', success: true, input: {}, durationMs: 1,
      actor: { type: 'agent', userId: 'u_alice', role: 'customer', assurance: 'verified', agent: { clientId: 'c_x', name: 'N'.repeat(60_000), version: 'V'.repeat(10_000) } },
      meta: { requestId: 'r'.repeat(10_000), channel: 'mcp', callId: crypto.randomUUID() },
    } as never)
    expect(e!.actor.agent!.name!.length).toBe(100)
    expect(e!.actor.agent!.version!.length).toBe(50)
    expect(e!.requestId!.length).toBe(128)
  })

  it('the software register and record stamps keep a short client name', async () => {
    const { noteAgentSoftware } = await import('@/lib/management/sessions')
    const { getRecord } = await import('@/lib/management/records')
    await noteAgentSoftware('c_long', 'N'.repeat(60_000), 'V'.repeat(10_000))
    expect(await getRecord('software', 'c_long')).toMatchObject({ name: 'N'.repeat(100), version: 'V'.repeat(50) })
    const { stamp } = await import('@/lib/provenance')
    const s = stamp({ ...customerCtx, actor: { type: 'agent', userId: 'u_alice', role: 'customer', assurance: 'verified', agent: { clientId: 'c', name: 'N'.repeat(60_000) } } })
    expect(s.agentName!.length).toBe(100)
  })

  it('a | in an unregistered name forges no metric dimension, and every made-up name is "unknown"', async () => {
    const { recordCallMetrics } = await import('@/lib/telemetry/metrics')
    const { getUsageSummary } = await import('@/lib/telemetry/summary')
    const startedAt = Date.now()
    const base = { permission: 'read', durationMs: 3, startedAt, actor: { type: 'human', userId: 'u_x', role: 'customer', assurance: 'asserted' }, meta: { channel: 'ui', callId: 'c1' } }
    await recordCallMetrics({ ...base, operation: 'getReservation|write|mcp|agent|success', success: false, errorCode: 'UNKNOWN_TOOL' } as never)
    await recordCallMetrics({ ...base, operation: 'madeUp1', success: false, errorCode: 'UNKNOWN_TOOL' } as never)
    await recordCallMetrics({ ...base, operation: 'madeUp2', success: false, errorCode: 'UNKNOWN_TOOL' } as never)
    const s = await getUsageSummary({ since: startedAt - 60_000, until: startedAt + 60_000 } as never)
    const names = s.operations.map((o: { operation: string }) => o.operation)
    expect(names).toEqual(['unknown'])
    expect(s.operations[0]).toMatchObject({ calls: 3, byActorType: { human: 3, agent: 0 } })
  })
})

describe('bodies are capped by the bytes actually received', () => {
  it('the OAuth token and revoke endpoints stop a chunked body over 16 KB', async () => {
    for (const path of ['@/app/api/oauth/token/route', '@/app/api/oauth/revoke/route']) {
      const route = (await import(/* @vite-ignore */ path)) as { POST: (r: NextRequest) => Promise<Response> }
      const res = await route.POST(new NextRequest('http://localhost/api/oauth/x', { method: 'POST', body: chunked(200_000), duplex: 'half', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } } as never))
      expect(res.status).toBe(413)
    }
  })

  it('the SAML ACS stops a chunked body over 256 KB, before parsing it', async () => {
    process.env.AUTH_MODE = 'idp'
    const acs = await import('@/app/api/auth/saml/acs/route')
    const res = await acs.POST(new NextRequest('http://localhost/api/auth/saml/acs', { method: 'POST', body: chunked(2_000_000), duplex: 'half', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } } as never))
    expect(res.headers.get('location')).toMatch(/error=sso_invalid/)
  })

  it('MCP: a DELETE never has its body read, a declared oversize is 413, a batch of 21 is refused', async () => {
    const route = await import('@/app/api/[transport]/route')
    const params = { params: Promise.resolve({ transport: 'mcp' }) }
    const declared = await route.DELETE(new Request('http://localhost/api/mcp', { method: 'DELETE', body: 'x'.repeat(10), headers: { 'content-length': String(10 * 1024 * 1024) } }), params)
    expect(declared.status).toBe(413)
    const batch = Array.from({ length: 21 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' }))
    const many = await route.POST(new Request('http://localhost/api/mcp', { method: 'POST', body: JSON.stringify(batch), headers: { 'content-type': 'application/json' } }), params)
    expect(many.status).toBe(400)
    expect((await many.json()).error.code).toBe(-32600)
  })
})

describe('client metadata documents', () => {
  const doc = (id: string, uri = 'https://agent.example/cb') => Response.json({ client_id: id, client_name: 'Agent', redirect_uris: [uri] })

  it('the cache stays at its cap however many client ids are presented', async () => {
    globalThis.__cimdCache = new Map()
    globalThis.__cimdFetch = async (url: URL) => doc(url.href)
    const { getOAuthClient } = await import('@/lib/oauth/clients')
    for (let i = 0; i < 1010; i++) await getOAuthClient(`https://agent${i}.example/client.json`, `ip-${i}`)
    expect(globalThis.__cimdCache!.size).toBeLessThanOrEqual(1000)
  })

  it('an oversized redirect URI is refused', async () => {
    globalThis.__cimdFetch = async (url: URL) => doc(url.href, `https://agent.example/${'p'.repeat(1000)}`)
    const { getOAuthClient } = await import('@/lib/oauth/clients')
    await expect(getOAuthClient('https://big.example/client.json', 'ip-big')).rejects.toThrow()
  })

  it('one address may make only a few uncached lookups; cached clients are unaffected', async () => {
    let fetches = 0
    globalThis.__cimdFetch = async (url: URL) => { fetches++; return doc(url.href) }
    const { getOAuthClient } = await import('@/lib/oauth/clients')
    await getOAuthClient('https://known.example/client.json', 'ip-flood')
    const outcomes: string[] = []
    for (let i = 0; i < 30; i++) outcomes.push(await getOAuthClient(`https://flood${i}.example/c.json`, 'ip-flood').then(() => 'ok', (e) => e.code))
    expect(outcomes).toContain('too_many_requests')
    const before = fetches
    await getOAuthClient(`https://flood${99}.example/c.json`, 'ip-flood').catch(() => undefined)
    expect(fetches).toBe(before)
    await expect(getOAuthClient('https://known.example/client.json', 'ip-flood')).resolves.toMatchObject({ kind: 'cimd' })
  })
})
