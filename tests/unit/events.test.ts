// @vitest-environment node
// MCP Events (NavWebMcp 2.9.0): which writes emit, poll from now and resume
// from a cursor, truncated past retention and maxAgeMs, RBAC at subscribe and
// at delivery, stable eventIds, cursor binding, and the payloads' wrapped text.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { adminCtx, customerCtx, supportCtx, executeApproved } from '@/tests/helpers'
import type { OperationContext } from '@navwebmcp/server'

const DATE = '2026-12-01'

async function setup() {
  await import('@/lib/operations/index')
  await import('@/lib/events')
  const exec = await import('@navwebmcp/server')
  const poll = await import('@/lib/events/poll')
  const { store } = await import('@/lib/store')
  return { ...exec, ...poll, store }
}

const viewerOf = (ctx: OperationContext, clientId = 'c_test') => ({ userId: ctx.userId, role: ctx.role, clientId })

async function book(ctx: OperationContext, name: string, partySize = 2) {
  const { execute, store } = await setup()
  const slot = store.searchAvailability(DATE, partySize)[0]
  const r = await execute('createReservation', { slotId: slot.id, name, partySize }, ctx)
  expect(r.success).toBe(true)
  return (r as { data: { reservation: { id: string } } }).data.reservation.id
}

afterEach(() => {
  delete process.env.EVENTS_RETENTION_SECONDS
  delete process.env.EVENTS_POLL_MS
})

describe('events/list', () => {
  it('lists the event types a role may subscribe to, each with poll, push (3.5.0) and webhook delivery and both schemas', async () => {
    const { listEventTypes } = await setup()
    const names = (role: 'customer' | 'support' | 'admin') => listEventTypes(role).map((t) => t.name)
    expect(names('customer')).toEqual(['reservation.created', 'reservation.cancelled', 'action.completed'])
    expect(names('support')).toEqual(['reservation.created', 'reservation.cancelled', 'table.status_changed', 'task.assigned', 'action.completed'])
    expect(names('admin')).toEqual(names('support'))
    for (const t of listEventTypes('admin')) {
      expect(t.delivery).toEqual(['poll', 'push', 'webhook'])
      expect((t.inputSchema as { type: string }).type).toBe('object')
      expect((t.inputSchema as { additionalProperties: boolean }).additionalProperties).toBe(false)
      expect((t.payloadSchema as { type: string }).type).toBe('object')
      expect(t).not.toHaveProperty('inputSchema.$schema')
    }
  })

  it("publishes free text in a payload as { untrusted }", async () => {
    const { listEventTypes } = await setup()
    const created = listEventTypes('admin').find((t) => t.name === 'reservation.created')!
    const guestName = (created.payloadSchema as { properties: Record<string, { type: string; properties?: Record<string, unknown> }> }).properties.guestName
    expect(guestName.type).toBe('object')
    expect(guestName.properties).toHaveProperty('untrusted')
  })
})

