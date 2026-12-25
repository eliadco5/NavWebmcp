// @vitest-environment node
// The 2026-12-25 scan and the Copilot review of PR 6
// (docs/plans/security-remediation-2.md): the Medium findings. Each block
// names its ledger row (S = scan, C = Copilot comment).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import crypto from 'node:crypto'
import { fakeRedisModule } from '@/tests/helpers/fake-redis'
import { BUG_REPORT_FIXTURE } from '@/tests/fixtures/bugReport'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

const fake = await vi.hoisted(async () => {
  const { newFakeRedis: make } = await import('@/tests/helpers/fake-redis')
  return { r: make() }
})
vi.mock('@/lib/shared-state/redis', () => fakeRedisModule(fake.r))

const { jar, redirects } = vi.hoisted(() => ({ jar: new Map<string, string>(), redirects: [] as string[] }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))
vi.mock('next/navigation', async (orig) => ({
  ...(await orig<object>()),
  redirect: (to: string) => { redirects.push(to); throw new Error(`NEXT_REDIRECT ${to}`) },
}))

const net = vi.hoisted(() => ({ impl: undefined as undefined | ((url: URL, init: Any) => Promise<Any>) }))
vi.mock('@/lib/net/guarded-fetch', async (orig) => {
  const real = await orig<Any>()
  return { ...real, guardedRequest: (url: URL, init: Any) => (net.impl ? net.impl(url, init) : real.guardedRequest(url, init)) }
})

const ORIGIN = 'http://localhost'
const ENV = ['REDIS_URL', 'APP_BASE_URL', 'MAX_SECTION_BYTES', 'MAX_AGENT_CLIENTS_PER_USER', 'MAX_AGENT_CLIENTS_PER_HOUR', 'AUDIT_RETENTION_DAYS']
const saved: Record<string, string | undefined> = {}

beforeEach(async () => {
  jar.clear()
  redirects.length = 0
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.REDIS_URL
  process.env.APP_BASE_URL = ORIGIN
  fake.r.reset()
  await import('@/lib/operations/server')
  await import('@/lib/audit')
})
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  vi.restoreAllMocks()
})

async function signIn(userId: string) {
  const { createSession, newSessionId } = await import('@/lib/auth-tokens')
  const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
  const { startSession } = await import('@/lib/management/auth')
  const sid = newSessionId()
  await startSession(sid, getUserById(userId)!)
  jar.set(SESSION_COOKIE, createSession(getUserById(userId)!, sid))
  return sid
}
const agentCtx = (userId: string, role: 'customer' | 'support' | 'admin', extra: Record<string, unknown> = {}) => ({
  userId, role, token: 't', actor: { type: 'agent', userId, role, assurance: 'verified', agent: { clientId: `c_${userId}` } },
  meta: { requestId: crypto.randomUUID(), channel: 'mcp' }, ...extra,
}) as Any

async function bookFor(userId: string) {
  const { execute } = await import('@navwebmcp/server')
  for (let i = 1; i < 30; i++) {
    const d = new Date(); d.setDate(d.getDate() + i)
    const date = d.toISOString().slice(0, 10)
    const s = (await execute('searchAvailability', { date, partySize: 2 }, { userId, role: 'customer', token: '' })) as Any
    for (const slot of s.data?.slots ?? []) {
      const r = (await execute('book', { date, time: slot.time, partySize: 2, name: 'Scan two' }, { userId, role: 'customer', token: '' })) as Any
      if (r.success) return r.data.reservation.id as string
    }
  }
  throw new Error('could not book')
}

// ── S3: a hidden name is answered like a made-up one, whatever the padding ──

describe('S3 a hidden internal operation is indistinguishable from a made-up name', () => {
  it('invoke with the name after 64 K of padding: same error for getStoreStats and a made-up name', async () => {
    const { execute } = await import('@navwebmcp/server')
    const pad = 'x'.repeat(70_000)
    const answer = async (name: string) => {
      const r = (await execute('invoke', { args: { pad }, name } as Any, agentCtx('u_alice', 'customer'))) as Any
      return JSON.stringify(r.error ?? r).replaceAll(name, 'NAME').replace(/"(requestId|callId)":"[^"]+"/g, '')
    }
    expect(await answer('getStoreStats')).toBe(await answer('getStoreStatz'))
  })

  it('nested and batched, with the name last: still identical', async () => {
    const { execute } = await import('@navwebmcp/server')
    const pad = Array.from({ length: 2000 }, (_, i) => ({ k: `${i}`.padStart(40, '0') }))
    const answer = async (name: string) => {
      const r = (await execute('invoke', { calls: [{ name: 'invoke', args: { calls: [{ name: 'getWaitTime', args: { pad } }, { name, args: {} }] } }] } as Any, agentCtx('u_alice', 'customer'))) as Any
      return JSON.stringify(r).replaceAll(name, 'NAME').replace(/"(requestId|callId)":"[^"]+"/g, '')
    }
    expect(await answer('getStoreStats')).toBe(await answer('getStoreStatz'))
  })
})

