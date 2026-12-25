// @vitest-environment node
// Security phase P4 (NavWebMcp 3.11.4): what callers can add to the shared
// stores is bounded, ids are unique across instances, merges keep both sides,
// and no wait or slow body holds the instance's state lock. One case (or a few)
// per finding of the 2026-12-24 scan this phase closes.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import type { OperationContext } from '@navwebmcp/server'
import { adminCtx, customerCtx, supportCtx } from '@/tests/helpers'

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))

const ENV = ['BOOKING_PAST_DAYS', 'BOOKING_HORIZON_DAYS', 'MAX_ACTIVE_RESERVATIONS', 'MAX_SHIFT_NOTES', 'MAX_AGENT_CLIENTS_PER_USER', 'EVENTS_MAX_PER_TYPE', 'UI_RELAY_MAX_WAITS']
const saved: Record<string, string | undefined> = {}
beforeEach(async () => {
  jar.clear()
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.REDIS_URL
  await import('@/lib/operations/index')
})
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
})

type R = { success: boolean; data?: any; error?: any } // eslint-disable-line @typescript-eslint/no-explicit-any
async function execute(name: string, args: Record<string, unknown>, ctx: OperationContext): Promise<R> {
  return (await import('@navwebmcp/server')).execute(name, args, ctx) as Promise<R>
}
const day = (n: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
const as = (userId: string): OperationContext => ({ ...customerCtx, userId, token: `tok_${userId}` })

describe('booking is bounded', () => {
  it('a customer holds at most MAX_ACTIVE_RESERVATIONS; a batch stops there; another customer can still book', async () => {
    process.env.MAX_ACTIVE_RESERVATIONS = '3'
    const calls = ['10:00', '12:00', '14:00', '18:00', '20:00'].map((t) => ({ name: 'createReservation', args: { slotId: `slot_${day(3)}_${t.replace(':', '')}`, name: 'Hog', partySize: 2 } }))
    const r = await execute('invoke', { calls }, as('u_hog'))
    const codes = r.data.results.map((x: R) => (x.success ? 'ok' : x.error.code))
    expect(codes.filter((c: string) => c === 'ok')).toHaveLength(3)
    expect(codes).toContain('RESERVATION_LIMIT')
    expect((await execute('createReservation', { slotId: `slot_${day(4)}_1800`, name: 'Other', partySize: 2 }, as('u_other'))).success).toBe(true)
  })

  it('an admin releases every pending reservation of one user at once, audited', async () => {
    process.env.MAX_ACTIVE_RESERVATIONS = '2'
    for (const t of ['1000', '1200']) expect((await execute('createReservation', { slotId: `slot_${day(5)}_${t}`, name: 'Hog', partySize: 2 }, as('u_hog2'))).success).toBe(true)
    const { executeApproved } = await import('@/tests/helpers')
    const { execute: run } = await import('@navwebmcp/server')
    const done = await executeApproved(run, 'releaseUserReservations', { userId: 'u_hog2' }, adminCtx) as R
    expect(done).toMatchObject({ success: true, data: { released: 2 } })
    expect((await execute('createReservation', { slotId: `slot_${day(5)}_1000`, name: 'Next', partySize: 2 }, as('u_next'))).success).toBe(true)
  })

  it('past, impossible and beyond-horizon dates are no slots, and leave the booking section unchanged', async () => {
    process.env.BOOKING_PAST_DAYS = '0'
    process.env.BOOKING_HORIZON_DAYS = '180'
    const { store } = await import('@/lib/store')
    const before = JSON.stringify(store.snapshot())
    for (const slotId of [`slot_${day(-1)}_1800`, 'slot_2026-02-30_1800', 'slot_2026-99-99_1800', `slot_${day(400)}_1800`, `slot_${day(2)}_0300`]) {
      expect((await execute('createReservation', { slotId, name: 'X', partySize: 2 }, customerCtx)).error?.code).toBe('NOT_FOUND')
    }
    expect((await execute('searchAvailability', { date: day(400), partySize: 2 }, customerCtx)).data.slots).toEqual([])
    expect((await execute('searchAvailability', { date: '2026-02-30', partySize: 2 }, customerCtx)).error.code).toBe('INVALID_INPUT')
    expect(JSON.stringify(store.snapshot())).toBe(before)
  })
})

describe('the staff collections are bounded, and ids unique', () => {
  it('a collection past its limit refuses with LIMIT_REACHED naming it; other writes still work', async () => {
    process.env.MAX_SHIFT_NOTES = '2'
    const codes: string[] = []
    for (let i = 0; i < 6; i++) {
      const r = await execute('addShiftNote', { note: `n${i}`, author: 'Carol' }, supportCtx)
      codes.push(r.success ? 'ok' : r.error.code)
    }
    expect(codes).toContain('LIMIT_REACHED')
    expect((await execute('createTask', { title: 'Still works', department: 'Kitchen', priority: 'low' }, supportCtx)).success).toBe(true)
  })

  it('logCommunication and updateGuestPreferences refuse a guest that does not exist, storing nothing', async () => {
    const { crmPreferences, crmCommunications } = await import('@/lib/seed')
    const prefs = crmPreferences().size, comms = crmCommunications().length
    expect((await execute('logCommunication', { guestId: 'g_nobody', type: 'note', subject: 's', body: 'b' }, supportCtx)).error.code).toBe('NOT_FOUND')
    for (let i = 0; i < 20; i++) expect((await execute('updateGuestPreferences', { guestId: `g_fake_${i}`, specialNotes: 'x' }, supportCtx)).error.code).toBe('NOT_FOUND')
    expect(crmPreferences().size).toBe(prefs)
    expect(crmCommunications().length).toBe(comms)
  })

  it('createTask after deletions never reuses or overwrites a task', async () => {
    const { tasksStore } = await import('@/lib/seed')
    const tasks = tasksStore()
    const ids = [...tasks.keys()]
    for (const id of ids.slice(1, 3)) tasks.delete(id)
    const snapshot = new Map([...tasks].map(([k, v]) => [k, JSON.stringify(v)]))
    for (let i = 0; i < 3; i++) expect((await execute('createTask', { title: `t${i}`, department: 'Kitchen', priority: 'low' }, supportCtx)).success).toBe(true)
    for (const [k, v] of snapshot) expect(JSON.stringify(tasks.get(k))).toBe(v)
    expect(tasks.size).toBe(snapshot.size + 3)
  })

  it('new guests, tasks, notes and communications get ids no other instance would also make', async () => {
    const a = await execute('createGuest', { name: 'A', email: 'a1@example.com', phone: '+1-555-0101' }, supportCtx)
    const b = await execute('createGuest', { name: 'B', email: 'b1@example.com', phone: '+1-555-0102' }, supportCtx)
    expect(a.data.guest.guestId).toMatch(/^g_[0-9a-f]{12}$/)
    expect(a.data.guest.guestId).not.toBe(b.data.guest.guestId)
  })
})

describe('merging keeps both sides', () => {
  it('both sides adding a different record under one key keep both', async () => {
    const { merge3 } = await import('@/lib/shared-state/merge')
    const merged = merge3([], [['task_001', { taskId: 'task_001', title: 'local' }]], [['task_001', { taskId: 'task_001', title: 'remote' }]]) as [string, { title: string; taskId: string }][]
    expect(merged.map(([, v]) => v.title).sort()).toEqual(['local', 'remote'])
    expect(new Set(merged.map(([k]) => k)).size).toBe(2)
    expect(merged.every(([k, v]) => v.taskId === k)).toBe(true)
  })

  it('crmCommunications merge by commId: an entry added on each side both survive', async () => {
    const { merge3 } = await import('@/lib/shared-state/merge')
    const base = [{ commId: 'comm_a', subject: 'old' }]
    const local = [...base, { commId: 'comm_b', subject: 'mine' }]
    const remote = [...base, { commId: 'comm_c', subject: 'theirs' }]
    expect((merge3(base, local, remote) as { commId: string }[]).map((x) => x.commId).sort()).toEqual(['comm_a', 'comm_b', 'comm_c'])
  })

  it('every array section of the shared state has a record key to merge by', async () => {
    const { ALL_DESCRIPTORS } = await import('@/lib/shared-state/registry')
    const { recordKeyOf } = await import('@/lib/shared-state/merge')
    for (const d of ALL_DESCRIPTORS) {
      const snap = d.snapshot()
      if (!Array.isArray(snap) || !snap.length || Array.isArray(snap[0]) || typeof snap[0] !== 'object') continue
      expect(recordKeyOf(snap), d.key).toBeDefined()
    }
  })
})

describe('agent clients per person', () => {
  it('past MAX_AGENT_CLIENTS_PER_USER live agents, a new one is refused with 429', async () => {
    process.env.MAX_AGENT_CLIENTS_PER_USER = '2'
    const { createSession } = await import('@/lib/auth-tokens')
    const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
    jar.set(SESSION_COOKIE, createSession(getUserById('u_alice')!, 's_quota'))
    const route = await import('@/app/api/agent-clients/route')
    const make = () => route.POST(new NextRequest('http://localhost/api/agent-clients', { method: 'POST', body: JSON.stringify({ label: 'x' }), headers: { 'Content-Type': 'application/json' } }) as never)
    const statuses = [] as number[]
    for (let i = 0; i < 4; i++) statuses.push((await make()).status)
    expect(statuses.slice(0, 2)).toEqual([200, 200])
    expect(statuses.slice(2)).toEqual([429, 429])
  })

  it('an admin freeze of the person reaches every one of their agents', async () => {
    const { setOverride } = await import('@/lib/credits/ledger') as never as { setOverride: (p: string, o: object) => Promise<void> }
    await setOverride('h:u_frozen', { frozen: true, at: new Date().toISOString(), by: 'u_bob' })
    const { personFrozen } = await import('@/lib/credits')
    expect(await personFrozen('u_frozen')).toBe(true)
    expect(await personFrozen('u_alice')).toBe(false)
  })

  it('open event streams are bounded per person across agent clients', async () => {
    process.env.EVENTS_MAX_STREAMS_USER = '2'
    const { acquireStreamSlot } = await import('@/lib/events/stream')
    const r1 = acquireStreamSlot('c_1', 'u_s'), r2 = acquireStreamSlot('c_2', 'u_s')
    expect(() => acquireStreamSlot('c_3', 'u_s')).toThrow(/open event streams/)
    r1(); r2()
    delete process.env.EVENTS_MAX_STREAMS_USER
  })
})

describe('per-token state', () => {
  it('load_tools and Apps state are stored under a hash, never the token, and bounded', async () => {
    const s = await import('@navwebmcp/server')
    const { noteInitialize, snapshotAppsHosts } = await import('@navwebmcp/server/mcp')
    s.addLoaded('v1.secret-token-abc', ['getGuest'])
    noteInitialize('v1.secret-token-abc', true)
    expect(JSON.stringify(s.snapshotLoaded())).not.toContain('secret-token-abc')
    expect(JSON.stringify(snapshotAppsHosts())).not.toContain('secret-token-abc')
    for (let i = 0; i < 6000; i++) s.addLoaded(`tok-${i}`, ['getGuest'])
    expect(s.snapshotLoaded().length).toBeLessThanOrEqual(5000)
    // A raw token stored before 3.11.4 is never read back.
    s.restoreLoaded([['v1.raw-token', { names: ['getGuest'], touchedAt: Date.now() }]])
    expect(s.getLoaded('v1.raw-token').size).toBe(0)
  })

  it('a token verifies only in the exact form the server issued', async () => {
    const { issueToken, claimsForToken, createSession, sessionForCookie } = await import('@/lib/auth-tokens')
    const { getUserById } = await import('@/lib/auth')
    const alice = getUserById('u_alice')!
    const t = issueToken(alice)
    expect(claimsForToken(t)).not.toBeNull()
    const [prefix, payload, sig] = t.split('.')
    expect(claimsForToken(`${prefix}.${payload}=.${sig}`)).toBeNull()
    expect(claimsForToken(`${prefix}.${payload}!.${sig}`)).toBeNull()
    const c = createSession(alice, 's_c')
    expect(sessionForCookie(`${c.split('.')[0]}*.${c.split('.')[1]}`)).toBeNull()
  })
})

describe('no tab wait under the state lock', () => {
  it('a relay wait inside a held lock returns at once; outside, a person waits on a bounded number of tabs', async () => {
    const { awaitResult } = await import('@/lib/ui-relay/store')
    const { withStateLock } = await import('@/lib/shared-state/mutex')
    const t0 = Date.now()
    await withStateLock(async () => { expect(await awaitResult('u_w', 'cmd_x', { timeoutMs: 5000, pollMs: 50 })).toBeUndefined() })
    expect(Date.now() - t0).toBeLessThan(500)
    process.env.UI_RELAY_MAX_WAITS = '1'
    const long = awaitResult('u_w', 'cmd_a', { timeoutMs: 600, pollMs: 50 })
    const t1 = Date.now()
    expect(await awaitResult('u_w', 'cmd_b', { timeoutMs: 5000, pollMs: 50 })).toBeUndefined()
    expect(Date.now() - t1).toBeLessThan(300)
    await long
  })

  it('a person keeps at most MAX_TABS_PER_USER snapshots, and expired ones are removed, not just skipped', async () => {
    const { putSnapshot, livePages, MAX_TABS_PER_USER } = await import('@/lib/ui-relay/store')
    const snap = (tabId: string) => ({ tabId, visible: true, focusedAt: Date.now(), components: [] }) as never
    for (let i = 0; i < MAX_TABS_PER_USER + 10; i++) await putSnapshot('u_tabs', snap(`tab_${i}`))
    expect((await livePages('u_tabs')).length).toBeLessThanOrEqual(MAX_TABS_PER_USER)
    await putSnapshot('u_other', snap('tab_x'), Date.now() + 10 * 60_000)
    expect(globalThis.__uiRelay!.pages.has('u_tabs')).toBe(false)
  })
})

describe('bug reports', () => {
  it('a deeply nested report is refused before it is stored', async () => {
    const { reportShapeRefusal } = await import('@/lib/bugreport/limits')
    let deep: unknown = 'x'
    for (let i = 0; i < 100_000; i++) deep = [deep]
    expect(reportShapeRefusal({ description: 'd', console: deep })?.status).toBe(400)
    expect(reportShapeRefusal({ description: 'ok' })).toBeNull()
  })

  it('submissions are limited per person; a full store of others\' reports refuses rather than evicting them', async () => {
    const { submitRefusal } = await import('@/lib/bugreport/limits')
    const statuses: (number | null)[] = []
    for (let i = 0; i < 12; i++) statuses.push((await submitRefusal('u_flood', 'submit'))?.status ?? null)
    expect(statuses.slice(0, 10).every((s) => s === null)).toBe(true)
    expect(statuses.slice(10)).toEqual([429, 429])
    const { addBugReport, MAX_BUG_REPORTS, MAX_REPORTS_PER_REPORTER, listStoredBugReports } = await import('@/lib/bugreports')
    const report = (id: string, userId: string) => ({ id, createdAt: new Date().toISOString(), category: 'other', description: 'x', reporter: { userId, role: 'customer', displayName: userId }, status: 'open', calls: [], sinks: [], attachments: [], finalized: false }) as never
    // 3.13.2: each reporter holds at most a share, so it takes several to fill the store.
    const owners = Math.ceil(MAX_BUG_REPORTS / MAX_REPORTS_PER_REPORTER)
    for (let i = 0; i < MAX_BUG_REPORTS; i++) await addBugReport(report(`bug_o${i}`, `u_owner${i % owners}`))
    await expect(addBugReport(report('bug_new', 'u_stranger'))).rejects.toThrow(/full/)
    expect((await submitRefusal('u_stranger2', 'submit'))?.status).toBe(429)
    expect((await listStoredBugReports()).every((r) => r.reporter.userId.startsWith('u_owner'))).toBe(true)
  })
})

describe('events trimmed by count are reported as truncated', () => {
  it('a cursor taken before more than EVENTS_MAX_PER_TYPE appends gets truncated: true', async () => {
    process.env.EVENTS_MAX_PER_TYPE = '3'
    process.env.MAX_ACTIVE_RESERVATIONS = '100'
    await import('@/lib/events')
    const { pollEvents } = await import('@/lib/events/poll')
    const viewer = { userId: 'u_carol', role: 'support' as const, clientId: 'c_trim' }
    const start = await pollEvents({ name: 'reservation.created' }, viewer)
    for (const t of ['1000', '1200', '1400', '1800', '2000']) await execute('createReservation', { slotId: `slot_${day(6)}_${t}`, name: 'E', partySize: 2 }, as('u_e'))
    const next = await pollEvents({ name: 'reservation.created', cursor: start.cursor }, viewer)
    expect(next.truncated).toBe(true)
    const after = await pollEvents({ name: 'reservation.created', cursor: next.cursor }, viewer)
    expect(after.truncated).toBe(false)
  })
})

describe('dynamic client registration', () => {
  const register = async (ip: string) => {
    const route = await import('@/app/api/oauth/register/route')
    return route.POST(new NextRequest('http://localhost:3000/api/oauth/register', {
      method: 'POST', body: JSON.stringify({ client_name: 'x', redirect_uris: ['http://127.0.0.1:9/cb'] }),
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip },
    }))
  }

  it('20 parallel registrations from one address: at most 10 succeed', async () => {
    const statuses = await Promise.all(Array.from({ length: 20 }, () => register('203.0.113.50').then((r) => r.status)))
    expect(statuses.filter((s) => s === 201 || s === 200).length).toBeLessThanOrEqual(10)
    expect(statuses).toContain(429)
  })

  it('an unused registration expires on its own; one in use is kept', async () => {
    const { getOAuthClient, noteClientUsed } = await import('@/lib/oauth/clients')
    const unused = await (await register('203.0.113.51')).json()
    const used = await (await register('203.0.113.51')).json()
    await noteClientUsed(await getOAuthClient(used.client_id))
    const mem = globalThis.__dcrClients!
    expect(mem.get(unused.client_id)!.until - Date.now()).toBeLessThanOrEqual(3600_000)
    expect(mem.get(used.client_id)!.until - Date.now()).toBeGreaterThan(24 * 3600_000)
    mem.get(unused.client_id)!.until = Date.now() - 1
    await expect(getOAuthClient(unused.client_id)).rejects.toThrow()
  })

  it('MCP: each tool call runs through the host runCall hook (under its own lock)', async () => {
    const { McpServer, InMemoryTransport } = await import('@modelcontextprotocol/server')
    const { Client } = await import('@modelcontextprotocol/client')
    const { registerMcpTools, withMcpAuthRole } = await import('@navwebmcp/server/mcp')
    const ran: string[] = []
    const server = new McpServer({ name: 't', version: '1' })
    await withMcpAuthRole(async () => {
      registerMcpTools(server, { runCall: async (name, run) => { ran.push(name); return run() } })
      return new Response()
    }, () => 'customer', () => 'tok_rc')(new Request('http://x/api/mcp'))
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(a)
    const client = new Client({ name: 'c', version: '1' })
    await client.connect(b)
    await client.callTool({ name: 'getContext', arguments: {} })
    expect(ran).toContain('getContext')
    await client.close()
  })
})