describe('events/poll', () => {
  it('a null cursor starts from now: no events, even ones that already happened', async () => {
    const { pollEvents } = await setup()
    await book(customerCtx, 'Before')
    const first = await pollEvents({ name: 'reservation.created', cursor: null }, viewerOf(supportCtx))
    expect(first).toMatchObject({ resultType: 'complete', events: [], truncated: false, hasMore: false, nextPollMs: 5000 })
    expect(first.cursor).toMatch(/^e1\./)
  })

  it('delivers what happened since the cursor, in order, once', async () => {
    const { pollEvents } = await setup()
    const v = viewerOf(supportCtx)
    const start = await pollEvents({ name: 'reservation.created' }, v)
    const a = await book(customerCtx, 'Ana', 2)
    const b = await book(customerCtx, 'Ben', 4)
    const next = await pollEvents({ name: 'reservation.created', cursor: start.cursor }, v)
    expect(next.events.map((e) => e.data.reservationId)).toEqual([a, b])
    expect(next.events[0]).toMatchObject({ name: 'reservation.created', data: { guestName: { untrusted: 'Ana' }, partySize: 2, date: DATE } })
    expect(next.events[0].eventId).toMatch(/^evt_/)
    expect(Date.parse(next.events[0].timestamp)).not.toBeNaN()
    const again = await pollEvents({ name: 'reservation.created', cursor: next.cursor }, v)
    expect(again.events).toEqual([])
  })

  it('re-polling the same cursor redelivers the same events with the same eventIds (dedupe by eventId)', async () => {
    const { pollEvents } = await setup()
    const v = viewerOf(adminCtx)
    const start = await pollEvents({ name: 'reservation.created' }, v)
    await book(customerCtx, 'Cy')
    const one = await pollEvents({ name: 'reservation.created', cursor: start.cursor }, v)
    const two = await pollEvents({ name: 'reservation.created', cursor: start.cursor }, v)
    expect(two.events.map((e) => e.eventId)).toEqual(one.events.map((e) => e.eventId))
  })

  it('maxEvents caps a batch and sets hasMore; the next poll drains the rest', async () => {
    const { pollEvents } = await setup()
    const v = viewerOf(adminCtx)
    const start = await pollEvents({ name: 'reservation.created' }, v)
    const ids = [await book(customerCtx, 'A'), await book(customerCtx, 'B'), await book(customerCtx, 'C')]
    const p1 = await pollEvents({ name: 'reservation.created', cursor: start.cursor, maxEvents: 2 }, v)
    expect(p1.events.map((e) => e.data.reservationId)).toEqual(ids.slice(0, 2))
    expect(p1.hasMore).toBe(true)
    const p2 = await pollEvents({ name: 'reservation.created', cursor: p1.cursor, maxEvents: 2 }, v)
    expect(p2.events.map((e) => e.data.reservationId)).toEqual(ids.slice(2))
    expect(p2.hasMore).toBe(false)
  })

  it('filters by the subscription arguments', async () => {
    const { pollEvents } = await setup()
    const v = viewerOf(adminCtx)
    const start = await pollEvents({ name: 'reservation.created', arguments: { minPartySize: 4 } }, v)
    await book(customerCtx, 'Small', 2)
    const big = await book(customerCtx, 'Big', 4)
    const next = await pollEvents({ name: 'reservation.created', arguments: { minPartySize: 4 }, cursor: start.cursor }, v)
    expect(next.events.map((e) => e.data.reservationId)).toEqual([big])
  })

  it('a customer only receives its own reservations (RBAC at delivery)', async () => {
    const { pollEvents } = await setup()
    const other: OperationContext = { userId: 'u_other', role: 'customer', token: 'tok_other' }
    const mine = await pollEvents({ name: 'reservation.created' }, viewerOf(customerCtx))
    const staff = await pollEvents({ name: 'reservation.created' }, viewerOf(supportCtx))
    const own = await book(customerCtx, 'Mine')
    await book(other, 'Theirs')
    const seen = await pollEvents({ name: 'reservation.created', cursor: mine.cursor }, viewerOf(customerCtx))
    expect(seen.events.map((e) => e.data.reservationId)).toEqual([own])
    const all = await pollEvents({ name: 'reservation.created', cursor: staff.cursor }, viewerOf(supportCtx))
    expect(all.events).toHaveLength(2)
  })

  it('refuses a subscription the role may not make, an unknown event type, and bad arguments', async () => {
    const { pollEvents, EVENTS_ERRORS } = await setup()
    await expect(pollEvents({ name: 'task.assigned' }, viewerOf(customerCtx))).rejects.toMatchObject({ code: EVENTS_ERRORS.Forbidden })
    await expect(pollEvents({ name: 'nope.happened' }, viewerOf(adminCtx))).rejects.toMatchObject({ code: EVENTS_ERRORS.NotFound, data: { kind: 'event' } })
    await expect(pollEvents({ name: 'reservation.created', arguments: { colour: 'red' } }, viewerOf(adminCtx))).rejects.toMatchObject({ code: EVENTS_ERRORS.InvalidParams })
    await expect(pollEvents({ name: 'reservation.created', arguments: { date: 'tomorrow' } }, viewerOf(adminCtx))).rejects.toMatchObject({ code: EVENTS_ERRORS.InvalidParams })
    await expect(pollEvents({}, viewerOf(adminCtx))).rejects.toMatchObject({ code: EVENTS_ERRORS.InvalidParams })
  })

  it('a role lost since the cursor was issued ends the subscription with Forbidden', async () => {
    const { pollEvents, EVENTS_ERRORS } = await setup()
    const start = await pollEvents({ name: 'table.status_changed' }, viewerOf(supportCtx))
    await expect(pollEvents({ name: 'table.status_changed', cursor: start.cursor }, { ...viewerOf(supportCtx), role: 'customer' }))
      .rejects.toMatchObject({ code: EVENTS_ERRORS.Forbidden })
  })

  it('a cursor only works for the caller, event type and arguments it was issued for', async () => {
    const { pollEvents, EVENTS_ERRORS } = await setup()
    const v = viewerOf(adminCtx)
    const { cursor } = await pollEvents({ name: 'reservation.created', arguments: { date: DATE } }, v)
    const bad = { code: EVENTS_ERRORS.InvalidParams }
    await expect(pollEvents({ name: 'reservation.cancelled', arguments: { date: DATE }, cursor }, v)).rejects.toMatchObject(bad)
    await expect(pollEvents({ name: 'reservation.created', arguments: {}, cursor }, v)).rejects.toMatchObject(bad)
    await expect(pollEvents({ name: 'reservation.created', arguments: { date: DATE }, cursor }, viewerOf(adminCtx, 'c_other'))).rejects.toMatchObject(bad)
    await expect(pollEvents({ name: 'reservation.created', arguments: { date: DATE }, cursor }, viewerOf(supportCtx))).rejects.toMatchObject(bad)
    const [v1, body, mac] = cursor.split('.')
    const forged = JSON.parse(Buffer.from(body, 'base64url').toString())
    forged.p = '1-0'
    const tampered = `${v1}.${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${mac}`
    await expect(pollEvents({ name: 'reservation.created', arguments: { date: DATE }, cursor: tampered }, v)).rejects.toMatchObject(bad)
    await expect(pollEvents({ name: 'reservation.created', arguments: { date: DATE }, cursor: 'p1.abc.def' }, v)).rejects.toMatchObject(bad)
  })

  it('a cursor older than the retention answers truncated: true and resumes from the oldest event kept', async () => {
    const { pollEvents } = await setup()
    process.env.EVENTS_RETENTION_SECONDS = '60'
    const v = viewerOf(adminCtx)
    const start = await pollEvents({ name: 'reservation.created' }, v, Date.now() - 120_000)
    const id = await book(customerCtx, 'Late')
    const next = await pollEvents({ name: 'reservation.created', cursor: start.cursor }, v)
    expect(next.truncated).toBe(true)
    expect(next.events.map((e) => e.data.reservationId)).toEqual([id])
    // The fresh cursor is current again.
    const after = await pollEvents({ name: 'reservation.created', cursor: next.cursor }, v)
    expect(after.truncated).toBe(false)
  })

  it('a quiet log keeps the cursor current: polling through a long quiet spell never truncates', async () => {
    const { pollEvents } = await setup()
    process.env.EVENTS_RETENTION_SECONDS = '60'
    const v = viewerOf(adminCtx)
    const t0 = Date.now()
    let c = (await pollEvents({ name: 'task.assigned' }, v, t0)).cursor
    for (const dt of [30_000, 60_000, 90_000, 120_000]) {
      const r = await pollEvents({ name: 'task.assigned', cursor: c }, v, t0 + dt)
      expect(r.truncated).toBe(false)
      c = r.cursor
    }
  })

  it('maxAgeMs bounds replay of a stale cursor and says truncated', async () => {
    const { pollEvents } = await setup()
    const v = viewerOf(adminCtx)
    const start = await pollEvents({ name: 'reservation.created' }, v, Date.now() - 10 * 60_000)
    const r = await pollEvents({ name: 'reservation.created', cursor: start.cursor, maxAgeMs: 60_000 }, v)
    expect(r.truncated).toBe(true)
    const fresh = await pollEvents({ name: 'reservation.created', cursor: r.cursor, maxAgeMs: 60_000 }, v)
    expect(fresh.truncated).toBe(false)
  })

  it('EVENTS_POLL_MS sets nextPollMs (never below 1 s)', async () => {
    const { pollEvents } = await setup()
    process.env.EVENTS_POLL_MS = '2500'
    expect((await pollEvents({ name: 'reservation.created' }, viewerOf(adminCtx))).nextPollMs).toBe(2500)
    process.env.EVENTS_POLL_MS = '10'
    expect((await pollEvents({ name: 'reservation.created' }, viewerOf(adminCtx))).nextPollMs).toBe(5000)
  })
})

