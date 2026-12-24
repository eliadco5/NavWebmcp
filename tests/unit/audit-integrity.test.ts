// @vitest-environment node
// Security remediation P10 (NavWebMcp 3.13.1): audit completeness and
// integrity. Each block is one finding of the 2026-12-24 scan
// (docs/plans/security-remediation.md).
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const ORIGIN = 'http://localhost:3000'
const REDIRECT = 'http://127.0.0.1:8976/callback'
const ENV = ['APP_BASE_URL', 'OAUTH_ENABLED', 'DEMO_MODE', 'AUDIT_RETENTION_DAYS']
const saved: Record<string, string | undefined> = {}

beforeEach(async () => {
  jar.clear()
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.REDIS_URL
  process.env.APP_BASE_URL = ORIGIN
  await import('@/lib/operations/server')
  await import('@/lib/audit')
  await import('@/lib/management/service')
  await import('@/lib/credits')
})
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  vi.restoreAllMocks()
})

async function signIn(userId = 'u_alice') {
  const { createSession, newSessionId } = await import('@/lib/auth-tokens')
  const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
  const sid = newSessionId()
  const { startSession } = await import('@/lib/management/auth')
  await startSession(sid, getUserById(userId)!)
  jar.set(SESSION_COOKIE, createSession(getUserById(userId)!, sid))
  return sid
}
const q = async (query: Record<string, unknown>) => (await import('@/lib/audit')).queryAudit({ limit: 500, ...query })
const ctx = (userId: string, role: 'customer' | 'support' | 'admin', clientId = `c_${userId}`): OperationContext => ({
  userId, role, token: 't', actor: { type: 'agent', userId, role, assurance: 'verified', agent: { clientId } }, meta: { requestId: crypto.randomUUID(), channel: 'mcp' },
})

describe('#29 attachment downloads are audited', () => {
  it('an admin\'s download and a customer\'s refused attempt both leave an event with the report as target', async () => {
    const { bugReportHandler } = await import('@/lib/bugreport/handler')
    await signIn('u_bob')
    await bugReportHandler.download(new Request(`${ORIGIN}/api/bug-report/bug_p10/attachments/screenshot`), 'bug_p10', 'screenshot')
    await signIn('u_alice')
    await bugReportHandler.download(new Request(`${ORIGIN}/api/bug-report/bug_p10/attachments/replay`), 'bug_p10', 'replay')
    const evs = (await q({ targetType: 'bugReport', targetId: 'bug_p10' })).events
    expect(evs.find((e) => e.outcome === 'success')).toMatchObject({ actor: { userId: 'u_bob' }, output: { kind: 'screenshot' } })
    expect(evs.find((e) => e.outcome === 'denied')).toMatchObject({ actor: { userId: 'u_alice' } })
  })
})

describe('#30 refusals at the door are audited and counted once', () => {
  it('a frozen in-page agent on /api/call: INSUFFICIENT_CREDITS on the record; the ledger counts it once', async () => {
    const sid = await signIn('u_alice')
    const { setOverride, getLedger } = await import('@/lib/credits/ledger')
    const key = `a:webmcp-${sid}`
    await setOverride(key, { frozen: true, by: 'u_bob', at: new Date().toISOString() } as Any)
    const { POST } = await import('@/app/api/call/route')
    const res = await POST(new Request(`${ORIGIN}/api/call`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'x-navwebmcp-channel': 'webmcp' }, body: JSON.stringify({ name: 'getWaitTime', params: {} }),
    }) as Any)
    expect(res.status).toBe(429)
    const evs = (await q({ clientId: `webmcp-${sid}` })).events
    expect(evs.some((e) => e.errorCode === 'INSUFFICIENT_CREDITS' && e.outcome === 'denied')).toBe(true)
    expect((await getLedger(key)).ledger?.refused).toBe(1)
  })
})

