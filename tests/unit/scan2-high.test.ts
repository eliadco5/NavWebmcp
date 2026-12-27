// @vitest-environment node
// The 2026-12-25 scan and the Copilot review of PR 6
// (docs/plans/security-remediation-2.md): the High findings on the server.
// Each block names its ledger row (S = scan, C = Copilot comment).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import crypto from 'node:crypto'
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import { newFakeRedis, fakeRedisModule } from '@/tests/helpers/fake-redis'
import { BUG_REPORT_FIXTURE } from '@/tests/fixtures/bugReport'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

const fake = await vi.hoisted(async () => {
  const { newFakeRedis: make } = await import('@/tests/helpers/fake-redis')
  return { r: make() }
})
vi.mock('@/lib/shared-state/redis', () => fakeRedisModule(fake.r))

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))

const ENV = ['REDIS_URL', 'APP_BASE_URL', 'CONFIRMATION_SITE_WAIT_MS']
const saved: Record<string, string | undefined> = {}
let client: Client | undefined

beforeEach(() => {
  jar.clear()
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.REDIS_URL
  process.env.APP_BASE_URL = 'http://localhost'
  fake.r.reset()
  globalThis.__oneUse = undefined
})
afterEach(async () => {
  await client?.close()
  client = undefined
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  vi.restoreAllMocks()
})

const ms = async (f: () => unknown) => { const t = performance.now(); await f(); return performance.now() - t }

describe('S1 audit redaction is bounded whatever the caller sends', () => {
  it('a 64 KB run of letters redacts in milliseconds (no quadratic EMAIL scan)', { timeout: 60_000 }, async () => {
    const { redact } = await import('@/lib/audit/redact')
    const long = 'a'.repeat(64 * 1024)
    expect(await ms(() => redact({ q: long }))).toBeLessThan(150)
  })

  it('256 KB of letters, digits and dots: still milliseconds', { timeout: 60_000 }, async () => {
    const { redact } = await import('@/lib/audit/redact')
    expect(await ms(() => redact({ q: 'a.'.repeat(128 * 1024) }))).toBeLessThan(150)
    expect(await ms(() => redact({ q: '1 '.repeat(128 * 1024) }))).toBeLessThan(150)
  })

  it('tens of kilobytes of consecutive dates: no throw, constant stack', async () => {
    const { redact } = await import('@/lib/audit/redact')
    const dates = '2026-12-25 '.repeat(5000)
    expect(() => redact({ q: dates })).not.toThrow()
  })

  it('emails, phones and cards in the kept part are still masked; one straddling the cut is not revealed', async () => {
    const { redact } = await import('@/lib/audit/redact')
    const out = JSON.stringify(redact({ q: `mail john.doe@example.com call 212-555-1234 card 4242 4242 4242 4242 ${'x'.repeat(420)} jane.roe@example.org tail ${'y'.repeat(300)}` }))
    expect(out).not.toContain('john.doe')
    expect(out).not.toContain('555-1234')
    expect(out).not.toContain('4242 4242')
    expect(out).not.toMatch(/jane\.?r?o?e?@?/)
    // A long unbroken run cut mid-way gives nothing of its tail.
    const cut = JSON.stringify(redact({ q: `${'z'.repeat(495)}secret.person.name@example.com` }))
    expect(cut).not.toContain('secret')
  })

  it('a failure inside redaction still leaves the call on the record, content omitted', async () => {
    const { auditOperation, queryAudit } = await import('@/lib/audit')
    const evil = { get boom() { throw new RangeError('Maximum call stack size exceeded') } }
    const callId = crypto.randomUUID()
    await expect(auditOperation({
      operation: 'getWaitTime', input: evil as Any, success: false, output: { code: 'INVALID_INPUT' }, errorCode: 'INVALID_INPUT',
      actor: { type: 'agent', userId: 'u_alice', role: 'customer', assurance: 'verified' }, meta: { channel: 'mcp', callId, requestId: callId },
    } as Any)).resolves.toBeTruthy()
    const ev = (await queryAudit({ limit: 500 })).events.find((e: Any) => e.callId === callId)
    expect(ev).toMatchObject({ action: 'getWaitTime', outcome: 'failure' })
    expect(JSON.stringify(ev?.input)).toMatch(/omitted/i)
  })

  it('a call with 40 KB of dates in its arguments returns its normal refusal and is audited', async () => {
    await import('@/lib/operations/server')
    await import('@/lib/audit')
    const { execute } = await import('@navwebmcp/server')
    const requestId = crypto.randomUUID()
    const r = await execute('getWaitTime', { note: '2026-12-25 '.repeat(4000) } as Any, {
      userId: 'u_alice', role: 'customer', token: 't', actor: { type: 'agent', userId: 'u_alice', role: 'customer', assurance: 'verified' }, meta: { requestId, channel: 'mcp' },
    } as Any)
    expect(r.success).toBe(false)
    const { queryAudit } = await import('@/lib/audit')
    expect((await queryAudit({ limit: 500 })).events.some((e: Any) => e.requestId === requestId)).toBe(true)
  })
})

