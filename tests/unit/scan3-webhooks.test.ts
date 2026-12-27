// @vitest-environment node
// Scan 2026-12-27, group S2 (docs/plans/security-remediation-3.md): webhook
// delivery. W1's scripts are tested against a real Redis (redis-live W1);
// here: W1's due-queue part, W2 (a lost due signal), W3 (PR 9 #1) and W4
// (PR 9 #6). Same fake receiver and MCP client as pr8-webhooks.test.ts.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import crypto from 'node:crypto'
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import { z } from 'zod'
import type { Role } from '@/lib/auth'
import type { GuardedRequest, GuardedResponse } from '@/lib/net/guarded-fetch'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

const SECRET = 'whsec_' + crypto.randomBytes(32).toString('base64')
const SECRET2 = 'whsec_' + crypto.randomBytes(32).toString('base64')
const HOOK_A = 'https://hooks.example.com/mcp/a'

interface Received { url: string; body: Record<string, unknown> }
let received: Received[] = []
let answer: (r: Received) => Promise<{ status: number; body?: string }> = async () => ({ status: 200 })
const echo = async (r: Received) => (r.body.type === 'verification' ? { status: 200, body: JSON.stringify({ challenge: r.body.challenge }) } : { status: 200 })
const restore: (() => void)[] = []

beforeEach(async () => {
  received = []
  answer = echo
  globalThis.__webhookBackground = 'off'
  globalThis.__guardedFetch = async (url: URL, req: GuardedRequest): Promise<GuardedResponse> => {
    const r: Received = { url: url.toString(), body: req.body ? JSON.parse(req.body) : {} }
    received.push(r)
    const a = await answer(r)
    return { status: a.status, headers: {}, body: a.body ?? '' }
  }
  const { resetMemoryWebhooks } = await import('@/lib/events/webhooks/store')
  resetMemoryWebhooks()
})
afterEach(async () => {
  while (restore.length) restore.pop()!()
  await client?.close()
  globalThis.__guardedFetch = undefined
  globalThis.__webhookBackground = undefined
})

let client: Client
const AnyObj = z.object({}).passthrough()
const rpc = (method: string, params: Record<string, unknown> = {}) => client.request({ method, params } as never, AnyObj) as Promise<Record<string, unknown>>

async function connect(role: Role, userId: string, clientId = `c_${userId}`) {
  await import('@/lib/operations/index')
  const { registerMcpTools, withMcpAuthRole } = await import('@/lib/adapters/mcp')
  const { registerEvents } = await import('@/lib/adapters/mcp-events')
  const server = new McpServer({ name: 'test', version: '0.0.0' })
  await withMcpAuthRole(async () => { registerMcpTools(server); registerEvents(server); return new Response() }, () => role, () => 'tok')(new Request('http://localhost/api/mcp'))
  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  const send = clientT.send.bind(clientT)
  clientT.send = (msg, o) => send(msg, { ...o, authInfo: { token: 'tok', clientId, scopes: [], extra: { userId, role } } })
  await server.connect(serverT)
  client = new Client({ name: 'test-client', version: '0.0.0' })
  await client.connect(clientT)
}
const sub = (url: string, secret = SECRET) => rpc('events/subscribe', { name: 'reservation.created', arguments: {}, delivery: { mode: 'webhook', url, secret }, cursor: null })

async function bookFor(userId = 'u_alice', role: Role = 'customer') {
  const { execute } = await import('@navwebmcp/server')
  for (let i = 1; i < 20; i++) {
    const d = new Date(); d.setDate(d.getDate() + i)
    const date = d.toISOString().slice(0, 10)
    const s = (await execute('searchAvailability', { date, partySize: 2 }, { userId, role, token: '' })) as Any
    for (const slot of s.data?.slots ?? []) {
      const r = (await execute('book', { date, time: slot.time, partySize: 2, name: 'Hooked' }, { userId, role, token: '' })) as Any
      if (r.success) return r.data.reservation as { id: string }
    }
  }
  throw new Error('could not book')
}
const deliverer = () => import('@/lib/events/webhooks/deliver')
const eventsTo = (url: string) => received.filter((r) => r.url === url && !r.body.type)