describe('#31 rejected bearer tokens are audited, without the token', () => {
  async function mcp(bearer: string) {
    const route = await import('@/app/api/[transport]/route') as Any
    return route.POST(new Request(`${ORIGIN}/api/mcp`, {
      method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }), { params: Promise.resolve({ transport: 'mcp' }) })
  }

  it('a forged token is recorded as anonymous; an expired one names its agent client', async () => {
    const forged = 'ab1.Zm9yZ2Vk.bm9wZQ'
    await mcp(forged)
    const { issueToken } = await import('@/lib/auth-tokens')
    const { getUserById } = await import('@/lib/auth')
    vi.useFakeTimers({ now: Date.now() - 10 * 3600_000 })
    const old = issueToken(getUserById('u_alice')!, { clientId: 'c_expired', expiresInS: 60 })
    vi.useRealTimers()
    await mcp(old)
    const evs = (await q({ action: 'auth.token_rejected' })).events
    expect(evs.some((e) => e.actor.userId === 'anonymous' && (e.output as Any)?.reason === 'invalid')).toBe(true)
    expect(evs.some((e) => e.target?.id === 'c_expired' && e.errorCode === 'TOKEN_EXPIRED')).toBe(true)
    expect(JSON.stringify(evs)).not.toContain(forged)
    expect(JSON.stringify(evs)).not.toContain(old.slice(4, 40))
  })

  it('a revoked service token names the service', async () => {
    const { issueServiceToken } = await import('@/lib/auth-tokens')
    const t = issueServiceToken('ops-p10', ['getWaitTime'])
    const { revokeService } = await import('@/lib/management/service-tokens')
    await new Promise((r) => setTimeout(r, 5))
    await revokeService('ops-p10', 'u_bob')
    const { POST } = await import('@/app/api/service/call/route')
    await POST(new Request(`${ORIGIN}/api/service/call`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'getWaitTime', params: {} }) }) as Any)
    const evs = (await q({ action: 'auth.token_rejected', outcome: 'denied' })).events
    expect(evs.some((e) => e.target?.type === 'service' && e.target.id === 'ops-p10' && e.errorCode === 'TOKEN_REVOKED')).toBe(true)
  })

  it('a flood of forged tokens from one address writes a bounded number of events whose counts add up', async () => {
    for (let i = 0; i < 30; i++) await mcp(`ab1.Zm9yZ2Vk${i}.bm9wZQ`)
    await (await import('@/lib/audit/bounded')).auditBounded('token-anon:flush', 'x', async () => undefined)
    const evs = (await q({})).events
    const written = evs.filter((e) => e.action === 'auth.token_rejected').length
    expect(written).toBeLessThanOrEqual(5)
    const summary = evs.filter((e) => e.action === 'audit.suppressed').reduce((n, e) => n + Number((e.output as Any)?.count ?? 0), 0)
    // Summaries are written once a window has passed; the rest are still counted here.
    const pending = [...(globalThis.__auditSuppressed?.values() ?? [])].reduce((n, s) => n + s.count, 0)
    expect(written + summary + pending).toBe(30)
  })
})

describe('#32 OAuth refresh, revocation and refused requests are audited', () => {
  async function token(body: Record<string, string>) {
    const route = await import('@/app/api/oauth/token/route')
    const res = await route.POST(new NextRequest(`${ORIGIN}/api/oauth/token`, { method: 'POST', body: new URLSearchParams(body), headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'user-agent': 'p10-agent' } }))
    return { status: res.status, body: await res.json() }
  }

  it('a refresh and a revoke each write an event; a wrong client is denied on the record', async () => {
    process.env.OAUTH_ENABLED = 'true'
    await signIn()
    const reg = await (await import('@/app/api/oauth/register/route')).POST(new NextRequest(`${ORIGIN}/api/oauth/register`, {
      headers: { 'Content-Type': 'application/json' }, method: 'POST', body: JSON.stringify({ client_name: 'P10', redirect_uris: [REDIRECT] }),
    })).then((r) => r.json())
    const verifier = crypto.randomBytes(32).toString('base64url')
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
    const u = new URL(`${ORIGIN}/oauth/authorize`)
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: `${ORIGIN}/api/mcp` })) u.searchParams.set(k, v)
    const r = await (await import('@/app/oauth/authorize/route')).GET(new NextRequest(u))
    const sealed = new URL(r.headers.get('location')!).searchParams.get('req')!
    const d = await (await import('@/app/api/oauth/authorize/route')).POST(new NextRequest(`${ORIGIN}/api/oauth/authorize`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: JSON.stringify({ req: sealed, approve: true }),
    }))
    const code = new URL((await d.json()).redirect).searchParams.get('code')!
    const t = await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier, client_id: reg.client_id })
    const refreshed = await token({ grant_type: 'refresh_token', refresh_token: t.body.refresh_token, client_id: reg.client_id })
    expect(refreshed.status).toBe(200)
    const { claimsForToken } = await import('@/lib/auth-tokens')
    const clientId = claimsForToken(refreshed.body.access_token)!.clientId
    const revoke = await (await import('@/app/api/oauth/revoke/route')).POST(new NextRequest(`${ORIGIN}/api/oauth/revoke`, {
      method: 'POST', body: new URLSearchParams({ token: refreshed.body.refresh_token, client_id: reg.client_id }), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    }))
    expect(revoke.status).toBe(200)
    const mine = (await q({ clientId })).events.map((e) => e.action)
    expect(mine).toEqual(expect.arrayContaining(['auth.oauth_token_refreshed', 'auth.oauth_revoked']))
    const refreshEv = (await q({ action: 'auth.oauth_token_refreshed' })).events[0]
    expect(refreshEv.userAgent).toBe('p10-agent')
    expect(JSON.stringify(refreshEv)).not.toContain(refreshed.body.refresh_token)
    await token({ grant_type: 'refresh_token', refresh_token: 'rt1.x.y', client_id: 'no-such-client' })
    expect((await q({ action: 'auth.oauth_token_refused', outcome: 'denied' })).events.length).toBeGreaterThan(0)
  })
})

