// @vitest-environment node
// MCP Events push delivery (NavWebMcp 3.5.0): events/stream over the real MCP
// SDK. `active` first, events as notifications with cursors, heartbeats in quiet
// periods, the server's own close at its deadline and resume from the cursor,
// same-instance wake-ups, per-owner visibility, re-authorisation, stream slots,
// errors before any notification, and one credit charge per open.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import { z } from 'zod'
import type { Role } from '@/lib/auth'

const Any = z.object({}).passthrough()
type Note = { method: string; params: Record<string, unknown> & { cursor?: string; _meta?: Record<string, unknown> } }

const ENV = ['EVENTS_STREAM_MAX_MS', 'EVENTS_STREAM_POLL_MS', 'EVENTS_STREAM_REAUTH_MS', 'EVENTS_STREAM_HEARTBEAT_MS', 'EVENTS_MAX_STREAMS']
const clients: Client[] = []

beforeEach(() => {
  globalThis.__webhookBackground = 'off'
  for (const k of ENV) delete process.env[k]
  process.env.EVENTS_STREAM_MAX_MS = '1500'
  process.env.EVENTS_STREAM_HEARTBEAT_MS = '30000'
})

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close()
  globalThis.__webhookBackground = undefined
  for (const k of ENV) delete process.env[k]
})

interface Conn {
  client: Client
  notes: Note[]
  rpc: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
  stream: (params: Record<string, unknown>, opts?: { signal?: AbortSignal }) => Promise<Record<string, unknown>>
}

async function connect(role: Role, userId: string, clientId = `c_${userId}`): Promise<Conn> {
  await import('@/lib/operations/index')
  await import('@/lib/credits')
  const { registerMcpTools, withMcpAuthRole } = await import('@/lib/adapters/mcp')
  const { registerEvents } = await import('@/lib/adapters/mcp-events')
  const server = new McpServer({ name: 'test', version: '0.0.0' })
  await withMcpAuthRole(async () => { registerMcpTools(server); registerEvents(server); return new Response() }, () => role, () => 'tok')(new Request('http://localhost/api/mcp'))
  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  const send = clientT.send.bind(clientT)
  clientT.send = (msg, o) => send(msg, { ...o, authInfo: { token: 'tok', clientId, scopes: [], extra: { userId, role } } })
  await server.connect(serverT)
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  const notes: Note[] = []
  client.fallbackNotificationHandler = async (n) => { notes.push(n as Note) }
  await client.connect(clientT)
  clients.push(client)
  const rpc = (method: string, params: Record<string, unknown> = {}) => client.request({ method, params } as never, Any) as Promise<Record<string, unknown>>
  const stream = (params: Record<string, unknown>, opts: { signal?: AbortSignal } = {}) =>
    client.request({ method: 'events/stream', params: { name: 'reservation.created', arguments: {}, ...params } } as never, Any, { timeout: 30_000, ...opts }) as Promise<Record<string, unknown>>
  return { client, notes, rpc, stream }
}

async function bookFor(userId = 'u_alice', role: Role = 'customer') {
  const { execute } = await import('@navwebmcp/server')
  for (let i = 1; i < 30; i++) {
    const d = new Date(); d.setDate(d.getDate() + i)
    const date = d.toISOString().slice(0, 10)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = (await execute('searchAvailability', { date, partySize: 2 }, { userId, role, token: '' })) as any
    for (const slot of s.data?.slots ?? []) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const r = (await execute('book', { date, time: slot.time, partySize: 2, name: 'Pushed' }, { userId, role, token: '' })) as any
      if (r.success) return r.data.reservation as { id: string }
    }
  }
  throw new Error('could not book')
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await sleep(10)
  return cond()
}
const of = (notes: Note[], kind: string) => notes.filter((n) => n.method === `notifications/events/${kind}`)
const reservationOf = (n: Note) => (n.params.data as { reservationId?: string }).reservationId

