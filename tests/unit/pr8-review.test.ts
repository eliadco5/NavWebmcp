// @vitest-environment node
// The Copilot review of priority-hospitality/NavWebmcp PR 8 (the 3.13.3 sync),
// rows Q1–Q10 of docs/plans/security-remediation-2.md's PR 8 section (Q11 is
// answered there). Webhook rows Q2 and Q3 are in pr8-webhooks.test.ts.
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

const ENV = ['REDIS_URL', 'APP_BASE_URL', 'IDP_ROLE_MAP', 'MAX_ACTIVE_RESERVATIONS']
const saved: Record<string, string | undefined> = {}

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

// ── Q1: a stream's first reader keeps the access cap ────────────────────────

describe('Q1 a capped ID-JAG client is never given its linked account\'s role, even before the first re-check', () => {
  it('currentViewer keeps a c_cap client at the role its token was capped to', async () => {
    const { currentViewer } = await import('@/lib/events/access')
    expect(currentViewer({ userId: 'u_bob', role: 'customer', clientId: 'c_capQ1' } as Any).role).toBe('customer')
    // An uncapped client still follows the person's role as it is now.
    expect(currentViewer({ userId: 'u_bob', role: 'customer', clientId: 'c_plain' } as Any).role).toBe('admin')
  })
})

// ── Q4: an unreadable cap is "try again", never "access revoked" ───────────

describe('Q4 a cap that can\'t be read right now is unavailable, not a revocation', () => {
  it('Redis failing: viewerNow rejects (retryable) instead of answering no access', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    process.env.IDP_ROLE_MAP = JSON.stringify({ guests: 'customer' })
    fake.r.mode = 'failing'
    const { viewerNow } = await import('@/lib/events/access')
    await expect(viewerNow({ userId: 'u_bob', role: 'admin', clientId: 'c_capQ4' } as Any)).rejects.toThrow(/shared store/)
  })

  it('a cap confirmed missing is still no access', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    fake.r.mode = 'up'
    const { viewerNow } = await import('@/lib/events/access')
    expect(await viewerNow({ userId: 'u_bob', role: 'admin', clientId: 'c_capQ4b' } as Any)).toBeNull()
  })
})

// ── Q5–Q7: the booking guard needs Redis all the way through ────────────────

async function bookUnderState(name: string, days: number) {
  const { withSharedState } = await import('@/lib/shared-state')
  const { execute } = await import('@navwebmcp/server')
  const d = new Date(); d.setDate(d.getDate() + days)
  const s = (await execute('searchAvailability', { date: d.toISOString().slice(0, 10), partySize: 2 }, agentCtx('u_alice', 'customer'))) as Any
  return withSharedState(async () => execute('createReservation', { slotId: s.data.slots[0].id, name, partySize: 2 }, agentCtx('u_alice', 'customer')))() as Promise<Any>
}

describe('Q5 Redis lost after the request loaded its state: the booking is refused', () => {
  it('REDIS_URL set, hydrate worked, Redis unreachable at the guard: refused, retryable', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    fake.r.mode = 'up'
    casStandIn()
    unlockStandIn()
    // Everything before the booking guard (the hydrate, the write gate's probe)
    // reached Redis; the guard's own read finds it gone.
    fake.r.onGetRedis = () => (new Error().stack?.includes('booking-guard') ? 'down' : undefined)
    const r = await bookUnderState('Q5', 9)
    fake.r.onGetRedis = undefined
    expect(r.success).toBe(false)
    expect(r.error.retryable).toBe(true)
  })
})

describe('Q6 the booking lock must be a confirmed shared lease', () => {
  it('SET NX for the lock throws: refused, not run on this instance\'s order alone', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    fake.r.mode = 'up'
    casStandIn()
    unlockStandIn()
    const set = fake.r.client.set
    fake.r.client.set = async (k: string, ...rest: Any[]) => { if (/lock/.test(k) && /booking/.test(k)) throw new Error('lock SET failed'); return set(k, ...rest) }
    try {
      const r = await bookUnderState('Q6', 10)
      expect(r.success).toBe(false)
      expect(r.error.retryable).toBe(true)
    } finally {
      fake.r.client.set = set
    }
  })
})

describe('Q7 the booking runs only on a confirmed reload of the shared bookings', () => {
  it('Redis unreachable just for the reload, back for the save: refused', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    fake.r.mode = 'up'
    casStandIn()
    unlockStandIn()
    let armed = false
    let reads = 0
    const set = fake.r.client.set
    fake.r.client.set = async (k: string, ...rest: Any[]) => { if (/lock/.test(k) && /booking/.test(k)) armed = true; return set(k, ...rest) }
    // After the lock: the pre-booking flush reads Redis (1), then the reload (2) finds it gone; then it's back.
    fake.r.onGetRedis = () => (armed && ++reads === 2 ? 'down' : undefined)
    try {
      const r = await bookUnderState('Q7', 11)
      expect(r.success).toBe(false)
      expect(r.error.retryable).toBe(true)
    } finally {
      fake.r.client.set = set
      fake.r.onGetRedis = undefined
    }
  })
})

// ── Q8: only a lone top-level wait gives the lock up ────────────────────────