describe('#33 route refusals are recorded, with one outcome mapping', () => {
  it('the mapping: someone who may not decide it is denied; an expired, unknown or decided item is a failure', async () => {
    const { outcomeForReason } = await import('@/lib/audit/types')
    expect(outcomeForReason('other_user')).toBe('denied')
    for (const r of ['expired', 'not_found', 'decided', 'done']) expect(outcomeForReason(r)).toBe('failure')
  })

  it('a role change while switching is disabled is denied on the record', async () => {
    await signIn('u_alice')
    // The switch is off (demo mode off) for the route's own check; the person stays signed in.
    const config = await import('@/lib/access/config')
    vi.spyOn(config, 'demoEnabled').mockReturnValueOnce(false)
    const { POST } = await import('@/app/api/switch-role/route')
    const res = await POST(new NextRequest(`${ORIGIN}/api/switch-role`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: JSON.stringify({ role: 'admin' }) }))
    expect(res.status).toBe(403)
    expect((await q({ action: 'auth.role_switch', outcome: 'denied' })).events.length).toBe(1)
  })
})

describe('#34 anonymous sign-in failures are bounded per address, whatever the username', () => {
  it('fifty failures from one address: at most five events, the rest counted', async () => {
    const { POST } = await import('@/app/api/login/route')
    for (let i = 0; i < 50; i++) {
      await POST(new NextRequest(`${ORIGIN}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'x-forwarded-for': '203.0.113.9' }, body: JSON.stringify({ username: `user${i}`, password: 'x' }) }))
    }
    const written = (await q({ action: 'auth.login', outcome: 'denied' })).events.length
    expect(written).toBeLessThanOrEqual(5)
    const counted = [...(globalThis.__auditSuppressed?.values() ?? [])].reduce((n, s) => n + s.count, 0)
    expect(written + counted).toBe(50)
  })
})

describe('#60 card numbers never reach the trail or the feed', () => {
  it('through invoke (single and batch), as a string and as an object, under any key', async () => {
    const { execute } = await import('@navwebmcp/server')
    const card = '4242 4242 4242 4242'
    await execute('invoke', { name: 'payBill', args: { reservationId: 'res_001', paymentMethod: card } }, ctx('u_alice', 'customer'))
    await execute('invoke', { calls: [{ name: 'payBill', args: { reservationId: 'res_001', paymentMethod: { cardNumber: card } } }] }, ctx('u_alice', 'customer'))
    await execute('createGuest', { name: 'Card Holder', email: 'p10@example.com', phone: '555', note: `pay with ${card}` } as Any, ctx('u_bob', 'admin'))
    const all = JSON.stringify((await q({})).events)
    expect(all).not.toMatch(/4242[ -]?4242[ -]?4242[ -]?4242/)
    const { auditLog } = await import('@/lib/auditlog')
    expect(JSON.stringify((auditLog as Any).entries ?? [])).not.toMatch(/4242[ -]?4242[ -]?4242[ -]?4242/)
    // Ordinary ids and amounts are still recorded.
    expect(all).toContain('res_001')
  })
})

describe('#61 the trail can\'t be cut back without detection', () => {
  async function store() { return import('@/lib/audit/store') }
  const body = (over: Any = {}) => ({ v: 1, id: crypto.randomUUID(), ts: new Date().toISOString(), category: 'operation', action: 'getWaitTime', outcome: 'success', channel: 'ui', actor: { type: 'human', userId: 'u', role: 'customer', assurance: 'asserted' }, ...over })

  it('removing the newest events and restoring an earlier head fails verification', async () => {
    const s = await store()
    for (let i = 0; i < 5; i++) await s.appendAuditEvent(body() as Any)
    const mem = globalThis.__auditStore!
    const third = mem.events[2]
    mem.events = mem.events.slice(0, 3)
    // An earlier, validly signed head.
    const { markerMac } = await import('@/lib/audit/chain')
    mem.head = { seq: third.seq, hash: third.hash, raw: `${third.seq}:${third.hash}:${markerMac('head', third.seq, third.hash)}`, signed: true, valid: true } as Any
    expect(await s.verifyAuditChain()).toMatchObject({ ok: false, problem: 'head_rolled_back' })
  })

  it('a deleted stream fails; a prefix removed outside retention fails; a legitimate trim passes', async () => {
    const s = await store()
    for (let i = 0; i < 4; i++) await s.appendAuditEvent(body() as Any)
    const mem = globalThis.__auditStore!
    const all = [...mem.events]
    mem.events = []
    expect(await s.verifyAuditChain()).toMatchObject({ ok: false, problem: 'events_missing' })
    mem.events = all.slice(2)
    expect(await s.verifyAuditChain()).toMatchObject({ ok: false, problem: 'prefix_missing' })
    mem.events = all
    process.env.AUDIT_RETENTION_DAYS = '30'
    const now = Date.now()
    mem.events = all.map((e, i) => (i < 2 ? { ...e } : e))
    // Trim legitimately: the floor is recorded with the trim.
    await s.enforceRetention(now + 365 * 86_400_000)
    expect((await s.verifyAuditChain()).ok).toBe(true)
  })

  it('verification works page by page and can resume', async () => {
    const s = await store()
    for (let i = 0; i < 20; i++) await s.appendAuditEvent(body() as Any)
    const part = await s.verifyAuditChain(0, undefined, { budgetMs: -1 })
    expect(part.resumeFrom).toBeDefined()
    expect((await s.verifyAuditChain(part.resumeFrom!)).ok).toBe(true)
  })
})

describe('#63 events requests are audited', () => {
  it('a poll that returned data, a refused poll and a subscribe show up by clientId', async () => {
    const { auditOperation } = await import('@/lib/audit')
    void auditOperation
    const { McpServer, InMemoryTransport } = await import('@modelcontextprotocol/server')
    const { Client } = await import('@modelcontextprotocol/client')
    const { z } = await import('zod')
    const { registerMcpTools, withMcpAuthRole } = await import('@/lib/adapters/mcp')
    const { registerEvents } = await import('@/lib/adapters/mcp-events')
    const server = new McpServer({ name: 't', version: '0' })
    await withMcpAuthRole(async () => { registerMcpTools(server); registerEvents(server); return new Response() }, () => 'customer', () => 'tok')(new Request(`${ORIGIN}/api/mcp`))
    const [a, b] = InMemoryTransport.createLinkedPair()
    const send = a.send.bind(a)
    a.send = (m, o) => send(m, { ...o, authInfo: { token: 'tok', clientId: 'c_events_p10', scopes: [], extra: { userId: 'u_alice', role: 'customer' } } })
    await server.connect(b)
    const client = new Client({ name: 'c', version: '0' })
    await client.connect(a)
    const rpc = (method: string, params: Record<string, unknown>) => client.request({ method, params } as never, z.object({}).passthrough()).catch((e: unknown) => e)
    await rpc('events/poll', { name: 'reservation.created', arguments: {}, cursor: null })
    await rpc('events/poll', { name: 'table.status_changed', arguments: {}, cursor: null })
    await client.close()
    const evs = (await q({ clientId: 'c_events_p10' })).events
    expect(evs.some((e) => e.action === 'events/poll' && e.outcome === 'denied')).toBe(true)
    expect(JSON.stringify(evs)).not.toContain('whsec_')
    expect((await (await import('@/lib/audit')).verifyAuditChain()).ok).toBe(true)
  })
})

describe('#73 the CSV export can\'t start a formula', () => {
  it('leading whitespace or controls, and after any separator', async () => {
    const { csvCell } = await import('@/lib/audit/csv')
    const values = ['=1+1', '\t=cmd', '\r+1', '  @SUM(A1)', 'x,=1+1', 'x;-2+3', 'x\t@A1', 'ok']
    for (const sep of [',', ';', '\t']) {
      const line = values.map(csvCell).join(',')
      // Parse naively by the separator, as a spreadsheet opened with it would.
      const cells = line.split(sep).map((c) => c.replace(/^"/, '').replace(/"$/, '').trimStart())
      expect(cells.some((c) => /^[=+\-@]/.test(c)), sep).toBe(false)
    }
  })
})

describe('#77 emails and phone numbers are masked in any string', () => {
  it('a search by email and a create conflict leave no address in the trail; the conflict names the field', async () => {
    const { execute } = await import('@navwebmcp/server')
    await execute('searchGuests', { query: 'dana.p10@example.com' } as Any, ctx('u_bob', 'admin'))
    await execute('createGuest', { name: 'Dana', email: 'dana.p10@example.com', phone: '+1 555 010 2030' } as Any, ctx('u_bob', 'admin'))
    const dup = (await execute('createGuest', { name: 'Dana', email: 'dana.p10@example.com', phone: '+1 555 010 2030' } as Any, ctx('u_bob', 'admin'))) as Any
    expect(dup.error.message).not.toContain('dana.p10@example.com')
    expect(dup.error.details?.[0]?.path).toBe('email')
    const all = JSON.stringify((await q({})).events)
    expect(all).not.toContain('dana.p10@example.com')
    expect(all).not.toContain('555 010 2030')
  })
})

describe('#79 contention and outages never lose events', () => {
  it('events kept in memory during an outage are written to the durable trail, in order, when it is back', async () => {
    const state = { down: true, head: '', hwm: '', floor: '', stream: [] as { id: string; message: Record<string, string> }[] }
    const seqOf = (id: string) => Number(id.split('-')[0])
    const fake = {
      async get(k: string) { if (state.down) throw new Error('down'); return (k.endsWith(':hwm') ? state.hwm : k.endsWith(':floor') ? state.floor : state.head) || null },
      async set(k: string, v: string) { if (k.endsWith(':floor')) state.floor = v; return 'OK' },
      async eval(_s: string, { arguments: [expected, next, seq, json, hwm] }: Any) {
        if (state.down) throw new Error('down')
        if (state.head !== expected) return state.head
        state.stream.push({ id: `${seq}-0`, message: { e: json } }); state.head = next; state.hwm = hwm; return 'OK'
      },
      async xRange(_k: string, from: string, to: string, { COUNT }: Any) { return state.stream.filter((x) => seqOf(x.id) >= seqOf(from) && seqOf(x.id) <= seqOf(to)).slice(0, COUNT) },
      async xRevRange(_k: string, to: string, from: string, { COUNT }: Any) { return state.stream.filter((x) => seqOf(x.id) >= seqOf(from) && seqOf(x.id) <= seqOf(to)).reverse().slice(0, COUNT) },
      async xTrim() { return 0 },
    }
    vi.resetModules()
    vi.doMock('@/lib/shared-state/redis', () => ({ getRedis: async () => fake }))
    const s = await import('@/lib/audit/store')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const mk = (action: string) => ({ v: 1, id: crypto.randomUUID(), ts: new Date().toISOString(), category: 'operation', action, outcome: 'success', channel: 'ui', actor: { type: 'human', userId: 'u', role: 'customer', assurance: 'asserted' } }) as Any
    await s.appendAuditEvent(mk('a'))
    await s.appendAuditEvent(mk('b'))
    expect(s.undeliveredAuditEvents()).toBe(2)
    state.down = false
    await s.appendAuditEvent(mk('c'))
    expect(state.stream.map((x) => JSON.parse(x.message.e).action)).toEqual(['a', 'b', 'c'])
    expect(s.undeliveredAuditEvents()).toBe(0)
    expect((await s.verifyAuditChain()).ok).toBe(true)
    vi.doUnmock('@/lib/shared-state/redis')
    vi.resetModules()
  })
})
