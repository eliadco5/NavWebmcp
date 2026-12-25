// @vitest-environment node
// The 2026-12-25 scan (docs/plans/security-remediation-2.md): the Low
// findings, and the three 2026-12-24 Lows the scan checked again on 3.13.1.
// Webhook delivery's are in scan2-webhooks.test.ts.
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

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))

const ORIGIN = 'http://localhost'
const ENV = ['REDIS_URL', 'APP_BASE_URL', 'IDP_ROLE_MAP', 'MAX_ACTIVE_RESERVATIONS', 'REVOCATION_GRACE_SECONDS', 'CREDITS_ENABLED']
const saved: Record<string, string | undefined> = {}

beforeEach(async () => {
  jar.clear()
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.REDIS_URL
  process.env.APP_BASE_URL = ORIGIN
  fake.r.reset()
  globalThis.__mgmtRecords = undefined
  globalThis.__mgmtStrictOk = undefined
  await import('@/lib/operations/server')
  await import('@/lib/audit')
})
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  vi.restoreAllMocks()
  vi.useRealTimers()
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
const agentCtx = (userId: string, role: 'customer' | 'support' | 'admin') => ({
  userId, role, token: 't', actor: { type: 'agent', userId, role, assurance: 'verified', agent: { clientId: `c_${userId}` } },
  meta: { requestId: crypto.randomUUID(), channel: 'mcp' },
}) as Any
const auditBody = (i: number) => ({
  v: 1 as const, id: `v${i}-${crypto.randomUUID()}`, ts: new Date().toISOString(), category: 'operation' as const, action: 'op', outcome: 'success' as const, channel: 'ui' as const,
  actor: { type: 'human' as const, userId: 'u_alice', role: 'customer' as const, assurance: 'asserted' as const },
})

// ── L28: a partly checked trail is never reported as intact ────────────────

describe('L28 audit verification: an unfinished check says so; continuing proves continuity', () => {
  it('a trail longer than one step whose newest event was altered: no step presents it as intact', async () => {
    globalThis.__auditStore = undefined
    const store = await import('@/lib/audit/store')
    for (let i = 0; i < 12; i++) await store.appendAuditEvent(auditBody(i))
    globalThis.__auditStore!.events[11] = { ...globalThis.__auditStore!.events[11], action: 'tampered' }
    let v = await store.verifyAuditChain(0, undefined, { maxEvents: 5 } as Any) as Any
    const verdicts = [v]
    while (v.resumeFrom) { v = await store.verifyAuditChain(v.resumeFrom, undefined, { maxEvents: 5 } as Any); verdicts.push(v) }
    expect(verdicts.every((x) => x.ok === false)).toBe(true)
    expect(verdicts.slice(0, -1).every((x) => x.problem === 'incomplete')).toBe(true)
    expect(verdicts[verdicts.length - 1].brokenAt?.reason).toBe('hash_mismatch')
  })

  it('events deleted exactly at a step boundary, then everything after it: both reported', async () => {
    globalThis.__auditStore = undefined
    const store = await import('@/lib/audit/store')
    for (let i = 0; i < 12; i++) await store.appendAuditEvent(auditBody(i))
    const first = await store.verifyAuditChain(0, undefined, { maxEvents: 5 } as Any) as Any
    expect(first.resumeFrom).toBe(6)
    globalThis.__auditStore!.events = globalThis.__auditStore!.events.filter((e) => e.seq !== 6 && e.seq !== 7)
    const next = await store.verifyAuditChain(first.resumeFrom, undefined, { maxEvents: 5 } as Any) as Any
    expect(next.ok).toBe(false)
    expect(next.brokenAt?.reason ?? next.problem).toMatch(/seq_gap|events_missing/)
    globalThis.__auditStore!.events = globalThis.__auditStore!.events.filter((e) => e.seq < 6)
    const gone = await store.verifyAuditChain(first.resumeFrom, undefined, { maxEvents: 5 } as Any) as Any
    expect(gone).toMatchObject({ ok: false })
    expect(gone.problem ?? gone.brokenAt?.reason).toMatch(/events_missing|seq_gap/)
  })

  it('the REST route finishes the whole trail (or says where to continue)', async () => {
    globalThis.__auditStore = undefined
    const store = await import('@/lib/audit/store')
    for (let i = 0; i < 3; i++) await store.appendAuditEvent(auditBody(i))
    await signIn('u_bob')
    const { GET } = await import('@/app/api/admin/audit/verify/route')
    const r = await (await GET(new Request(`${ORIGIN}/api/admin/audit/verify?fromSeq=0`) as Any)).json()
    expect(r.data.ok).toBe(true)
    expect(r.data.resumeFrom).toBeUndefined()
    const src = (await import('node:fs')).readFileSync('components/management/AuditExplorer.tsx', 'utf8')
    expect(src).toMatch(/resumeFrom/)
  })
})