describe('what emits', () => {
  async function drain(name: string, ctx: OperationContext, act: () => Promise<unknown>) {
    const { pollEvents } = await setup()
    const v = viewerOf(ctx)
    const start = await pollEvents({ name }, v)
    await act()
    return (await pollEvents({ name, cursor: start.cursor }, v)).events
  }

  it('cancelling (own or any) emits reservation.cancelled with what was removed', async () => {
    const { execute } = await setup()
    const id = await book(customerCtx, 'Gone', 3)
    const events = await drain('reservation.cancelled', customerCtx, () => executeApproved(execute, 'cancelReservation', { reservationId: id }, customerCtx))
    expect(events).toHaveLength(1)
    expect(events[0].data).toEqual({ reservationId: id, partySize: 3, date: DATE, time: expect.any(String) })
    const id2 = await book(customerCtx, 'Gone too')
    const byAdmin = await drain('reservation.cancelled', customerCtx, () => executeApproved(execute, 'cancelAnyReservation', { reservationId: id2 }, adminCtx))
    expect(byAdmin.map((e) => e.data.reservationId)).toEqual([id2])
  })

  it('a composite emits through the operations it runs (book → createReservation)', async () => {
    const { execute } = await setup()
    const events = await drain('reservation.created', adminCtx, () =>
      execute('book', { date: DATE, time: '20:00', partySize: 2, name: 'Composite' }, customerCtx))
    expect(events.map((e) => e.data.guestName)).toEqual([{ untrusted: 'Composite' }])
  })

  it('check-in and check-out emit occupancy changes; updateTableStatus emits a cleaning change', async () => {
    const { execute } = await setup()
    const seated = await drain('table.status_changed', supportCtx, () => execute('checkInGuest', { reservationId: 'res_003' }, supportCtx))
    expect(seated).toHaveLength(1)
    expect(seated[0].data).toMatchObject({ aspect: 'occupancy', status: 'occupied', reservationId: 'res_003' })
    const left = await drain('table.status_changed', supportCtx, () => executeApproved(execute, 'checkOutGuest', { reservationId: 'res_003' }, supportCtx))
    expect(left[0].data).toMatchObject({ tableId: seated[0].data.tableId, aspect: 'occupancy', status: 'available' })
    const cleaned = await drain('table.status_changed', supportCtx, () => execute('updateTableStatus', { tableId: 't_02', status: 'clean', updatedBy: 'staff_x' }, supportCtx))
    expect(cleaned[0].data).toEqual({ tableId: 't_02', aspect: 'cleaning', status: 'clean' })
  })

  it('task.assigned fires for a new task with an assignee and for a change of assignee, not otherwise', async () => {
    const { execute } = await setup()
    const created = await drain('task.assigned', supportCtx, async () => {
      await execute('createTask', { title: 'Nobody', department: 'Housekeeping', priority: 'low' }, supportCtx)
      await execute('createTask', { title: 'Fix the lamp', department: 'Maintenance', priority: 'high', assigneeId: 'u_carol' }, supportCtx)
    })
    expect(created).toHaveLength(1)
    expect(created[0].data).toMatchObject({ assigneeId: 'u_carol', title: { untrusted: 'Fix the lamp' }, department: 'Maintenance', priority: 'high' })
    const taskId = created[0].data.taskId as string
    const changes = await drain('task.assigned', supportCtx, async () => {
      await execute('updateTask', { taskId, priority: 'low' }, supportCtx)
      await execute('updateTask', { taskId, assigneeId: 'u_carol' }, supportCtx)
      await execute('updateTask', { taskId, assigneeId: 'u_bob' }, supportCtx)
    })
    expect(changes.map((e) => e.data.assigneeId)).toEqual(['u_bob'])
  })

  it('a dry run, a failed write and an idempotent replay emit nothing', async () => {
    const { execute, store } = await setup()
    const slot = store.searchAvailability(DATE, 2)[0]
    const events = await drain('reservation.created', adminCtx, async () => {
      await execute('createReservation', { slotId: slot.id, name: 'Dry', partySize: 2, dryRun: true }, customerCtx)
      await execute('createReservation', { slotId: 'slot_nope', name: 'Fail', partySize: 2 }, customerCtx)
      const args = { slotId: slot.id, name: 'Once', partySize: 2, idempotencyKey: 'k-events-1' }
      await execute('createReservation', args, customerCtx)
      await execute('createReservation', args, customerCtx)
    })
    expect(events.map((e) => e.data.guestName)).toEqual([{ untrusted: 'Once' }])
  })

  it('every event a source emits validates against its payload schema', async () => {
    const { EVENT_TYPE_BY_NAME } = await import('@/lib/events/types')
    const { EVENT_SOURCES } = await import('@/lib/events/sources')
    const { registry } = await import('@/lib/operations/index')
    const names = new Set(registry.map((op) => op.name))
    for (const op of Object.keys(EVENT_SOURCES)) {
      expect(names.has(op), op).toBe(true)
      expect(registry.find((o) => o.name === op)!.permission, op).toBe('write')
    }
    const { memoryEventLog } = await import('@navwebmcp/server')
    // Run one of each, then check the stored payloads (before wrapping) against the schemas.
    const { execute } = await setup()
    await book(customerCtx, 'Schema')
    await execute('updateTableStatus', { tableId: 't_01', status: 'dirty', updatedBy: 'x' }, supportCtx)
    await execute('createTask', { title: 'T', department: 'D', priority: 'low', assigneeId: 'u_x' }, supportCtx)
    const { z } = await import('zod')
    for (const [name, type] of EVENT_TYPE_BY_NAME) {
      for (const e of await memoryEventLog.read(name, '0-0', 0, 100)) {
        expect(z.object(type.payload).strict().safeParse(e.event.data).success, name).toBe(true)
      }
    }
  })
})

