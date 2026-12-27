// @vitest-environment node
// Scan 2026-12-27, group S1 (docs/plans/security-remediation-3.md): the state
// lock. L1 is the High finding (a batch's waits held the lock), L2 the Medium
// one (a lock taken again after a wait was never released; PR 9 comment #4),
// L3 PR 9 comment #3 (a sibling call that started during the save).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import crypto from 'node:crypto'
import { fakeRedisModule } from '@/tests/helpers/fake-redis'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

const fake = await vi.hoisted(async () => {
  const { newFakeRedis: make } = await import('@/tests/helpers/fake-redis')
  return { r: make() }
})
vi.mock('@/lib/shared-state/redis', () => fakeRedisModule(fake.r))

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const ENV = ['REDIS_URL', 'STATE_LOCK_MAX_MS']
const saved: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.REDIS_URL
  process.env.STATE_LOCK_MAX_MS = '2000'
  fake.r.reset()
})
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
})

/** How long a new, unrelated request waits for the lock right now. */
async function lockWaitMs(): Promise<number> {
  const { withStateLock } = await import('@/lib/shared-state/mutex')
  const t0 = Date.now()
  await withStateLock(async () => undefined)
  return Date.now() - t0
}

describe('L1 (High): the waits of a JSON-RPC batch never hold the lock', () => {
  it('a batch of two resent approval calls does not delay an unrelated request', async () => {
    const { withStateLock, trackRun, isStateLockHeld } = await import('@/lib/shared-state/mutex')
    const { outsideStateLock } = await import('@/lib/shared-state')
    const heldInWait: boolean[] = []
    const batch = withStateLock(async () => {
      // As the transport runs them: both calls have started before either waits.
      await Promise.all([1, 2].map(() => trackRun(async () => {
        await sleep(5)
        await outsideStateLock(async () => { heldInWait.push(isStateLockHeld()); await sleep(400) })
      })))
    })
    await sleep(30)
    const waited = await lockWaitMs()
    await batch
    expect(heldInWait).toEqual([false, false])
    expect(waited).toBeLessThan(200)
  })

  it('a save that fails before the wait: refused (retryable), never a wait with the lock held', async () => {
    process.env.REDIS_URL = 'redis://fake:6379'
    fake.r.mode = 'up'
    // The shared-state compare-and-set, made to lose every time.
    fake.r.scripts.push({ match: "local v = tonumber(redis.call('GET', KEYS[2])", run: (keys, _args, r) => {
      const v = Number(r.strings.get(keys[1]) ?? 0)
      return [0, r.strings.get(keys[0]) ?? null, v + 1]
    } })
    const { withSharedState, outsideStateLock, StateNotSaved } = await import('@/lib/shared-state') as Any
    const { shiftNotes } = await import('@/lib/seed/frontoffice')
    const marker = `l1-${crypto.randomUUID()}`
    let waited = false
    let refused: unknown
    await withSharedState(async () => {
      shiftNotes().push({ id: marker, note: 'unsaved', author: 'u_bob', createdAt: new Date().toISOString(), date: new Date().toISOString().slice(0, 10) } as Any)
      refused = await outsideStateLock(async () => { waited = true }).catch((e: unknown) => e)
      // Nothing reloaded over this request's change.
      expect(shiftNotes().some((n) => n.id === marker)).toBe(true)
    })()
    expect(waited).toBe(false)
    expect(refused).toBeInstanceOf(StateNotSaved)
  })

  it('the MCP tool call answers a refused wait as a retryable error', async () => {
    const fs = await import('node:fs')
    const src = fs.readFileSync('packages/server/src/mcp.ts', 'utf8')
    expect(src).toMatch(/waitRefused\(err\)/)
    expect(src).not.toMatch(/if \(siblingRuns\(\)\)/)
  })
})

describe('L2 (Medium, PR 9 #4): a lock taken again after a wait is always released', () => {
  it('the route returns while a tracked call is in outsideStateLock: the next request is not held up', async () => {
    const { withStateLock, trackRun, isStateLockHeld } = await import('@/lib/shared-state/mutex')
    const { outsideStateLock } = await import('@/lib/shared-state')
    let endWait!: () => void
    let call!: Promise<void>
    let heldAfterWait: boolean | undefined
    await withStateLock(async () => {
      call = trackRun(async () => {
        await outsideStateLock(() => new Promise<void>((r) => { endWait = r }))
        heldAfterWait = isStateLockHeld()
        await sleep(20)
      })
      await sleep(10) // the call is in its wait; the route answers now
    })
    endWait()
    await call
    // What the call did after its wait was still under the lock...
    expect(heldAfterWait).toBe(true)
    // ...and that slot was given back when the call ended, not by the watchdog.
    expect(await lockWaitMs()).toBeLessThan(500)
  })

  it('the same when the call fails after its wait', async () => {
    const { withStateLock, trackRun } = await import('@/lib/shared-state/mutex')
    const { outsideStateLock } = await import('@/lib/shared-state')
    let endWait!: () => void
    let call!: Promise<void>
    await withStateLock(async () => {
      call = trackRun(async () => {
        await outsideStateLock(() => new Promise<void>((r) => { endWait = r }))
        throw new Error('boom')
      })
      await sleep(10)
    })
    endWait()
    await expect(call).rejects.toThrow('boom')
    expect(await lockWaitMs()).toBeLessThan(500)
  })
})

describe('L3 (PR 9 #3): the tool calls of one request run one at a time', () => {
  it('a second call starts only once the first has ended', async () => {
    const { withStateLock, trackRun } = await import('@/lib/shared-state/mutex')
    const order: string[] = []
    await withStateLock(async () => {
      await Promise.all([
        trackRun(async () => { order.push('a:start'); await sleep(30); order.push('a:end') }),
        trackRun(async () => { order.push('b:start'); order.push('b:end') }),
      ])
    })
    expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end'])
  })

  it('self-review: a batch of slow calls never holds one lock slot past the watchdog', async () => {
    process.env.STATE_LOCK_MAX_MS = '1000' // each call well under it; two together over it
    const { withStateLock, trackRun, isStateLockHeld } = await import('@/lib/shared-state/mutex')
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const heldAtEnd: boolean[] = []
    const slow = async () => { await sleep(600); heldAtEnd.push(isStateLockHeld()) }
    await withStateLock(async () => {
      const { outsideStateLock } = await import('@/lib/shared-state')
      await Promise.all([1, 2].map(() => trackRun(slow, () => withStateLock(slow), () => outsideStateLock(async () => undefined))))
    })
    expect(heldAtEnd).toEqual([true, true])
    expect(err.mock.calls.some((c) => String(c[0]).includes('held the state lock'))).toBe(false)
  })

  it('a queued call that starts after the route ended takes a lock of its own', async () => {
    const { withStateLock, trackRun, isStateLockHeld } = await import('@/lib/shared-state/mutex')
    let second!: Promise<unknown>
    let own = false
    let held: boolean | undefined
    await withStateLock(async () => {
      void trackRun(() => sleep(30))
      second = trackRun(async () => { held = isStateLockHeld() }, () => withStateLock(async () => { own = true; held = isStateLockHeld() }))
    })
    await second
    expect(own).toBe(true)
    expect(held).toBe(true)
  })
})

describe('self-review: a refused wait inside execute() is retryable', () => {
  it('an error that says it is retryable keeps saying so in the envelope', async () => {
    const fs = await import('node:fs')
    expect(fs.readFileSync('packages/server/src/execute.ts', 'utf8')).toMatch(/\(err as \{ retryable\?: unknown \} \| null\)\?\.retryable === true/)
  })
})