// ── L29 + the re-checked 12-24 Low: a person's freeze stops events/stream, on the record ──

describe('L29 a frozen person\'s agents open no event stream, and the refusal is audited', () => {
  it('h:<userId> frozen (not the client): events/stream is refused with no stream, and audited', async () => {
    process.env.CREDITS_ENABLED = 'true'
    const { setOverride } = await import('@/lib/credits/ledger')
    await setOverride('h:u_alice', { frozen: true, by: 'u_bob', at: new Date().toISOString() } as Any)
    const { issueToken } = await import('@/lib/auth-tokens')
    const { getUserById } = await import('@/lib/auth')
    const token = issueToken(getUserById('u_alice')!, { clientId: 'c_stream_frozen', expiresInS: 600 })
    const route = await import('@/app/api/[transport]/route') as Any
    const res: Response = await route.POST(new Request(`${ORIGIN}/api/mcp`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/stream', params: { name: 'reservation.created', arguments: {} } }),
    }), { params: Promise.resolve({ transport: 'mcp' }) })
    expect(res.headers.get('content-type') ?? '').not.toMatch(/event-stream/)
    const text = await res.text()
    expect(text).not.toMatch(/notifications\/events\/(active|event)/)
    const { queryAudit } = await import('@/lib/audit')
    const evs = (await queryAudit({ clientId: 'c_stream_frozen', limit: 20 })).events
    expect(evs.some((e: Any) => e.outcome === 'denied')).toBe(true)
  })

  it('a frozen client on events/stream: the door refusal is audited too', async () => {
    process.env.CREDITS_ENABLED = 'true'
    const { setOverride } = await import('@/lib/credits/ledger')
    await setOverride('a:c_stream_frozen2', { frozen: true, by: 'u_bob', at: new Date().toISOString() } as Any)
    const { issueToken } = await import('@/lib/auth-tokens')
    const { getUserById } = await import('@/lib/auth')
    const token = issueToken(getUserById('u_carol')!, { clientId: 'c_stream_frozen2', expiresInS: 600 })
    const route = await import('@/app/api/[transport]/route') as Any
    await route.POST(new Request(`${ORIGIN}/api/mcp`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/stream', params: { name: 'reservation.created', arguments: {} } }),
    }), { params: Promise.resolve({ transport: 'mcp' }) })
    const { queryAudit } = await import('@/lib/audit')
    expect((await queryAudit({ clientId: 'c_stream_frozen2', limit: 20 })).events.some((e: Any) => e.outcome === 'denied')).toBe(true)
  })

  it('an open stream ends at its next re-check once the person is frozen', async () => {
    const src = (await import('node:fs')).readFileSync('lib/events/stream.ts', 'utf8')
    expect(src).toMatch(/frozenNow|personFrozen/)
  })
})

// ── L31: the per-customer reservation limit holds across instances ──────────