describe('C12 a date before a phone number does not hide the phone', () => {
  it('"2026-12-25 212-555-1234": the date is kept, the phone masked', async () => {
    const { scrubText } = await import('@/lib/audit/redact')
    const out = scrubText('called on 2026-12-25 212-555-1234 about the booking')
    expect(out).toContain('2026-12-25')
    expect(out).not.toContain('555-1234')
    expect(scrubText('2026-12-25')).toBe('2026-12-25')
    expect(scrubText('from 2026-12-25 to 2026-12-31')).toBe('from 2026-12-25 to 2026-12-31')
  })
})

// ── S2: waits for a person never hold the state lock ─────────────────────────

async function signIn(userId: string) {
  const { createSession, newSessionId } = await import('@/lib/auth-tokens')
  const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
  jar.set(SESSION_COOKIE, createSession(getUserById(userId)!, newSessionId()))
}
async function decide(id: string, decision: 'approved' | 'declined') {
  const { POST } = await import('@/app/api/approvals/[id]/route')
  const res = await POST(new Request(`http://localhost/api/approvals/${id}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ decision }),
  }), { params: Promise.resolve({ id }) })
  return res.status
}
const idOf = (url: string) => url.match(/\/approve\/([0-9a-f]{32})$/)?.[1]

describe('S2 MCP approval waits do not hold the instance-wide state lock', { timeout: 20_000 }, () => {
  it('while a resent call waits for the decision, another request on this process takes the lock at once', async () => {
    process.env.CONFIRMATION_SITE_WAIT_MS = '1500'
    const { resetMemoryApprovals } = await import('@navwebmcp/server')
    resetMemoryApprovals()
    await signIn('u_bob')
    await import('@/lib/operations/index')
    const { registerMcpTools, withMcpAuthRole } = await import('@/lib/adapters/mcp')
    const server = new McpServer({ name: 't', version: '0' })
    await withMcpAuthRole(async () => { registerMcpTools(server); return new Response() }, () => 'admin', () => 'tok_bob')(new Request('http://x/api/mcp'))
    const [a, b] = InMemoryTransport.createLinkedPair()
    const send = a.send.bind(a)
    a.send = (msg, o) => send(msg, { ...o, authInfo: { token: 'tok_bob', clientId: 'c_bob', scopes: [], extra: { userId: 'u_bob', role: 'admin' } } })
    await server.connect(b)
    client = new Client({ name: 'url-client', version: '1' }, { capabilities: { elicitation: { url: {} } } })
    const { withStateLock } = await import('@/lib/shared-state/mutex')
    let probe: Promise<number> | undefined
    let round = 0
    client.setRequestHandler('elicitation/create', async (req: Any) => {
      if (round++ === 0) {
        // The user agreed to open the page but hasn't decided: the retry waits.
        probe = new Promise((res) => setTimeout(() => res(ms(() => withStateLock(async () => 1))), 300))
      } else {
        expect(await decide(idOf(req.params.url)!, 'approved')).toBe(200)
      }
      return { action: 'accept' }
    })
    await client.connect(a)
    await client.callTool({ name: 'invoke', arguments: { name: 'issueRefund', args: { paymentId: 'pay_001', reason: 'Lock test', amount: 1 } } })
    expect(probe).toBeDefined()
    expect(await probe!).toBeLessThan(300)
  })

  it('outsideStateLock: releases the lock for the wait, then takes it again', async () => {
    const { withStateLock, isStateLockHeld } = await import('@/lib/shared-state/mutex')
    const { outsideStateLock } = await import('@/lib/shared-state')
    const order: string[] = []
    let other: Promise<unknown> | undefined
    await withStateLock(async () => {
      expect(isStateLockHeld()).toBe(true)
      await outsideStateLock(async () => {
        expect(isStateLockHeld()).toBe(false)
        other = withStateLock(async () => { order.push('other') })
        await other
        order.push('wait done')
      })
      expect(isStateLockHeld()).toBe(true)
      order.push('mine again')
    })
    expect(order).toEqual(['other', 'wait done', 'mine again'])
  })
})

// ── C3: a payment claim needs the shared store when one is configured ───────

describe('C3 payBill\'s per-bill claim fails closed when Redis is configured but failing', () => {
  it('REDIS_URL set and Redis failing or unreachable: the claim is refused; once back, it works', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    const { markOnce } = await import('@/lib/one-use')
    fake.r.mode = 'failing'
    expect(await markOnce('payBill', 'res_1:0', 60_000)).toBe(false)
    fake.r.mode = 'down'
    expect(await markOnce('payBill', 'res_1:0', 60_000)).toBe(false)
    fake.r.mode = 'up'
    expect(await markOnce('payBill', 'res_1:0', 60_000)).toBe(true)
    expect(await markOnce('payBill', 'res_1:0', 60_000)).toBe(false)
  })

  it('two instances (empty memories) with Redis failing: neither claims the bill', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    await import('@/lib/payments/claim-server')
    const { paymentClaims } = await import('@/lib/payments/claim')
    fake.r.mode = 'failing'
    expect(await paymentClaims().claim('res_2:0', 60_000)).toBe(false)
    globalThis.__oneUse = undefined
    expect(await paymentClaims().claim('res_2:0', 60_000)).toBe(false)
  })

  it('without REDIS_URL (one instance), the in-process claim still works', async () => {
    const { markOnce } = await import('@/lib/one-use')
    expect(await markOnce('payBill', 'res_3:0', 60_000)).toBe(true)
    expect(await markOnce('payBill', 'res_3:0', 60_000)).toBe(false)
  })
})

// ── C1: parallel attachment uploads keep every attachment listed ────────────

describe('C1 parallel attachment uploads do not overwrite each other\'s metadata', () => {
  it('screenshot, before and after uploaded at once (Redis-backed store): all three listed', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    fake.r.mode = 'up'
    // JS stand-ins for lib/bugreports.ts's insert and attachment scripts
    // (the scripts themselves run in tests/integration/redis-live.test.ts).
    fake.r.scripts.push({ match: "redis.call('LRANGE', KEYS[1], 0, -1)", run: (keys, args, r) => {
      r.strings.set(keys[2], args[2]); (r.lists.get(keys[0]) ?? r.lists.set(keys[0], []).get(keys[0])!).unshift(args[0]); return [1]
    } })
    fake.r.scripts.push({ match: "cjson.decode(s)['finalized']", run: (keys, args, r) => {
      const s = r.strings.get(keys[0]); if (!s || JSON.parse(s).finalized) return 0
      if (!r.hashes.has(keys[1])) r.hashes.set(keys[1], new Map())
      r.hashes.get(keys[1])!.set(args[0], args[1]); return 1
    } })
    const { submitBugReport, addAttachment } = await import('@/lib/bugreport/server')
    const { findBugReport } = await import('@/lib/bugreports')
    const r = await submitBugReport({ id: 'u_alice', role: 'customer', displayName: 'Alice' } as Any, JSON.stringify({ ...BUG_REPORT_FIXTURE, screenshot: undefined }))
    if (!r.ok) throw new Error(r.message)
    globalThis.__bugReports = [] // another instance: nothing in this one's memory
    const png = Buffer.from('89504e470d0a1a0a0000', 'hex')
    const outs = await Promise.all((['screenshot', 'before', 'after'] as const).map((k) => addAttachment(r.report.id, k, r.uploadToken, 'image/png', png)))
    expect(outs.every((o) => o.ok)).toBe(true)
    const stored = await findBugReport(r.report.id)
    expect(stored?.attachments.map((a) => a.kind).sort()).toEqual(['after', 'before', 'screenshot'])
  })

  it('the package core, with a store that reads copies: all listed', async () => {
    const { addAttachment, memoryAttachmentStore } = await import('@navwebmcp/bug-reporter-server')
    let saved = JSON.stringify({ id: 'bug_c1', attachments: [], finalized: false })
    const store = {
      add: () => undefined,
      get: async () => { await new Promise((res) => setTimeout(res, 5)); return JSON.parse(saved) },
      update: async (rep: Any) => { await new Promise((res) => setTimeout(res, 5)); saved = JSON.stringify(rep) },
    }
    const deps: Any = { store, attachments: memoryAttachmentStore(), tokens: { sign: () => 't', verify: () => true }, sinks: [], maxBodyBytes: 1e6 }
    const png = Buffer.from('89504e470d0a1a0a0000', 'hex')
    await Promise.all((['screenshot', 'before', 'after'] as const).map((k) => addAttachment(deps, 'bug_c1', k, 't', 'image/png', png)))
    expect(JSON.parse(saved).attachments.map((a: Any) => a.kind).sort()).toEqual(['after', 'before', 'screenshot'])
  })
})

// ── C2: the cron sweep initialises the server before draining ───────────────

describe('C2 /api/cron/webhooks on a cold instance', () => {
  it('importing the route alone fills the registry and installs the shared event log and cursor key', async () => {
    vi.resetModules()
    ;(globalThis as Any).__eventsPort = undefined
    ;(globalThis as Any).__confirmationPort = undefined
    await import('@/app/api/cron/webhooks/route')
    expect((globalThis as Any).__eventsPort).toBeDefined()
    expect((globalThis as Any).__confirmationPort).toBeDefined()
    const { getOpByName } = await import('@navwebmcp/server')
    expect(getOpByName().get('listReservations')).toBeDefined()
  })
})
