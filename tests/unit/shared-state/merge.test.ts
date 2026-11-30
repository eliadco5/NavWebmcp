// @vitest-environment node
// merge3 (lib/shared-state/merge.ts): two instances changed the same section
// since they both read it; the merge keeps both sides' changes record by record.
import { describe, it, expect } from 'vitest'
import { merge3 } from '@/lib/shared-state/merge'

const r = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, status: 'pending', ...extra })

describe('merge3', () => {
  it('takes the side that changed when only one did', () => {
    const base = { a: 1 }
    expect(merge3(base, { a: 1 }, { a: 2 })).toEqual({ a: 2 })
    expect(merge3(base, { a: 3 }, { a: 1 })).toEqual({ a: 3 })
  })

  it('a booking snapshot where both instances added a reservation keeps both', () => {
    const base = { reservations: [r('r0')], taken: ['s0'], tables: [['t1', { status: 'free' }]], bills: [] }
    const local = { reservations: [r('r0'), r('rA')], taken: ['s0', 'sA'], tables: base.tables, bills: [] }
    const remote = { reservations: [r('r0'), r('rB')], taken: ['s0', 'sB'], tables: base.tables, bills: [['b1', { total: 5 }]] }
    const m = merge3(base, local, remote) as typeof base & { bills: unknown[] }
    expect(m.reservations.map((x) => x.id)).toEqual(['r0', 'rB', 'rA'])
    expect(m.taken).toEqual(['s0', 'sB', 'sA'])
    expect(m.bills).toEqual([['b1', { total: 5 }]])
  })

  it('records by id: a change on each side to different records, and to different fields of one', () => {
    const base = [r('r1'), r('r2')]
    const local = [r('r1', { status: 'cancelled' }), r('r2')]
    const remote = [r('r1', { name: 'Renamed' }), r('r2', { status: 'checked-in' })]
    expect(merge3(base, local, remote)).toEqual([r('r1', { status: 'cancelled', name: 'Renamed' }), r('r2', { status: 'checked-in' })])
  })

  it('map pairs: added on both sides kept, deleted on either side gone, a both-changed value goes to local', () => {
    const base = [['a', 1], ['b', 2], ['c', 3]]
    const local = [['a', 10], ['c', 3], ['l', 1]] // changed a, deleted b, added l
    const remote = [['a', 20], ['b', 2], ['r', 1]] // changed a, deleted c, added r
    expect(merge3(base, local, remote)).toEqual([['a', 10], ['r', 1], ['l', 1]])
  })

  it('deleted on one side, changed on the other: local, the later writer, decides', () => {
    const base = [['a', { v: 1 }]]
    expect(merge3(base, [], [['a', { v: 2 }]])).toEqual([]) // local deleted, the later writer
    expect(merge3(base, [['a', { v: 2 }]], [])).toEqual([['a', { v: 2 }]]) // remote deleted, local changed it
  })

  it('string sets, and a counter both sides advanced (tasks seq) takes the larger', () => {
    expect(merge3(['x', 'y'], ['x'], ['x', 'y', 'z'])).toEqual(['x', 'z'])
    expect(merge3({ tasks: [], seq: 3 }, { tasks: [['task_004', {}]], seq: 4 }, { tasks: [['task_005', {}]], seq: 5 })).toEqual({ tasks: [['task_005', {}], ['task_004', {}]], seq: 5 })
  })

  it('a section that is new on both sides merges against nothing', () => {
    expect(merge3(undefined, [r('a')], [r('b')])).toEqual([r('b'), r('a')])
  })
})