// ── S4: retention never signs a floor over an unauthorised deletion ────────

describe('S4 the retention pass raises the floor only past events it verified as expired', () => {
  const body = (i: number, ts: string) => ({
    v: 1 as const, id: `r${i}-${crypto.randomUUID()}`, ts, category: 'operation' as const, action: 'op', outcome: 'success' as const, channel: 'ui' as const,
    actor: { type: 'human' as const, userId: 'u_alice', role: 'customer' as const, assurance: 'asserted' as const },
  })

  it('oldest events deleted while still inside retention: a retention pass does not hide it (prefix_missing)', async () => {
    globalThis.__auditStore = undefined
    process.env.AUDIT_RETENTION_DAYS = '30'
    const store = await import('@/lib/audit/store')
    for (let i = 0; i < 6; i++) await store.appendAuditEvent(body(i, new Date().toISOString()))
    await store.enforceRetention()
    globalThis.__auditStore!.events.splice(0, 3) // removed without authority
    await store.enforceRetention()
    expect(await store.verifyAuditChain()).toMatchObject({ ok: false, problem: 'prefix_missing' })
  })

  it('a real expiry still passes', async () => {
    globalThis.__auditStore = undefined
    process.env.AUDIT_RETENTION_DAYS = '1'
    const store = await import('@/lib/audit/store')
    const old = new Date(Date.now() - 5 * 86_400_000).toISOString()
    for (let i = 0; i < 4; i++) await store.appendAuditEvent(body(i, old))
    for (let i = 4; i < 7; i++) await store.appendAuditEvent(body(i, new Date().toISOString()))
    expect((await store.enforceRetention()).trimmed).toBe(4)
    expect(await store.verifyAuditChain()).toMatchObject({ ok: true })
  })
})

// ── S5: a committed write is recorded as done, even past the size budget ──

describe('S5 the result-size budget never records a committed write as failed', () => {
  it('a parallel batch past the budget: the write\'s audit event is success with its target; the caller is told it was done', async () => {
    const { execute, FANOUT } = await import('@navwebmcp/server')
    const was = FANOUT.maxResultBytes
    FANOUT.maxResultBytes = 50
    try {
      const email = `scan2-${crypto.randomUUID()}@example.com`
      const r = (await execute('invoke', { calls: [
        { name: 'listReservations', args: {}, parallelSafe: true },
        { name: 'createGuest', args: { name: 'Budget Test', email, phone: '+1 555 0100' }, parallelSafe: true },
      ] } as Any, agentCtx('u_bob', 'admin'))) as Any
      const item = r.data.results[1]
      expect(item.success).toBe(true)
      const { crmGuests } = await import('@/lib/seed')
      const created = [...crmGuests().values()].find((g) => g.email === email)!
      expect(created).toBeDefined()
      const { queryAudit } = await import('@/lib/audit')
      const ev = (await queryAudit({ action: 'createGuest', limit: 50 })).events[0]
      expect(ev).toMatchObject({ outcome: 'success', target: { type: 'guest', id: created.guestId } })
    } finally {
      FANOUT.maxResultBytes = was
    }
  })
})

// ── S6 + C11: the bounded audit writer, fair across sources ────────────────

describe('S6 one anonymous source cannot spend everyone\'s audit budget', () => {
  it('after 1000 rejected tokens from one address: another address\'s failed sign-in and a signed-in refusal are written in full', async () => {
    globalThis.__rateLimits = undefined
    globalThis.__auditSuppressed = undefined
    const { auditTokenRejection, auditSignInFailure, auditRouteRefusal } = await import('@/lib/audit/refusals')
    for (let i = 0; i < 1000; i++) await auditTokenRejection({ surface: 'mcp', rejection: { kind: 'agent', reason: 'malformed' } as Any, ip: '203.0.113.9' })
    const marker = crypto.randomUUID()
    await auditSignInFailure({ errorCode: 'BAD_CREDENTIALS', ip: '198.51.100.7', userAgent: marker })
    await auditRouteRefusal({ action: 'admin.users_list', errorCode: 'FORBIDDEN', actor: { type: 'human', userId: 'u_alice', role: 'customer', assurance: 'asserted', sessionId: marker } as Any })
    const { queryAudit } = await import('@/lib/audit')
    const evs = (await queryAudit({ limit: 500 })).events
    expect(evs.some((e: Any) => e.action === 'auth.login' && e.ip === '198.51.100.7')).toBe(true)
    expect(evs.some((e: Any) => e.action === 'admin.users_list' && e.actor.sessionId === marker)).toBe(true)
  })
})

