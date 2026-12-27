// @vitest-environment node
// The Copilot review of priority-hospitality/NavWebmcp PR 7 (the 3.13.2 sync),
// rows R1–R20 of docs/plans/security-remediation-2.md's PR 7 section. R3 is
// answered by the mirror's shared lock (recordClientWithinQuota), which keeps no
// counter. Webhook rows are in pr7-webhooks.test.ts, Redis-script rows in
// tests/integration/redis-live.test.ts.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import crypto from 'node:crypto'
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import { fakeRedisModule } from '@/tests/helpers/fake-redis'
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

const ENV = ['REDIS_URL', 'APP_BASE_URL', 'AUDIT_RETENTION_DAYS', 'MAX_ACTIVE_RESERVATIONS', 'CONFIRMATION_SITE_WAIT_MS']
const saved: Record<string, string | undefined> = {}
let client: Client | undefined

beforeEach(async () => {
  jar.clear()
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.REDIS_URL
  process.env.APP_BASE_URL = 'http://localhost'
  fake.r.reset()
  await import('@/lib/operations/server')
  await import('@/lib/audit')
})
afterEach(async () => {
  await client?.close()
  client = undefined
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  vi.restoreAllMocks()
})

const agentCtx = (userId: string, role: 'customer' | 'support' | 'admin') => ({
  userId, role, token: 't', actor: { type: 'agent', userId, role, assurance: 'verified', agent: { clientId: `c_${userId}` } },
  meta: { requestId: crypto.randomUUID(), channel: 'mcp' },
}) as Any

/** The shared-state compare-and-set, as lib/shared-state's script does it; `fail` makes every save lose. */
function casStandIn(fail = false) {
  fake.r.scripts.push({ match: "local v = tonumber(redis.call('GET', KEYS[2])", run: (keys, args, r) => {
    const v = Number(r.strings.get(keys[1]) ?? 0)
    if (fail || v !== Number(args[0])) return [0, r.strings.get(keys[0]) ?? null, v + (fail ? 1 : 0)]
    r.strings.set(keys[0], args[1]); r.strings.set(keys[1], String(v + 1)); return [1, null, v + 1]
  } })
}
/** The shared lock's compare-and-delete (lib/shared-lock.ts). */
function unlockStandIn() {
  fake.r.scripts.push({ match: 'redis.call("get", KEYS[1]) == ARGV[1]', run: (keys, args, r) => {
    if (r.strings.get(keys[0]) !== args[0]) return 0
    r.strings.delete(keys[0]); return 1
  } })
}

// ── R1: retention never signs over a gap ────────────────────────────────────

describe('R1 retention stops at a broken link instead of trimming over it', () => {
  it('expired 1–5 with 5 deleted, intact 6 on: after retention, verification still fails', async () => {
    globalThis.__auditStore = undefined
    process.env.AUDIT_RETENTION_DAYS = '1'
    const store = await import('@/lib/audit/store')
    const body = (i: number, ts: string) => ({ v: 1 as const, id: `r1-${i}-${crypto.randomUUID()}`, ts, category: 'operation' as const, action: 'op', outcome: 'success' as const, channel: 'ui' as const, actor: { type: 'human' as const, userId: 'u_alice', role: 'customer' as const, assurance: 'asserted' as const } })
    const old = new Date(Date.now() - 5 * 86_400_000).toISOString()
    for (let i = 1; i <= 5; i++) await store.appendAuditEvent(body(i, old))
    for (let i = 6; i <= 8; i++) await store.appendAuditEvent(body(i, new Date().toISOString()))
    globalThis.__auditStore!.events = globalThis.__auditStore!.events.filter((e) => e.seq !== 5)
    await store.enforceRetention()
    expect((await store.verifyAuditChain()).ok).toBe(false)
  })
})

// ── R4: IPv6 addresses are classified by their bytes ────────────────────────

describe('R4 private IPv6 destinations are refused however they are written', () => {
  it('::ffff:7f00:1 (a mapped 127.0.0.1, as URL parsing writes it) and friends are private', async () => {
    const { privateAddress } = await import('@/lib/net/guarded-fetch')
    for (const ip of ['::ffff:7f00:1', '::ffff:127.0.0.1', '::ffff:a00:1', '0:0:0:0:0:ffff:c0a8:101', '::1', 'fd12::1', 'fe80::1%eth0']) {
      expect(privateAddress(ip), ip).toBe(true)
    }
    expect(privateAddress('2606:4700:4700::1111')).toBe(false)
    expect(privateAddress('::ffff:808:808')).toBe(false)
  })
})

