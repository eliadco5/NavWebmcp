// @vitest-environment node
// When Redis is configured but its shared state can't be read, a request runs
// on this instance's own copy. A write there would be invisible to every other
// instance (an MCP booking the website never shows), so execute() refuses
// writes, retryable, and still serves reads. And the activity feed keeps each
// entry small, since all of it is read from Redis on every request.
import { describe, it, expect, afterEach } from 'vitest'
import type { OperationContext } from '@navwebmcp/server'

const ctx: OperationContext = {
  userId: 'u_alice', role: 'customer', token: '',
  actor: { type: 'agent', userId: 'u_alice', role: 'customer', assurance: 'verified', agent: { clientId: 'c_test' } },
  meta: { channel: 'mcp' },
} as OperationContext

afterEach(() => { delete process.env.REDIS_URL })

describe('degraded shared state', () => {
  it('refuses writes (retryable, nothing changed) and still serves reads', async () => {
    await import('@/lib/operations/index')
    const { execute } = await import('@navwebmcp/server')
    const { runWithDegraded } = await import('@/lib/shared-state')
    const { store } = await import('@/lib/store')
    const before = store.getReservations('u_alice').length
    const read = await runWithDegraded(true, () => execute('searchAvailability', { date: '2026-12-05', partySize: 2 }, ctx))
    expect(read.success).toBe(true)
    const write = await runWithDegraded(true, () => execute('book', { date: '2026-12-05', time: '18:00', partySize: 2, name: 'Lost?', offersShown: true }, ctx))
    expect(write.success).toBe(false)
    if (write.success) return
    expect(write.error).toMatchObject({ code: 'HANDLER_ERROR', retryable: true })
    expect(write.error.message).toMatch(/nothing was changed/)
    expect(store.getReservations('u_alice').length).toBe(before)
    // Not degraded: the same write goes through.
    const ok = await runWithDegraded(false, () => execute('book', { date: '2026-12-05', time: '18:00', partySize: 2, name: 'Kept', offersShown: true }, ctx))
    expect(ok.success).toBe(true)
  }, 30_000) // loads the whole registry: slow on a busy machine

  it('withSharedState marks a request degraded only when Redis is configured and unreadable', async () => {
    const { withSharedState, sharedStateDegraded } = await import('@/lib/shared-state')
    expect(await withSharedState(async () => sharedStateDegraded())()).toBe(false) // no REDIS_URL: local mode
  })
})

describe('the activity feed', () => {
  it('keeps a preview of a large input or output, not all of it', async () => {
    const { auditLog, MAX_ENTRY_JSON } = await import('@/lib/auditlog')
    const big = { rows: Array.from({ length: 500 }, (_, i) => ({ id: `r${i}`, note: 'x'.repeat(20) })) }
    const e = auditLog.record('listSomething', { q: 'small' }, true, 'agent', big)
    expect(e.input).toEqual({ q: 'small' })
    expect(e.output).toMatchObject({ truncated: true, bytes: JSON.stringify(big).length })
    expect((e.output as { preview: string }).preview.length).toBe(MAX_ENTRY_JSON)
    const small = auditLog.record('getOne', {}, true, 'agent', { id: 'r1' })
    expect(small.output).toEqual({ id: 'r1' })
  })
})