describe('C11 draining the suppression summaries is bounded', () => {
  it('2000 sources waiting for a summary: one allowed write appends a handful of events, not thousands', async () => {
    globalThis.__rateLimits = undefined
    const old = new Date(Date.now() - 5 * 60_000).toISOString()
    globalThis.__auditSuppressed = new Map(Array.from({ length: 2000 }, (_, i) => [`signin:10.0.${i >> 8}.${i & 255}`, { count: 7, since: old, action: 'auth.login' }]))
    const store = await import('@/lib/audit/store')
    const before = (await store.queryAudit({ limit: 1 })).events[0]?.seq ?? 0
    const { auditSignInFailure } = await import('@/lib/audit/refusals')
    await auditSignInFailure({ errorCode: 'BAD_CREDENTIALS', ip: '192.0.2.200' })
    const after = (await store.queryAudit({ limit: 1 })).events[0]?.seq ?? 0
    expect(after - before).toBeLessThanOrEqual(3)
    const summary = (await store.queryAudit({ action: 'audit.suppressed', limit: 5 })).events[0] as Any
    expect(summary.output.count ?? summary.output.total).toBeGreaterThanOrEqual(2000 * 7)
  })
})

// ── S7 (+ re-check of the 12-24 finding): no usable token reaches the page agent at any depth ──

function tokensIn(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach((x) => tokensIn(x, out))
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (k === 'confirmation' && x && typeof x === 'object' && typeof (x as Any).token === 'string') out.push((x as Any).token)
      tokensIn(x, out)
    }
  }
  return out
}

describe('S7 nested batch invoke never returns a confirmation token to the in-page agent', () => {
  const call = async (body: unknown) => {
    const { POST } = await import('@/app/api/call/route')
    const res = await POST(new Request(`${ORIGIN}/api/call`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN, 'x-navwebmcp-channel': 'webmcp' }, body: JSON.stringify(body),
    }) as Any)
    return res.json()
  }

  it('a batch inside a batch, and a dry run inside an inner batch: no token anywhere', async () => {
    await signIn('u_alice')
    const id = await bookFor('u_alice')
    const nested = await call({ name: 'invoke', params: { calls: [{ name: 'invoke', args: { calls: [{ name: 'cancelReservation', args: { reservationId: id } }] } }] } })
    expect(tokensIn(nested)).toEqual([])
    const dry = await call({ name: 'invoke', params: { calls: [{ name: 'invoke', args: { calls: [{ name: 'cancelReservation', args: { reservationId: id, dryRun: true } }] } }] } })
    expect(tokensIn(dry)).toEqual([])
    const single = await call({ name: 'invoke', params: { name: 'invoke', args: { name: 'cancelReservation', args: { reservationId: id } } } })
    expect(tokensIn(single)).toEqual([])
  })

  it('the server mints none for the page agent below the top level (execute, not the route)', async () => {
    const { execute } = await import('@navwebmcp/server')
    const id = await bookFor('u_alice')
    const ctx = { ...agentCtx('u_alice', 'customer'), meta: { requestId: crypto.randomUUID(), channel: 'webmcp' } }
    const r = await execute('invoke', { calls: [{ name: 'invoke', args: { calls: [{ name: 'cancelReservation', args: { reservationId: id } }] } }] } as Any, ctx)
    expect(tokensIn(r)).toEqual([])
  })

  it('a direct call of the write still returns the token the page dialog needs', async () => {
    await signIn('u_alice')
    const id = await bookFor('u_alice')
    const direct = await call({ name: 'cancelReservation', params: { reservationId: id } })
    expect(direct.error?.code).toBe('CONFIRMATION_REQUIRED')
    expect(tokensIn(direct)).toHaveLength(1)
  })
})

// ── S9: one reporter holds only a share of the bug-report store ────────────