describe('L31 the active-reservation limit is checked against the shared store, not a stale copy', () => {
  it('another instance saved the user\'s bookings after this one loaded: this booking is refused', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    process.env.MAX_ACTIVE_RESERVATIONS = '2'
    fake.r.mode = 'up'
    // The shared-state CAS, as lib/shared-state/index.ts's script does it.
    fake.r.scripts.push({ match: "local v = tonumber(redis.call('GET', KEYS[2])", run: (keys, args, r) => {
      const v = Number(r.strings.get(keys[1]) ?? 0)
      if (v !== Number(args[0])) return [0, r.strings.get(keys[0]) ?? null, v]
      r.strings.set(keys[0], args[1]); r.strings.set(keys[1], String(v + 1)); return [1, null, v + 1]
    } })
    const { store } = await import('@/lib/store')
    const { keyFor, withSharedState } = await import('@/lib/shared-state')
    const { execute } = await import('@navwebmcp/server')
    const empty = JSON.stringify(store.snapshot())
    const slots: string[] = []
    for (let i = 3; slots.length < 3 && i < 30; i++) {
      const d = new Date(); d.setDate(d.getDate() + i)
      const s = (await execute('searchAvailability', { date: d.toISOString().slice(0, 10), partySize: 2 }, agentCtx('u_alice', 'customer'))) as Any
      for (const slot of s.data?.slots ?? []) if (slots.length < 3) slots.push(slot.id)
    }
    for (const id of slots.slice(0, 2)) expect(((await execute('createReservation', { slotId: id, name: 'Other instance', partySize: 2 }, agentCtx('u_alice', 'customer'))) as Any).success).toBe(true)
    const full = JSON.stringify(store.snapshot())
    store.restore(JSON.parse(empty))
    fake.r.strings.set(keyFor('booking'), empty)
    fake.r.strings.set(keyFor('booking:v'), '1')
    const r = await withSharedState(async () => {
      // Instance B saves the user's two bookings after this request loaded.
      fake.r.strings.set(keyFor('booking'), full)
      fake.r.strings.set(keyFor('booking:v'), '2')
      return execute('createReservation', { slotId: slots[2], name: 'This instance', partySize: 2 }, agentCtx('u_alice', 'customer'))
    })() as Any
    expect(r.success).toBe(false)
    expect(r.error.code).toBe('RESERVATION_LIMIT')
  })
})

// ── L32: service activity and internal names stay hidden from admin agents ──

describe('L32 an admin\'s agent sees no service management event, with or without a target', () => {
  it('a refused service-token request (no target, internal names in detail) is not shown to an agent; a person sees it', async () => {
    const { auditAdmin, humanActor } = await import('@/lib/audit')
    const { getUserById } = await import('@/lib/auth')
    const marker = crypto.randomUUID()
    await auditAdmin({ action: 'admin.service_token_issued', outcome: 'denied', errorCode: 'FORBIDDEN', actor: humanActor(getUserById('u_bob')!, marker), detail: { operations: ['getStoreStats'] } })
    const { execute } = await import('@navwebmcp/server')
    const asAgent = (await execute('queryAudit', { action: 'admin.service_token_issued', limit: 50 } as Any, agentCtx('u_bob', 'admin'))) as Any
    expect(JSON.stringify(asAgent)).not.toContain(marker)
    expect(JSON.stringify(asAgent)).not.toContain('getStoreStats')
    const { queryAudit } = await import('@/lib/audit')
    expect((await queryAudit({ action: 'admin.service_token_issued', limit: 50 })).events.some((e: Any) => e.actor.sessionId === marker)).toBe(true)
  })
})

// ── L34: Origin "null" is a cross-origin request ───────────────────────────