describe('W1 a subscription whose pass keeps failing does not hold the front of the due queue', () => {
  it('three broken subscriptions due first: drainDue(3) still reaches another user\'s', async () => {
    await connect('support', 'u_carol')
    const s = await sub(HOOK_A)
    const store = await import('@/lib/events/webhooks/store')
    const b = await store.backend()
    const broken = ['sub_w1_x', 'sub_w1_y', 'sub_w1_z']
    const get = b.get
    b.get = async (id: string) => { if (broken.includes(id)) throw new Error('unreadable record'); return get(id) }
    restore.push(() => { b.get = get })
    for (const [i, id] of broken.entries()) await b.setDue(id, i + 1)
    const now = Date.now() + 1_000
    await b.setDue(s.id as string, now - 10)
    const d = await deliverer()
    let reached = false
    for (let call = 0; call < 3 && !reached; call++) {
      await d.drainDue(3, now)
      reached = !(await b.due(now, 10)).includes(s.id as string)
    }
    expect(reached).toBe(true)
    // ...and each broken one was moved later, not left at the front.
    const due = await b.due(now, 10)
    for (const id of broken) expect(due).not.toContain(id)
  })
})

describe('W2 a write that meets a held lease keeps its delivery signal', () => {
  it('an event appended during another pass\'s POST is delivered by the next sweep, with no further write', async () => {
    await connect('support', 'u_carol')
    const s = await sub(HOOK_A)
    const d = await deliverer()
    await d.drainDue(10)
    await bookFor('u_alice')
    let during = false
    answer = async (r) => {
      if (!r.body.type && !during) {
        during = true
        // A booking lands while this pass holds the lease: its drain finds it held.
        await bookFor('u_alice')
        await d.drainForTypes(['reservation.created'])
      }
      return echo(r)
    }
    await d.drainSubscription(s.id as string)
    expect(eventsTo(HOOK_A)).toHaveLength(1)
    answer = echo
    await d.drainDue(10)
    expect(eventsTo(HOOK_A)).toHaveLength(2)
  })
})

describe('W3 (PR 9 #1) a pass never carries its progress onto a new subscription with the same id', () => {
  it('unsubscribed and subscribed again during a POST: the new one keeps its own start and queue', async () => {
    await connect('support', 'u_carol')
    const s = await sub(HOOK_A)
    const d = await deliverer()
    await d.drainDue(10)
    answer = async (r) => (r.body.type ? echo(r) : { status: 500 })
    await bookFor('u_alice')
    await bookFor('u_alice')
    await d.drainForTypes(['reservation.created']) // two queued for retry
    const store = await import('@/lib/events/webhooks/store')
    let fresh: Any
    answer = async (r) => {
      if (r.body.type) return echo(r)
      if (fresh) return { status: 500 } // the old pass's second entry stays queued
      await store.remove(s.id as string)
      await sub(HOOK_A, SECRET2)
      fresh = await store.getSubscription(s.id as string)
      return echo(r)
    }
    await d.drainDue(10, Date.now() + 60_000)
    const after = (await store.getSubscription(s.id as string))!
    expect(after.createdAt).toBe(fresh.createdAt)
    expect(after.scanPos).toBe(fresh.scanPos)
    expect(after.pending).toHaveLength(0)
  })
})

describe('W4 (PR 9 #6) a queued event from 3.13.1 that can no longer be placed is reported as a gap', () => {
  it('a pending entry with no owner for an owner-scoped type: dropped, and the client is told', async () => {
    await connect('customer', 'u_alice')
    const s = await sub(HOOK_A)
    const d = await deliverer()
    await d.drainDue(10)
    const store = await import('@/lib/events/webhooks/store')
    const b = await store.backend()
    const rec = (await b.get(s.id as string))!
    const now = Date.now()
    rec.pending.push({ pos: `${now}-0`, eventId: 'evt_legacy', webhookId: 'msg_legacy', attempts: 1, firstAt: now, nextAt: 0,
      event: { eventId: 'evt_legacy', name: 'reservation.created', timestamp: new Date(now).toISOString(), data: {} } } as Any)
    await b.put(rec)
    await b.setDue(s.id as string, 0)
    await d.drainDue(10)
    await d.drainDue(10, Date.now() + 120_000)
    expect(eventsTo(HOOK_A)).toHaveLength(0)
    expect(received.some((r) => r.url === HOOK_A && r.body.type === 'gap')).toBe(true)
  })
})