describe('S9 one reporter cannot fill the bug report store', () => {
  it('after one account submits more than 50 reports, another account with none can still submit', async () => {
    globalThis.__bugReports = []
    const { submitBugReport } = await import('@/lib/bugreport/server')
    const { listStoredBugReports, MAX_BUG_REPORTS, MAX_REPORTS_PER_REPORTER } = await import('@/lib/bugreports') as Any
    const a = { id: 'u_alice', role: 'customer', displayName: 'Alice' } as Any
    const body = JSON.stringify({ ...BUG_REPORT_FIXTURE, screenshot: undefined })
    for (let i = 0; i < MAX_BUG_REPORTS + 5; i++) expect((await submitBugReport(a, body)).ok).toBe(true)
    const mine = (await listStoredBugReports()).filter((r: Any) => r.reporter.userId === 'u_alice')
    expect(mine.length).toBeLessThanOrEqual(MAX_REPORTS_PER_REPORTER)
    expect(MAX_REPORTS_PER_REPORTER).toBeLessThan(MAX_BUG_REPORTS)
    const b = await submitBugReport({ id: 'u_carol', role: 'support', displayName: 'Carol' } as Any, body)
    expect(b.ok).toBe(true)
  })
})

// ── S11 (re-checked): bytes, not only counts, bound each whole-state section ─

describe('S11 staff collections are bounded in bytes too', () => {
  it('filling communications with maximal text stops at the section\'s byte ceiling; other sections keep working', async () => {
    process.env.MAX_SECTION_BYTES = '200000'
    const { execute } = await import('@navwebmcp/server')
    const { crmCommunications } = await import('@/lib/seed')
    const { jsonSize } = await import('@navwebmcp/server')
    let refused: Any
    for (let i = 0; i < 400 && !refused; i++) {
      const r = (await execute('logCommunication', { guestId: 'g_001', type: 'note', subject: 'Fill', body: 'y'.repeat(1900) }, agentCtx('u_bob', 'admin'))) as Any
      if (!r.success) refused = r
    }
    expect(refused?.error?.code).toBe('LIMIT_REACHED')
    expect(jsonSize([...crmCommunications()])).toBeLessThanOrEqual(200_000 + 4_000)
    const task = (await execute('createTask', { title: 'Still works', department: 'front desk', priority: 'low' } as Any, agentCtx('u_bob', 'admin'))) as Any
    expect(task.success).toBe(true)
  })

  it('an admin can prune old communications, notes and inspections; the health check shows each section\'s size', async () => {
    await signIn('u_bob')
    const { POST } = await import('@/app/api/admin/records/prune/route')
    const res = await POST(new Request(`${ORIGIN}/api/admin/records/prune`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: JSON.stringify({ collection: 'crmCommunications', olderThanDays: 0 }),
    }) as Any)
    expect(res.status).toBe(200)
    const { crmCommunications } = await import('@/lib/seed')
    expect(crmCommunications().length).toBe(0)
    const { GET } = await import('@/app/api/admin/health/route')
    const h = await (await GET(new Request(`${ORIGIN}/api/admin/health`) as Any)).json()
    expect(h.data.sharedState.crmCommunications).toMatchObject({ bytes: expect.any(Number), maxBytes: expect.any(Number) })
  })
})

// ── C8: an oversized chunked bug report is answered 413, not left hanging ──

describe('C8 POST /api/bug-report with a chunked body over the cap', () => {
  it('answers 413 promptly', async () => {
    await signIn('u_alice')
    const { POST } = await import('@/app/api/bug-report/route')
    const chunk = new TextEncoder().encode('x'.repeat(64 * 1024))
    let sent = 0
    const body = new ReadableStream({ pull(c) { if (sent++ > 200) c.close(); else c.enqueue(chunk) } })
    const req = new Request(`${ORIGIN}/api/bug-report`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body, duplex: 'half' } as Any)
    const res = await Promise.race([POST(req as Any), new Promise<'hung'>((r) => setTimeout(() => r('hung'), 3000))])
    expect(res).not.toBe('hung')
    expect((res as Response).status).toBe(413)
  })
})

// ── C9: the cron sweep stops in time to save delivery state ────────────────