// Booking through execute() and the first imports are slow on a loaded machine.
describe('events/stream', { timeout: 20_000 }, () => {
  it('confirms with active first, then delivers an event booked after it opened, once, with a cursor', async () => {
    process.env.EVENTS_STREAM_POLL_MS = '10000' // arrival must come from the same-instance wake-up
    const a = await connect('customer', 'u_alice')
    const done = a.stream({ cursor: null })
    expect(await until(() => of(a.notes, 'active').length === 1)).toBe(true)
    const active = a.notes[0]
    expect(active.method).toBe('notifications/events/active')
    expect(active.params).toMatchObject({ truncated: false, heartbeatMs: 30000 })
    expect(typeof active.params.cursor).toBe('string')
    expect(active.params._meta).toHaveProperty(['io.modelcontextprotocol/subscriptionId'])

    const booked = Date.now()
    const r = await bookFor()
    expect(await until(() => of(a.notes, 'event').length === 1, 1000)).toBe(true)
    expect(Date.now() - booked).toBeLessThan(1000)
    const ev = of(a.notes, 'event')[0]
    expect(ev.params).toMatchObject({ name: 'reservation.created' })
    expect(reservationOf(ev)).toBe(r.id)
    expect(typeof ev.params.eventId).toBe('string')
    expect(typeof ev.params.cursor).toBe('string')
    expect(ev.params._meta).toEqual(active.params._meta)

    // The final frame (resultType 'complete' on the wire; the 2025-era client codec drops resultType).
    const result = await done
    expect(result._meta).toMatchObject(active.params._meta as object)
    expect(of(a.notes, 'event')).toHaveLength(1)
  })

  it('finds events written elsewhere by reading the log every EVENTS_STREAM_POLL_MS', async () => {
    process.env.EVENTS_STREAM_POLL_MS = '200'
    const a = await connect('customer', 'u_alice')
    const done = a.stream({ cursor: null })
    await until(() => of(a.notes, 'active').length === 1)
    // Append straight to the log, as another instance would: no same-instance wake-up.
    const { memoryEventLog } = await import('@navwebmcp/server')
    await memoryEventLog.append({ eventId: 'evt_elsewhere', name: 'reservation.created', timestamp: new Date().toISOString(), owner: 'u_alice', data: { reservationId: 'r_elsewhere', date: '2026-12-30', time: '18:00', partySize: 2, name: 'Far' } } as never)
    expect(await until(() => of(a.notes, 'event').length === 1, 1000)).toBe(true)
    expect(of(a.notes, 'event')[0].params.eventId).toBe('evt_elsewhere')
    await done
  })

  it('a customer sees only its own reservations', async () => {
    const a = await connect('customer', 'u_alice')
    const done = a.stream({ cursor: null })
    await until(() => of(a.notes, 'active').length === 1)
    await bookFor('u_bob')
    const mine = await bookFor('u_alice')
    await until(() => of(a.notes, 'event').length >= 1)
    await done
    expect(of(a.notes, 'event').map(reservationOf)).toEqual([mine.id])
  })

  it('ends itself at the deadline; resuming from the last cursor gives the next events, none twice, none missed', async () => {
    const a = await connect('customer', 'u_alice')
    const first = a.stream({ cursor: null })
    await until(() => of(a.notes, 'active').length === 1)
    const r1 = await bookFor()
    await until(() => of(a.notes, 'event').length === 1)
    const started = Date.now()
    expect(await first).toHaveProperty(['_meta', 'io.modelcontextprotocol/subscriptionId'])
    expect(Date.now() - started).toBeLessThan(1600)
    const last = of(a.notes, 'event').at(-1)!.params.cursor!

    // Booked while no stream is open.
    const r2 = await bookFor()
    const r3 = await bookFor()
    a.notes.length = 0
    const second = a.stream({ cursor: last })
    await until(() => of(a.notes, 'event').length >= 2)
    await second
    expect(of(a.notes, 'active')[0].params.truncated).toBe(false)
    const ids = of(a.notes, 'event').map(reservationOf)
    expect(ids).toEqual([r2.id, r3.id])
    expect(ids).not.toContain(r1.id)
  })

  it('a poll cursor resumes a stream (the cursors are shared)', async () => {
    const a = await connect('customer', 'u_alice')
    const polled = await a.rpc('events/poll', { name: 'reservation.created', arguments: {}, cursor: null })
    const r = await bookFor()
    const done = a.stream({ cursor: polled.cursor })
    await until(() => of(a.notes, 'event').length === 1)
    await done
    expect(of(a.notes, 'event').map(reservationOf)).toEqual([r.id])
  })

  it('sends heartbeats with a cursor when quiet; resuming from one replays nothing old', async () => {
    process.env.EVENTS_STREAM_HEARTBEAT_MS = '200'
    process.env.EVENTS_STREAM_MAX_MS = '1000'
    const a = await connect('customer', 'u_alice')
    await bookFor()
    await a.stream({ cursor: null, heartbeatMs: 100 })
    expect(of(a.notes, 'active')[0].params.heartbeatMs).toBe(200)
    const beats = of(a.notes, 'heartbeat')
    expect(beats.length).toBeGreaterThanOrEqual(2)
    for (const b of beats) expect(typeof b.params.cursor).toBe('string')
    a.notes.length = 0
    await a.stream({ cursor: beats.at(-1)!.params.cursor })
    expect(of(a.notes, 'event')).toHaveLength(0)
  })

  it('grants the heartbeat within 5–30 s', async () => {
    const { grantHeartbeat } = await import('@/lib/events/stream')
    expect(grantHeartbeat(undefined)).toBe(30_000)
    expect(grantHeartbeat(10_000)).toBe(10_000)
    expect(grantHeartbeat(1_000)).toBe(5_000)
    expect(grantHeartbeat(600_000)).toBe(30_000)
  })

  it('a client that aborts frees its stream slot', async () => {
    process.env.EVENTS_STREAM_MAX_MS = '20000'
    const { openStreams } = await import('@/lib/events/stream')
    const a = await connect('customer', 'u_alice', 'c_abort')
    const ac = new AbortController()
    const done = a.stream({ cursor: null }, { signal: ac.signal }).catch((e) => e)
    await until(() => of(a.notes, 'active').length === 1)
    expect(openStreams('c_abort')).toBe(1)
    ac.abort()
    await done
    expect(await until(() => openStreams('c_abort') === 0, 2000)).toBe(true)
  })

  it('notifications/cancelled for the request (a 2025-era client) stops the stream on this instance', async () => {
    process.env.EVENTS_STREAM_MAX_MS = '20000'
    const { cancelStream, openStreams } = await import('@/lib/events/stream')
    const a = await connect('customer', 'u_alice', 'c_cancelled')
    const started = Date.now()
    const done = a.stream({ cursor: null })
    await until(() => of(a.notes, 'active').length === 1)
    const id = of(a.notes, 'active')[0].params._meta!['io.modelcontextprotocol/subscriptionId'] as number
    expect(cancelStream('c_other', id)).toBe(false)
    expect(cancelStream('c_cancelled', id)).toBe(true)
    await done
    expect(Date.now() - started).toBeLessThan(3000)
    expect(openStreams('c_cancelled')).toBe(0)
    expect(cancelStream('c_cancelled', id)).toBe(false)
  })

  it('a revoked agent client gets terminated, and the stream ends', async () => {
    process.env.EVENTS_STREAM_MAX_MS = '10000'
    process.env.EVENTS_STREAM_REAUTH_MS = '100'
    process.env.EVENTS_STREAM_POLL_MS = '100'
    const a = await connect('customer', 'u_alice', 'c_stream_revoked')
    const started = Date.now()
    const done = a.stream({ cursor: null })
    await until(() => of(a.notes, 'active').length === 1)
    const { revokeClient } = await import('@/lib/management/auth')
    await revokeClient('c_stream_revoked', 'u_bob')
    await done
    expect(Date.now() - started).toBeLessThan(3000)
    const t = of(a.notes, 'terminated')
    expect(t).toHaveLength(1)
    expect(t[0].params).toMatchObject({ error: { code: -32024, message: 'Forbidden', data: { reason: 'Access revoked' } } })
  })

  it('holds at most EVENTS_MAX_STREAMS open streams per agent client', async () => {
    process.env.EVENTS_STREAM_MAX_MS = '1000'
    process.env.EVENTS_MAX_STREAMS = '1'
    const a = await connect('customer', 'u_alice', 'c_capped')
    const first = a.stream({ cursor: null })
    await until(() => of(a.notes, 'active').length === 1)
    await expect(a.stream({ cursor: null })).rejects.toMatchObject({ code: -32025, data: { limit: 'streams', max: 1 } })
    await first
    // Released: another can open now.
    await expect(a.stream({ cursor: null })).resolves.toHaveProperty(['_meta', 'io.modelcontextprotocol/subscriptionId'])
  })

  it('refuses a bad subscription with a plain error, before any notification', async () => {
    const a = await connect('customer', 'u_alice')
    await expect(a.stream({ name: 'no.such' })).rejects.toMatchObject({ code: -32023 })
    await expect(a.stream({ name: 'table.status_changed' })).rejects.toMatchObject({ code: -32024 })
    await expect(a.stream({ arguments: { nope: 1 } })).rejects.toMatchObject({ code: -32602 })
    await expect(a.stream({ cursor: 'e1.bad.cursor' })).rejects.toMatchObject({ code: -32602 })
    await expect(a.stream({ heartbeatMs: 'soon' })).rejects.toMatchObject({ code: -32602 })
    expect(a.notes.filter((n) => n.method.startsWith('notifications/events/'))).toHaveLength(0)
  })

  it('is charged once, when it opens, like a poll', async () => {
    const a = await connect('customer', 'u_alice', 'c_metered')
    const result = await a.stream({ cursor: null })
    const credits = (result._meta as Record<string, { charged?: number }>)['navwebmcp/credits']
    expect(typeof credits?.charged).toBe('number')
  })
})