// ── R5 + R6: saving before yielding; the booking lock ───────────────────────

describe('R5 nothing reloads over, or reports, changes that were not saved', () => {
  // Scan 2026-12-27 (S1): a failed save now refuses the wait (StateNotSaved)
  // instead of waiting with the lock held; the change is still kept.
  it('outsideStateLock with a save that fails: never waits unlocked, and keeps this request\'s change', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    fake.r.mode = 'up'
    casStandIn(true)
    const { withSharedState, outsideStateLock, keyFor } = await import('@/lib/shared-state')
    const { isStateLockHeld } = await import('@/lib/shared-state/mutex')
    const { shiftNotes } = await import('@/lib/seed/frontoffice')
    const marker = `r5-${crypto.randomUUID()}`
    let heldDuringWait: boolean | undefined
    await withSharedState(async () => {
      shiftNotes().push({ id: marker, note: 'unsaved', author: 'u_bob', createdAt: new Date().toISOString(), date: new Date().toISOString().slice(0, 10) } as Any)
      // Another instance saved its own version meanwhile.
      fake.r.strings.set(keyFor('shiftNotes'), JSON.stringify([]))
      await outsideStateLock(async () => { heldDuringWait = isStateLockHeld() }).catch(() => undefined)
      expect(shiftNotes().some((n) => n.id === marker)).toBe(true)
    })()
    expect(heldDuringWait).toBeUndefined()
  })

  it('a customer booking whose save fails is refused (retryable), not reported as made', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    fake.r.mode = 'up'
    casStandIn(true)
    unlockStandIn()
    const { withSharedState } = await import('@/lib/shared-state')
    const { execute } = await import('@navwebmcp/server')
    const { store } = await import('@/lib/store')
    const d = new Date(); d.setDate(d.getDate() + 5)
    const s = (await execute('searchAvailability', { date: d.toISOString().slice(0, 10), partySize: 2 }, agentCtx('u_alice', 'customer'))) as Any
    const slotId = s.data.slots[0].id
    const r = await withSharedState(async () => execute('createReservation', { slotId, name: 'R5', partySize: 2 }, agentCtx('u_alice', 'customer')))() as Any
    expect(r.success).toBe(false)
    expect(r.error.retryable).toBe(true)
    expect(store.getReservations('u_alice').some((x) => x.name === 'R5')).toBe(false)
  })
})

describe('R6 the booking lock is released only by its owner, atomically', () => {
  it('another instance retaking an expired lock between our check and delete keeps it', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    process.env.MAX_ACTIVE_RESERVATIONS = '50'
    fake.r.mode = 'up'
    casStandIn()
    unlockStandIn()
    let othersLock: string | undefined
    const get = fake.r.client.get
    fake.r.client.get = async (k: string) => {
      const v = await get(k)
      // Our lease expires right after we read it, and another instance takes it.
      if (/lock/.test(k) && /booking/.test(k) && v) { othersLock = k; fake.r.strings.set(k, 'another-instance') }
      return v
    }
    try {
      const { withSharedState } = await import('@/lib/shared-state')
      const { execute } = await import('@navwebmcp/server')
      const d = new Date(); d.setDate(d.getDate() + 6)
      const s = (await execute('searchAvailability', { date: d.toISOString().slice(0, 10), partySize: 2 }, agentCtx('u_alice', 'customer'))) as Any
      await withSharedState(async () => execute('createReservation', { slotId: s.data.slots[0].id, name: 'R6', partySize: 2 }, agentCtx('u_alice', 'customer')))()
      if (othersLock) expect(fake.r.strings.get(othersLock)).toBe('another-instance')
    } finally {
      fake.r.client.get = get
    }
  })
})

// ── R7: redaction coverage kept while scanning stays linear ─────────────────