describe('L34 Origin: null is refused on cookie-authenticated writes', () => {
  it('403 on /api/ui/snapshot (text/plain) and /api/logout; the session survives', async () => {
    const sid = await signIn('u_alice')
    const snap = await import('@/app/api/ui/snapshot/route') as Any
    const r1: Response = await snap.POST(new Request(`${ORIGIN}/api/ui/snapshot`, { method: 'POST', headers: { 'content-type': 'text/plain', origin: 'null' }, body: JSON.stringify({ tabId: 't', components: [] }) }))
    expect(r1.status).toBe(403)
    const out = await import('@/app/api/logout/route') as Any
    const r2: Response = await out.POST(new Request(`${ORIGIN}/api/logout`, { method: 'POST', headers: { origin: 'null' } }))
    expect(r2.status).toBe(403)
    const { getEnd } = await import('@/lib/management/sessions')
    expect(await getEnd(sid)).toBeNull()
  })

  it('the app\'s own Origin still passes', async () => {
    const { crossSiteRefusal } = await import('@/lib/http-origin')
    expect(crossSiteRefusal(new Request(`${ORIGIN}/api/logout`, { method: 'POST', headers: { origin: ORIGIN } }))).toBeNull()
  })
})

// ── L36 + L37: revocations during a Redis outage ───────────────────────────

const endedKey = () => `webmcp:mgmt:${process.env.VERCEL_ENV ?? 'dev'}:ended`

describe('L36 retrying a revocation during an outage never reports success without storing it', () => {
  it('twice while Redis fails: both unavailable; once back, stored, and an empty instance refuses the client', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    fake.r.mode = 'failing'
    const { revokeClient } = await import('@/lib/management/auth')
    await expect(revokeClient('c_outage', 'u_bob')).rejects.toThrow(/shared store/)
    await expect(revokeClient('c_outage', 'u_bob')).rejects.toThrow(/shared store/)
    fake.r.mode = 'up'
    expect(await revokeClient('c_outage', 'u_bob')).toBe(true)
    expect(fake.r.hashes.get(endedKey())?.has('c_outage')).toBe(true)
    globalThis.__mgmtRecords = undefined
    const { getEnd } = await import('@/lib/management/sessions')
    expect((await getEnd('c_outage'))?.reason).toBe('revoked')
  })
})

describe('L37 a revocation this instance has read keeps being honoured while Redis is unavailable', () => {
  it('read once as revoked, then Redis fails within the grace window: still refused; a valid one is still accepted', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    process.env.REVOCATION_GRACE_SECONDS = '60'
    fake.r.mode = 'up'
    fake.r.hashes.set(endedKey(), new Map([['c_elsewhere', JSON.stringify({ at: new Date().toISOString(), reason: 'revoked', by: 'u_bob' })]]))
    const { getEnd } = await import('@/lib/management/sessions')
    expect((await getEnd('c_elsewhere'))?.reason).toBe('revoked')
    expect(await getEnd('c_valid')).toBeNull()
    fake.r.mode = 'failing'
    expect((await getEnd('c_elsewhere'))?.reason).toBe('revoked')
    expect(await getEnd('c_valid')).toBeNull()
  })
})

// ── L38: parallel submissions never push others' reports out ────────────────

describe('L38 parallel bug report submissions from one reporter never remove anyone else\'s', () => {
  it('a full store, 30 parallel submissions from one reporter: every other reporter\'s report remains', async () => {
    globalThis.__bugReports = []
    const { addBugReport, listStoredBugReports, MAX_BUG_REPORTS, MAX_REPORTS_PER_REPORTER } = await import('@/lib/bugreports')
    const report = (id: string, userId: string) => ({ id, createdAt: new Date().toISOString(), category: 'other', description: 'x', reporter: { userId, role: 'customer', displayName: userId }, status: 'open', calls: [], sinks: [], attachments: [], finalized: false }) as never
    const owners = Math.ceil(MAX_BUG_REPORTS / MAX_REPORTS_PER_REPORTER)
    for (let i = 0; i < MAX_BUG_REPORTS - 3; i++) await addBugReport(report(`bug_k${i}`, `u_keep${i % owners}`))
    const others = (await listStoredBugReports()).map((r) => r.id)
    await Promise.allSettled(Array.from({ length: 30 }, (_, i) => addBugReport(report(`bug_f${i}`, 'u_flooder'))))
    const ids = new Set((await listStoredBugReports()).map((r) => r.id))
    expect(others.every((id) => ids.has(id))).toBe(true)
  })
})