describe('Q8 a wait inside a batch (siblings may be running) keeps the state lock', () => {
  it('waitForOutcome nested: the host\'s lock wrapper is not used; top level: it is', async () => {
    const { installWaitOutsideLock, waitForOutcome } = await import('@navwebmcp/server')
    const calls: string[] = []
    installWaitOutsideLock(async (w) => { calls.push('yield'); return w() })
    const done = { result: { success: true, data: {} } } as Any
    await (waitForOutcome as Any)(async () => done, { nested: true })
    expect(calls).toEqual([])
    await waitForOutcome(async () => done)
    expect(calls).toEqual(['yield'])
    const { outsideStateLock } = await import('@/lib/shared-state')
    installWaitOutsideLock(outsideStateLock)
  })

  it('execute and the secure-field path say whether the wait is nested', async () => {
    const fs = await import('node:fs')
    expect(fs.readFileSync('packages/server/src/execute.ts', 'utf8')).toMatch(/waitForOutcome\([\s\S]{0,200}nested: \(meta\.depth \?\? 0\) > 0/)
    expect(fs.readFileSync('packages/server/src/asks.ts', 'utf8')).toMatch(/waitForOutcome\([\s\S]{0,200}nested:/)
  })
})

// ── Q9 + Q10: the record of reports kept only on this instance ─────────────

describe('Q9/Q10 reports kept only on this instance', () => {
  const report = (id: string, userId: string) => ({ id, createdAt: new Date().toISOString(), category: 'other', description: 'x', reporter: { userId, role: 'customer', displayName: userId }, status: 'open', calls: [], sinks: [], attachments: [], finalized: false }) as never
  const local = () => (globalThis as Any).__bugReportsLocalOnly as Set<string> | undefined

  it('accepted while Redis was fully down (REDIS_URL set): still found once Redis is back', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    globalThis.__bugReports = []
    await import('@/lib/bugreport/server')
    const { addBugReport, findBugReport } = await import('@/lib/bugreports')
    fake.r.mode = 'down'
    await addBugReport(report('bug_q10', 'u_alice'))
    fake.r.mode = 'up'
    expect((await findBugReport('bug_q10'))?.id).toBe('bug_q10')
  })

  it('refused inserts add nothing; displaced and deleted reports leave the set', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    globalThis.__bugReports = []
    ;(globalThis as Any).__bugReportsLocalOnly = undefined
    await import('@/lib/bugreport/server')
    const { addBugReport, deleteBugReport, MAX_BUG_REPORTS, MAX_REPORTS_PER_REPORTER } = await import('@/lib/bugreports')
    fake.r.mode = 'down'
    const owners = Math.ceil(MAX_BUG_REPORTS / MAX_REPORTS_PER_REPORTER)
    for (let i = 0; i < MAX_BUG_REPORTS; i++) await addBugReport(report(`bug_q9_${i}`, `u_q9_${i % owners}`))
    const before = local()?.size ?? 0
    for (let i = 0; i < 20; i++) await addBugReport(report(`bug_q9_x${i}`, 'u_stranger')).catch(() => undefined)
    expect(local()?.size ?? 0).toBe(before)
    // u_q9_0 at its share: a new one displaces its own oldest, which leaves the set.
    await addBugReport(report('bug_q9_new', 'u_q9_0'))
    expect(local()?.has('bug_q9_0')).toBe(false)
    await deleteBugReport('bug_q9_new')
    expect(local()?.has('bug_q9_new')).toBe(false)
    expect(local()?.size ?? 0).toBeLessThanOrEqual(MAX_BUG_REPORTS)
  })
})

// ── The self-review of this change ───────────────────────────────────────────

describe('self-review: a wait in one of several runs sharing the lock keeps it', () => {
  it('two tool calls of one JSON-RPC batch: the one that waits does not give the lock up', async () => {
    const { withStateLock, trackRun, isStateLockHeld } = await import('@/lib/shared-state/mutex')
    const { outsideStateLock } = await import('@/lib/shared-state')
    let heldInWait: boolean | undefined
    await withStateLock(async () => {
      let release!: () => void
      const sibling = trackRun(() => new Promise<void>((r) => { release = r }))
      await trackRun(async () => { await outsideStateLock(async () => { heldInWait = isStateLockHeld() }) })
      release()
      await sibling
    })
    expect(heldInWait).toBe(true)
  })

  it('a lone run still gives it up', async () => {
    const { withStateLock, trackRun, isStateLockHeld } = await import('@/lib/shared-state/mutex')
    const { outsideStateLock } = await import('@/lib/shared-state')
    let heldInWait: boolean | undefined
    await withStateLock(() => trackRun(async () => { await outsideStateLock(async () => { heldInWait = isStateLockHeld() }) }))
    expect(heldInWait).toBe(false)
  })
})

describe('self-review: unavailable is retryable in deferred runs and ends a stream cleanly', () => {
  it('the deferred run refuses an unreadable cap as retryable; the stream ends at its deadline', async () => {
    const fs = await import('node:fs')
    expect(fs.readFileSync('lib/deferred/run.ts', 'utf8')).toMatch(/person\.unavailable\) return fail\("HANDLER_ERROR"[^\n]*retryable: true/)
    expect(fs.readFileSync('lib/events/stream.ts', 'utf8')).toMatch(/err instanceof StoreUnavailable\) return \{ ended: "deadline"/)
  })
})