describe('R7 a JWT or app token right after a hyphen is still redacted', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1X2FsaWNlIn0.c2lnbmF0dXJlc2lnbmF0dXJl'
  const app = 'ab1.dV9hbGljZS5jdXN0b21lci4xNzAw.c2lnbmF0dXJlc2lnbmF0dXJlc2ln'
  it('id-<jwt>, key-<app token>, and the plain forms', async () => {
    const { scrubSecretValue } = await import('@navwebmcp/bug-reporter/schema')
    const { APP_SECRET_PATTERNS } = await import('@/lib/bugreport/secret-patterns')
    const out = JSON.stringify(scrubSecretValue({ a: `id-${jwt}`, b: `key-${app}`, c: jwt, d: `x ${app} y`, e: `session_${jwt}` }, APP_SECRET_PATTERNS))
    expect(out).not.toContain('eyJzdWIiOiJ1X2FsaWNlIn0')
    expect(out).not.toContain('dV9hbGljZS5jdXN0b21lci4xNzAw')
  })
  it('still linear: 512 KB of "-eyJ" with no dot in milliseconds', async () => {
    const { scrubSecretValue } = await import('@navwebmcp/bug-reporter/schema')
    const t = performance.now()
    scrubSecretValue({ s: '-eyJ'.repeat(130_000) })
    expect(performance.now() - t).toBeLessThan(250)
  }, 120_000)
})

// ── R9: no replay of a batch that may have written ──────────────────────────