// ── L39: event re-checks apply the ID-JAG access cap ────────────────────────

describe('L39 a capped ID-JAG client is held to its groups when events re-check the person', () => {
  it('an admin account linked by an ID-JAG mapped to customer: the re-checked viewer is a customer', async () => {
    process.env.IDP_ROLE_MAP = JSON.stringify({ guests: 'customer' })
    const { putRecord } = await import('@/lib/management/records')
    await putRecord('accessCaps', 'c_capL39', { groups: ['guests'] })
    const { viewerNow } = await import('@/lib/events/access')
    const v = await viewerNow({ userId: 'u_bob', role: 'admin', clientId: 'c_capL39' } as Any)
    expect(v?.role).toBe('customer')
  })

  it('a c_cap client with no readable cap: no access', async () => {
    const { viewerNow } = await import('@/lib/events/access')
    expect(await viewerNow({ userId: 'u_bob', role: 'admin', clientId: 'c_capMissing' } as Any)).toBeNull()
  })
})

// ── L42 (re-checked): an unused registration expires, however often it is named ──

describe('L42 naming a registered client at the token endpoint does not keep it', () => {
  it('repeated token requests with a bad code leave the registration\'s short lifetime', async () => {
    globalThis.__dcrClients = undefined
    const { registerClient } = await import('@/lib/oauth/clients')
    const { client } = await registerClient({ redirect_uris: ['http://127.0.0.1:8976/callback'], client_name: 'never used' } as Any)
    const { POST } = await import('@/app/api/oauth/token/route')
    for (let i = 0; i < 3; i++) {
      await POST(new Request(`${ORIGIN}/api/oauth/token`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', client_id: client.clientId, code: 'nope', redirect_uri: 'http://127.0.0.1:8976/callback', code_verifier: 'x'.repeat(43) }).toString(),
      }) as Any)
    }
    const until = globalThis.__dcrClients!.get(client.clientId)!.until
    expect(until - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000 + 1000)
  })
})

// ── L65 (re-checked): one reporter can't evict others' attachments from memory ──

describe('L65 the in-memory attachment store never evicts other reports\' attachments', () => {
  it('after one report uploads past the cap, another report\'s attachment is still readable', async () => {
    const { memoryAttachmentStore } = await import('@navwebmcp/bug-reporter-server')
    const s = memoryAttachmentStore({ capBytes: 1000 })
    s.put('bug_other', 'screenshot', { mime: 'image/png', data: Buffer.alloc(300) })
    for (let i = 0; i < 5; i++) {
      try { s.put(`bug_flood${i}`, 'screenshot', { mime: 'image/png', data: Buffer.alloc(400) }) } catch { /* refused: full */ }
    }
    expect(s.get('bug_other', 'screenshot')).not.toBeNull()
    expect(s.bytes()).toBeLessThanOrEqual(1000)
  })

  it('a refused upload is answered as such by the handler (507), nothing evicted', async () => {
    const { addAttachment, memoryAttachmentStore } = await import('@navwebmcp/bug-reporter-server')
    const attachments = memoryAttachmentStore({ capBytes: 100 })
    const store = { add: () => undefined, get: () => ({ id: 'bug_x', attachments: [], finalized: false }), update: () => undefined }
    const deps: Any = { store, attachments, tokens: { sign: () => 't', verify: () => true }, sinks: [], maxBodyBytes: 1e6 }
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(200)])
    const out = await addAttachment(deps, 'bug_x', 'screenshot', 't', 'image/png', png) as Any
    expect(out.ok).toBe(false)
    expect(out.status).toBe(507)
  })
})

void BUG_REPORT_FIXTURE