describe('the server log', () => {
  beforeEach(() => { delete process.env.REDIS_URL })

  it('falls back to the in-process log without Redis', async () => {
    const { serverEventLog } = await import('@/lib/events')
    await serverEventLog.append({ eventId: 'evt_1', name: 'x.y', timestamp: new Date().toISOString(), data: {} })
    expect(await serverEventLog.head('x.y')).toMatch(/^\d+-\d+$/)
    expect((await serverEventLog.read('x.y', '0-0', 0, 10)).map((e) => e.event.eventId)).toEqual(['evt_1'])
  })

  it('the in-process log drops entries past the retention and past the per-type cap', async () => {
    const { memoryEventLog, comparePos } = await import('@navwebmcp/server')
    process.env.EVENTS_MAX_PER_TYPE = '3'
    try {
      for (let i = 0; i < 5; i++) await memoryEventLog.append({ eventId: `e${i}`, name: 'cap.test', timestamp: '', data: {} })
      const kept = await memoryEventLog.read('cap.test', '0-0', 0, 10)
      expect(kept.map((e) => e.event.eventId)).toEqual(['e2', 'e3', 'e4'])
      expect(comparePos(kept[0].pos, kept[1].pos)).toBe(-1)
    } finally {
      delete process.env.EVENTS_MAX_PER_TYPE
    }
  })
})
