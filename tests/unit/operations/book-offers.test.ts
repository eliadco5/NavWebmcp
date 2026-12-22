// @vitest-environment node
// book offers the comment (NavWebMcp 3.7.0): an agent's otherwise complete call
// gets one INPUT_REQUIRED round with the comment in input.offer; re-calling with
// input.known (and the comment, if the user gave one) books. People booking on
// the site see the comment box themselves and are never stopped.
import { describe, it, expect, beforeEach } from 'vitest'
import { customerCtx } from '@/tests/helpers'
import type { Actor, OperationContext } from '@navwebmcp/server'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let execute: (name: string, args: Record<string, unknown>, ctx: OperationContext) => Promise<any>

const agentActor: Actor = { type: 'agent', userId: 'u_alice', role: 'customer', assurance: 'verified', agent: { clientId: 'c_offers' } }
const agent: OperationContext = { ...customerCtx, actor: agentActor }
const person: OperationContext = { ...customerCtx, actor: { type: 'human', userId: 'u_alice', role: 'customer', assurance: 'asserted' } }

function futureDate(n: number): string {
  const d = new Date()
  d.setDate(d.getDate() + n)
  return d.toISOString().split('T')[0]
}

async function openSlot() {
  for (let i = 1; i < 14; i++) {
    const date = futureDate(i)
    const r = await execute('searchAvailability', { date, partySize: 2 }, customerCtx)
    if (r.success && r.data.slots.length > 0) return { date, time: r.data.slots[0].time as string, partySize: 2, name: 'Offer' }
  }
  throw new Error('no date with open slots in the next two weeks')
}

beforeEach(async () => {
  await import('@/lib/operations/index')
  ;({ execute } = await import('@navwebmcp/server'))
})

describe('book offers the comment (3.7.0)', () => {
  it('an agent with every required field gets one round offering the comment, and nothing is booked yet', async () => {
    const args = await openSlot()
    const r = await execute('book', args, agent)
    expect(r.success).toBe(false)
    expect(r.error.code).toBe('INPUT_REQUIRED')
    expect(r.error.input.ask).toEqual([])
    expect(r.error.input.offer).toEqual([
      { field: 'comment', prompt: expect.stringMatching(/comment for the restaurant/i), schema: { type: 'string', maxLength: 500, description: 'For the restaurant' } },
    ])
    expect(r.error.input.known).toEqual({ ...args, offersShown: true })
    const mine = await execute('listReservations', {}, customerCtx)
    expect(mine.data.reservations.some((x: { name: string; date: string; time: string }) => x.date === args.date && x.time === args.time)).toBe(false)
  })

  it('re-calling with known plus a comment books it with the comment, as a string on /api/call and untrusted in the schema', async () => {
    const args = await openSlot()
    const offered = await execute('book', args, agent)
    const r = await execute('book', { ...offered.error.input.known, comment: '  Birthday, a cake please  ' }, agent)
    expect(r.success).toBe(true)
    expect(r.data.reservation.comment).toBe('Birthday, a cake please')
    const got = await execute('getReservation', { reservationId: r.data.reservation.id }, customerCtx)
    expect(got.data.reservation.comment).toBe('Birthday, a cake please')
    const { isUntrustedText } = await import('@navwebmcp/server')
    const { ReservationSchema } = await import('@/lib/operations/schemas')
    expect(isUntrustedText(ReservationSchema.shape.comment.unwrap())).toBe(true)
  })

  it('re-calling with known alone books without a comment', async () => {
    const args = await openSlot()
    const offered = await execute('book', args, agent)
    const r = await execute('book', offered.error.input.known, agent)
    expect(r.success).toBe(true)
    expect(r.data.reservation.comment).toBeUndefined()
  })

  it('a person booking on the site is never stopped, with or without a comment', async () => {
    const args = await openSlot()
    const r = await execute('book', args, person)
    expect(r.success).toBe(true)
    const args2 = await openSlot()
    const r2 = await execute('book', { ...args2, comment: 'Quiet table' }, person)
    expect(r2.success).toBe(true)
    expect(r2.data.reservation.comment).toBe('Quiet table')
  })

  it('createReservation takes the comment too, and is not offered (no offers there)', async () => {
    const r = await execute('searchAvailability', { date: futureDate(3), partySize: 2 }, customerCtx)
    const slot = r.data.slots[0]
    if (!slot) return
    const created = await execute('createReservation', { slotId: slot.id, name: 'Direct', partySize: 2, comment: 'Near the window' }, agent)
    expect(created.success).toBe(true)
    expect(created.data.reservation.comment).toBe('Near the window')
  })

  it('an offer round is charged as a read; with offersShown it pays the composite', async () => {
    const { chargeFor, profile } = await import('@/lib/credits/policy')
    const { getOpByName } = await import('@navwebmcp/server')
    const ops = getOpByName()
    const p = profile('agent')
    const lookup = (n: string) => ops.get(n)
    const full = { date: futureDate(1), time: '18:00', partySize: 2, name: 'A' }
    const bookOp = ops.get('book')
    expect(chargeFor(bookOp, full, lookup, p, agentActor).weight).toBe(1)
    expect(chargeFor(bookOp, { ...full, offersShown: true }, lookup, p, agentActor).estimatedOps).toBe(4)
    expect(chargeFor(bookOp, full, lookup, p, { type: 'human' }).estimatedOps).toBe(4)
    expect(chargeFor(ops.get('invoke'), { name: 'book', args: full }, lookup, p, agentActor).estimatedOps).toBe(1)
  })

  it('describe_tool(book) lists the offer and stays inside one 4 KB credit size unit', async () => {
    const r = await execute('describe_tool', { name: 'book' }, customerCtx)
    expect(r.data.offers).toEqual(['comment'])
    expect(JSON.stringify(r).length).toBeLessThan(4096)
  })
})