describe('C9 drainDue honours an absolute deadline', () => {
  it('a deadline already near: no POST is started', async () => {
    const deliver = await import('@/lib/events/webhooks/deliver')
    const posts: string[] = []
    net.impl = async (u) => { posts.push(String(u)); return { status: 200, body: '{}' } }
    const drained = await (deliver.drainDue as Any)(20, Date.now(), Date.now() + 1000)
    net.impl = undefined
    expect(posts).toHaveLength(0)
    expect(drained).toBe(0)
    expect(deliver.drainDue.length).toBeGreaterThanOrEqual(0)
    const src = (await import('node:fs')).readFileSync('app/api/cron/webhooks/route.ts', 'utf8')
    expect(src).toMatch(/drainDue\(\s*20\s*,\s*[^,]+,\s*deadline\s*\)/)
  })
})

// ── C10: a signed but revoked cookie doesn't loop between login and approval ─

describe('C10 /login with a signed-but-revoked session cookie', () => {
  it('shows the form instead of redirecting back', async () => {
    const sid = await signIn('u_alice')
    const { endSession } = await import('@/lib/management/auth')
    await endSession(sid, 'revoked', 'u_bob')
    const { signedInRedirect } = await import('@/lib/access/login-redirect')
    expect(await signedInRedirect('/approve/abc')).toBeNull()
  })

  it('a live session still skips the form, and the page uses the live check', async () => {
    await signIn('u_alice')
    const { signedInRedirect } = await import('@/lib/access/login-redirect')
    expect(await signedInRedirect('/approve/abc')).toBe('/approve/abc')
    const src = (await import('node:fs')).readFileSync('app/login/page.tsx', 'utf8')
    expect(src).toMatch(/signedInRedirect\(/)
    expect(src).not.toMatch(/userForSession\(/)
  })
})

// ── C14: the verification lease outlasts the verification POST ──────────────

describe('C14 one verification challenge per (principal, url) at a time', () => {
  it('a second subscription 3.2 s into a slow first verification sends no second challenge', { timeout: 15_000 }, async () => {
    globalThis.__webhookMemory = undefined
    let challenges = 0
    net.impl = async (_u, init) => {
      if (String(init?.body ?? '').includes('verification')) challenges++
      await new Promise((r) => setTimeout(r, 4000))
      return { status: 500, body: '{}' }
    }
    const { verifyEndpoint } = await import('@/lib/events/webhooks/verify')
    const target = { id: 'sub_a', principal: 'u_alice', url: 'https://hooks.example.com/x', secret: `whsec_${crypto.randomBytes(32).toString('base64')}` } as Any
    const first = verifyEndpoint(target)
    await new Promise((r) => setTimeout(r, 3200))
    const second = await verifyEndpoint({ ...target, id: 'sub_b' })
    await first
    net.impl = undefined
    expect(second.verified).toBe(false)
    expect(challenges).toBe(1)
  })
})

// ── C15: the live-client cap holds under parallel creation ─────────────────

describe('C15 agent-client creation reserves a slot atomically', () => {
  it('19 live of 20, five parallel creations: exactly one succeeds', async () => {
    process.env.MAX_AGENT_CLIENTS_PER_USER = '20'
    process.env.MAX_AGENT_CLIENTS_PER_HOUR = '1000'
    globalThis.__rateLimits = undefined
    globalThis.__mgmtRecords = undefined
    const { recordClient } = await import('@/lib/management/sessions')
    for (let i = 0; i < 19; i++) await recordClient({ clientId: `c_live${i}`, userId: 'u_carol', role: 'support', kind: 'connected', createdAt: new Date().toISOString() } as Any)
    await signIn('u_carol')
    const { POST } = await import('@/app/api/agent-clients/route')
    const res = await Promise.all(Array.from({ length: 5 }, () => POST(new Request(`${ORIGIN}/api/agent-clients`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: JSON.stringify({ label: 'parallel' }),
    }) as Any)))
    expect(res.filter((r) => r.status === 200)).toHaveLength(1)
  })
})

// ── C16: a rate-limit window's key always expires ──────────────────────────

describe('C16 INCR and the expiry are one atomic step', () => {
  it('even when a separate PEXPIRE would fail, the window key has its expiry', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    fake.r.mode = 'up'
    const real = fake.r.client.pExpire
    fake.r.client.pExpire = async () => { throw new Error('connection lost between INCR and PEXPIRE') }
    try {
      const { consumeRateLimit } = await import('@/lib/rate-limit')
      await consumeRateLimit('c16', 5, 60)
      const key = [...fake.r.strings.keys()].find((k) => k.includes(':c16:'))!
      expect(key).toBeDefined()
      expect(fake.r.ttl.get(key)).toBeGreaterThan(0)
    } finally {
      fake.r.client.pExpire = real
    }
  })
})