describe('R9 a batch holding a nested dispatcher that wrote is not replayed for an approval', () => {
  it('invoke(logCommunication) nested, next to a refund needing the site: the note is written once', async () => {
    process.env.CONFIRMATION_SITE_WAIT_MS = '100'
    const { resetMemoryApprovals } = await import('@navwebmcp/server')
    resetMemoryApprovals()
    const { createSession, newSessionId } = await import('@/lib/auth-tokens')
    const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
    jar.set(SESSION_COOKIE, createSession(getUserById('u_bob')!, newSessionId()))
    await import('@/lib/operations/index')
    const { registerMcpTools, withMcpAuthRole } = await import('@/lib/adapters/mcp')
    const server = new McpServer({ name: 't', version: '0' })
    await withMcpAuthRole(async () => { registerMcpTools(server); return new Response() }, () => 'admin', () => 'tok_bob')(new Request('http://x/api/mcp'))
    const [a, b] = InMemoryTransport.createLinkedPair()
    const send = a.send.bind(a)
    a.send = (msg, o) => send(msg, { ...o, authInfo: { token: 'tok_bob', clientId: 'c_bob', scopes: [], extra: { userId: 'u_bob', role: 'admin' } } })
    await server.connect(b)
    client = new Client({ name: 'url-client', version: '1' }, { capabilities: { elicitation: { url: {} } } })
    let asked = 0
    client.setRequestHandler('elicitation/create', async (req: Any) => {
      asked++
      const id = req.params.url.match(/\/approve\/([0-9a-f]{32})$/)?.[1]
      const { POST } = await import('@/app/api/approvals/[id]/route')
      await POST(new Request(`http://localhost/api/approvals/${id}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' }, body: JSON.stringify({ decision: 'approved' }) }), { params: Promise.resolve({ id: id! }) })
      return { action: 'accept' }
    })
    await client.connect(a)
    const subject = `R9 ${crypto.randomUUID()}`
    await client.callTool({ name: 'invoke', arguments: { calls: [
      { name: 'invoke', args: { name: 'logCommunication', args: { guestId: 'g_001', type: 'note', subject, body: 'once' } } },
      { name: 'issueRefund', args: { paymentId: 'pay_001', reason: 'R9 review test', amount: 1 } },
    ] } })
    const { crmCommunications } = await import('@/lib/seed')
    // No approval is asked through the client for this batch (a retry would
    // re-run its write); the agent gets the refund's CONFIRMATION_REQUIRED.
    expect(asked).toBe(0)
    expect(crmCommunications().filter((c) => c.subject === subject)).toHaveLength(1)
  })
})

// ── R11: the approve page reads the session without changing cookies ───────

describe('R11 /approve/[id] uses the read-only live-session check', () => {
  it('readSession, not authenticateSession (which sets and deletes cookies)', async () => {
    const src = (await import('node:fs')).readFileSync('app/approve/[id]/page.tsx', 'utf8')
    expect(src).toMatch(/readSession\(/)
    expect(src).not.toMatch(/authenticateSession\(/)
  })
})

// ── R12–R14: the bug-report store's in-process copy ─────────────────────────

describe('R14 a report Redis no longer holds is gone, whatever this instance remembers', () => {
  it('displaced on Redis, still in memory: findBugReport answers nothing', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    fake.r.mode = 'up'
    await import('@/lib/bugreport/server')
    const { findBugReport } = await import('@/lib/bugreports')
    globalThis.__bugReports = [{ id: 'bug_r14', reporter: { userId: 'u_alice', role: 'customer', displayName: 'A' }, attachments: [] } as Any]
    expect(await findBugReport('bug_r14')).toBeUndefined()
    fake.r.mode = 'failing'
    expect((await findBugReport('bug_r14'))?.id).toBe('bug_r14') // an outage still falls back
  })
})

// ── R16 + R17: the package's submit and upload ───────────────────────────────

describe('R16 an inline screenshot with the attachment store full is a structured refusal', () => {
  it('submit answers 507 instead of throwing', async () => {
    const { submitBugReport, memoryAttachmentStore, memoryReportStore, storeSink } = await import('@navwebmcp/bug-reporter-server')
    const attachments = memoryAttachmentStore({ capBytes: 4 }) // the fixture's screenshot is 10 bytes
    const store = memoryReportStore()
    const deps: Any = { store, attachments, tokens: { sign: () => 't', verify: () => true }, sinks: [storeSink(store, attachments)], maxBodyBytes: 2e6 }
    const out = await submitBugReport(deps, { id: 'u_alice', role: 'customer', displayName: 'A' } as Any, JSON.stringify(BUG_REPORT_FIXTURE)) as Any
    expect(out.ok).toBe(false)
    expect(out.status).toBe(507)
  })
})

describe('R17 an upload that finishes after finalize is refused, not added', () => {
  const png = Buffer.from('89504e470d0a1a0a0000', 'hex')
  for (const atomic of [false, true]) {
    it(atomic ? 'with the store\'s addAttachment' : 'with the read-modify-write fallback', async () => {
      const { addAttachment, memoryAttachmentStore } = await import('@navwebmcp/bug-reporter-server')
      const rep: Any = { id: 'bug_r17', attachments: [], finalized: false }
      let release!: () => void
      const gate = new Promise<void>((r) => { release = r })
      const inner = memoryAttachmentStore()
      const attachments = { put: async (...a: Any[]) => { await gate; return (inner.put as Any)(...a) }, get: inner.get, delete: inner.delete }
      const store: Any = {
        add: () => undefined, get: async () => JSON.parse(JSON.stringify(rep)), update: async (r: Any) => Object.assign(rep, r),
        ...(atomic && { addAttachment: async (_id: string, meta: Any) => { if (rep.finalized) return false; rep.attachments.push(meta); return true } }),
      }
      const deps: Any = { store, attachments, tokens: { sign: () => 't', verify: () => true }, sinks: [], maxBodyBytes: 1e6 }
      const upload = addAttachment(deps, 'bug_r17', 'screenshot', 't', 'image/png', png)
      await new Promise((r) => setTimeout(r, 5))
      rep.finalized = true // finalize ran while the upload was still storing its bytes
      release()
      const out = await upload as Any
      expect(out.ok).toBe(false)
      expect(out.status).toBe(409)
      expect(rep.attachments).toHaveLength(0)
    })
  }
})

// ── R19: discovery sees operations registered later ──────────────────────────

describe('R19 search finds an operation registered after the index was built', () => {
  it('search, register, search again', async () => {
    const { execute, registerOperations, defineOperation, ok } = await import('@navwebmcp/server')
    const ctx = agentCtx('u_bob', 'admin')
    await execute('search', { query: 'zebra telescope' } as Any, ctx)
    registerOperations(defineOperation({
      name: 'zebraTelescopeProbe', title: 'Zebra Telescope Probe', description: 'Look at zebras through a telescope (test only).',
      permission: 'read', roles: ['admin'], module: 'test.probe', tags: ['zebra', 'telescope'], inputSchema: {}, outputSchema: {},
      async handler() { return ok({}) },
    }) as Any)
    const r = await execute('search', { query: 'zebra telescope' } as Any, ctx) as Any
    expect(JSON.stringify(r)).toContain('zebraTelescopeProbe')
  })
})

// ── The self-review of this change (before Copilot) ─────────────────────────

describe('self-review: the booking guard', () => {
  it('another section failing to save does not undo a booking that was saved', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    fake.r.mode = 'up'
    unlockStandIn()
    // booking saves; every other section loses its compare-and-set.
    fake.r.scripts.push({ match: "local v = tonumber(redis.call('GET', KEYS[2])", run: (keys, args, r) => {
      const v = Number(r.strings.get(keys[1]) ?? 0)
      if (!keys[0].endsWith(':booking') || v !== Number(args[0])) return [0, r.strings.get(keys[0]) ?? null, v + 1]
      r.strings.set(keys[0], args[1]); r.strings.set(keys[1], String(v + 1)); return [1, null, v + 1]
    } })
    const { withSharedState } = await import('@/lib/shared-state')
    const { execute } = await import('@navwebmcp/server')
    const { shiftNotes } = await import('@/lib/seed/frontoffice')
    const d = new Date(); d.setDate(d.getDate() + 7)
    const s = (await execute('searchAvailability', { date: d.toISOString().slice(0, 10), partySize: 2 }, agentCtx('u_alice', 'customer'))) as Any
    const r = await withSharedState(async () => {
      shiftNotes().push({ id: `sr-${crypto.randomUUID()}`, note: 'other section', author: 'u_bob', createdAt: new Date().toISOString(), date: d.toISOString().slice(0, 10) } as Any)
      return execute('createReservation', { slotId: s.data.slots[0].id, name: 'SR1', partySize: 2 }, agentCtx('u_alice', 'customer'))
    })() as Any
    expect(r.success).toBe(true)
  })

  it('a second booking for the same person while the lock is taken: refused at once, retryable', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    fake.r.mode = 'up'
    casStandIn()
    unlockStandIn()
    fake.r.strings.set(`webmcp:lock:${process.env.VERCEL_ENV ?? 'dev'}:booking:u_alice`, 'another-instance')
    const { withSharedState } = await import('@/lib/shared-state')
    const { execute } = await import('@navwebmcp/server')
    const d = new Date(); d.setDate(d.getDate() + 8)
    const s = (await execute('searchAvailability', { date: d.toISOString().slice(0, 10), partySize: 2 }, agentCtx('u_alice', 'customer'))) as Any
    const t = performance.now()
    const r = await withSharedState(async () => execute('createReservation', { slotId: s.data.slots[0].id, name: 'SR2', partySize: 2 }, agentCtx('u_alice', 'customer')))() as Any
    expect(performance.now() - t).toBeLessThan(1000)
    expect(r.success).toBe(false)
    expect(r.error.retryable).toBe(true)
  })
})

describe('self-review: readSession during an outage', () => {
  it('Redis configured but failing: not signed in (no throw), so the approve page redirects', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    fake.r.mode = 'failing'
    const { createSession, newSessionId } = await import('@/lib/auth-tokens')
    const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
    const { readSession } = await import('@/lib/management/auth')
    const store = { get: (n: string) => (n === SESSION_COOKIE ? { value: createSession(getUserById('u_alice')!, newSessionId()) } : undefined) }
    await expect(readSession(store as Any)).resolves.toBeNull()
  })
})

describe('self-review: a report only this instance holds', () => {
  it('its Redis insert failed: it stays findable here, and takes attachment entries', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    fake.r.mode = 'up' // no stand-in for the insert script: the eval fails, the report stays in memory
    const { submitBugReport, addAttachment } = await import('@/lib/bugreport/server')
    const { findBugReport } = await import('@/lib/bugreports')
    const r = await submitBugReport({ id: 'u_alice', role: 'customer', displayName: 'A' } as Any, JSON.stringify({ ...BUG_REPORT_FIXTURE, screenshot: undefined }))
    if (!r.ok) throw new Error(r.message)
    expect((await findBugReport(r.report.id))?.id).toBe(r.report.id)
    fake.r.scripts.push({ match: "cjson.decode(s)['finalized']", run: () => 0 })
    const out = await addAttachment(r.report.id, 'screenshot', r.uploadToken, 'image/png', Buffer.from('89504e470d0a1a0a0000', 'hex'))
    expect(out.ok).toBe(true)
  })
})
