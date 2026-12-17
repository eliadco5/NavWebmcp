// @vitest-environment node
// book asks for what's missing (NavWebMcp 3.3.0): called without the date,
// party size, name or time, it answers INPUT_REQUIRED with the questions, and
// the free times once it knows the date and party size. Nothing is booked
// until every field is there.
import { describe, it, expect, beforeEach } from 'vitest'
import { customerCtx } from '@/tests/helpers'
import type { OperationContext } from '@navwebmcp/server'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let execute: (name: string, args: Record<string, unknown>, ctx: OperationContext) => Promise<any>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let bookOp: any

function futureDate(n: number): string {
  const d = new Date()
  d.setDate(d.getDate() + n)
  return d.toISOString().split('T')[0]
}

async function dateWithSlots(partySize = 2) {
  for (let i = 1; i < 14; i++) {
    const date = futureDate(i)
    const r = await execute('searchAvailability', { date, partySize }, customerCtx)
    if (r.success && r.data.slots.length > 0) return { date, slots: r.data.slots as { time: string; capacity: number }[] }
  }
  throw new Error('no date with open slots in the next two weeks')
}

async function reservationCount() {
  const r = await execute('listReservations', {}, customerCtx)
  return r.success ? (r.data.reservations as unknown[]).length : -1
}

beforeEach(async () => {
  await import('@/lib/operations/index')
  ;({ execute } = await import('@navwebmcp/server'))
  ;({ bookOp } = await import('@/lib/operations/book-op'))
})

describe('book asks for what is missing (3.3.0)', () => {
  it('publishes the asked fields as optional, saying the server asks for them', () => {
    for (const f of ['date', 'time', 'partySize', 'name']) {
      expect(bookOp.inputSchema[f].isOptional()).toBe(true)
      expect(bookOp.inputSchema[f].description).toMatch(/server asks for it/)
    }
  })

  it('book({}) asks for date, party size and name now, and the time later', async () => {
    const before = await reservationCount()
    const r = await execute('book', {}, customerCtx)
    expect(r.success).toBe(false)
    expect(r.error.code).toBe('INPUT_REQUIRED')
    expect(r.error.input.known).toEqual({})
    expect(r.error.input.ask.map((a: { field: string }) => a.field)).toEqual(['date', 'partySize', 'name'])
    expect(r.error.input.later).toEqual(['time'])
    const date = r.error.input.ask.find((a: { field: string }) => a.field === 'date')
    expect(date.schema.type).toBe('string')
    expect(date.options).toBeUndefined()
    expect(r.error.hint).toMatch(/input\.ask/)
    expect(await reservationCount()).toBe(before)
  })

  it('with the date and party size it offers the free times as choices', async () => {
    const { date, slots } = await dateWithSlots(2)
    const r = await execute('book', { date, partySize: 2, name: 'Alice' }, customerCtx)
    expect(r.error.code).toBe('INPUT_REQUIRED')
    expect(r.error.input.known).toMatchObject({ date, partySize: 2, name: 'Alice' })
    expect(r.error.input.later).toEqual([])
    const time = r.error.input.ask[0]
    expect(time.field).toBe('time')
    expect(time.options.map((o: { value: string }) => o.value)).toEqual(slots.map((s) => s.time))
    expect(time.options[0].label).toMatch(/seats/)
  })

  it('the third round, with a time it offered, books', async () => {
    const { date } = await dateWithSlots(2)
    const round2 = await execute('book', { date, partySize: 2, name: 'Alice' }, customerCtx)
    const pick = round2.error.input.ask[0].options[0].value
    const before = await reservationCount()
    const r = await execute('book', { ...round2.error.input.known, time: pick }, customerCtx)
    expect(r.success).toBe(true)
    expect(r.data.reservation).toMatchObject({ date, time: pick, partySize: 2, name: 'Alice' })
    expect(await reservationCount()).toBe(before + 1)
  })

  it('keeps the idempotencyKey in known, so the last round is still keyed', async () => {
    const r = await execute('book', { idempotencyKey: 'k-ask-1' }, customerCtx)
    expect(r.error.code).toBe('INPUT_REQUIRED')
    expect(r.error.input.known).toEqual({ idempotencyKey: 'k-ask-1' })
  })

  it('a field that is there but wrong is still INVALID_INPUT', async () => {
    const r = await execute('book', { date: 'tomorrow' }, customerCtx)
    expect(r.error.code).toBe('INVALID_INPUT')
    expect(r.error.details.map((d: { path: string }) => d.path)).toContain('date')
  })

  it('an unknown field is still INVALID_INPUT, not a question', async () => {
    const r = await execute('book', { color: 'red' }, customerCtx)
    expect(r.error.code).toBe('INVALID_INPUT')
  })

  it('a day with no free time is NO_AVAILABILITY, with a hint to ask for another date', async () => {
    const r = await execute('book', { date: futureDate(1), partySize: 20, name: 'Alice' }, customerCtx)
    // A party of 20 fits no table in the seed data.
    expect(r.error.code).toBe('NO_AVAILABILITY')
    expect(r.error.hint).toMatch(/another date/)
  })

  it('a time it did not offer is NO_AVAILABILITY, as before', async () => {
    const { date } = await dateWithSlots(2)
    const r = await execute('book', { date, partySize: 2, name: 'Alice', time: '03:00' }, customerCtx)
    expect(r.error.code).toBe('NO_AVAILABILITY')
  })

  it('describe_tool lists the fields it asks for', async () => {
    const r = await execute('describe_tool', { name: 'book' }, customerCtx)
    expect(r.data.asks).toEqual(['date', 'partySize', 'name', 'time'])
    expect(r.data.inputSchema.required ?? []).not.toContain('date')
  })

  it('a round that asks is charged as a read; the round that books pays the composite', async () => {
    const { chargeFor, profile } = await import('@/lib/credits/policy')
    const { getOpByName } = await import('@navwebmcp/server')
    const ops = getOpByName()
    const p = profile('agent')
    const lookup = (n: string) => ops.get(n)
    const asking = chargeFor(bookOp, {}, lookup, p)
    const full = chargeFor(bookOp, { date: futureDate(1), time: '18:00', partySize: 2, name: 'A' }, lookup, p)
    expect(asking.weight).toBe(1)
    expect(asking.estimatedOps).toBe(0)
    expect(full.estimatedOps).toBe(4)
    const viaInvoke = chargeFor(ops.get('invoke'), { name: 'book', args: {} }, lookup, p)
    expect(viaInvoke.estimatedOps).toBe(1)
  })
})
