// @vitest-environment node
// The 2026-12-25 scan and the Copilot review of PR 6
// (docs/plans/security-remediation-2.md): webhook delivery. Same fake
// receiver and MCP client as tests/unit/webhooks.test.ts.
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
const HOOK_B = 'https://hooks.example.com/mcp/b'

interface Received { url: string; body: Record<string, unknown> }
let received: Received[] = []
let answer: (r: Received) => Promise<{ status: number; body?: string }> = async () => ({ status: 200 })
const echo = async (r: Received) => (r.body.type === 'verification' ? { status: 200, body: JSON.stringify({ challenge: r.body.challenge }) } : { status: 200 })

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

// ── L30 ──────────────────────────────────────────────────────────────────────

describe('L30 a slow receiver doesn\'t hold up other subscribers', () => {
  it('A\'s receiver never answers; B gets its event through the next sweep, with no further write', { timeout: 15_000 }, async () => {
    await connect('support', 'u_carol')
    await sub(HOOK_A)
    await sub(HOOK_B)
    const d = await deliverer()
    await d.drainDue(10) // both settle; nothing due
    let releaseA!: () => void
    const hangA = new Promise<void>((r) => { releaseA = r })
    answer = async (r) => { if (r.url === HOOK_A && !r.body.type) await hangA; return echo(r) }
    await bookFor()
    const afterWrite = d.drainForTypes(['reservation.created'])
    await new Promise((r) => setTimeout(r, 100))
    await d.drainDue(10) // the next sweep, while A still hangs
    expect(eventsTo(HOOK_B)).toHaveLength(1)
    releaseA()
    await afterWrite
  })
})

// ── L33 ──────────────────────────────────────────────────────────────────────

describe('L33 a delivery pass never undoes a concurrent unsubscribe or refresh', () => {
  it('unsubscribed while a pass is POSTing: it stays unsubscribed', async () => {
    await connect('support', 'u_carol')
    const s = await sub(HOOK_A)
    const d = await deliverer()
    await d.drainDue(10)
    const store = await import('@/lib/events/webhooks/store')
    answer = async (r) => { if (!r.body.type) await store.remove(s.id as string); return echo(r) }
    await bookFor()
    await d.drainForTypes(['reservation.created'])
    expect(await store.getSubscription(s.id as string)).toBeNull()
  })

  it('refreshed (new secret) while a pass is POSTing: the new secret, subscriber and expiry survive', async () => {
    await connect('support', 'u_carol')
    const s = await sub(HOOK_A)
    const d = await deliverer()
    await d.drainDue(10)
    const store = await import('@/lib/events/webhooks/store')
    let refreshed: Any
    answer = async (r) => {
      if (!r.body.type && !refreshed) {
        const cur = (await store.getSubscription(s.id as string))!
        const op = await store.prepare(cur)
        refreshed = (await store.upsert({ ...cur, subscriber: { ...cur.subscriber, clientId: 'c_refreshed' }, secret: SECRET2, refreshBefore: cur.refreshBefore + 60_000, start: { pos: cur.scanPos, t: cur.scanT } }, op)).record
      }
      return echo(r)
    }
    await bookFor()
    await d.drainForTypes(['reservation.created'])
    const after = (await store.getSubscription(s.id as string))!
    expect(store.openSecret(after.secret)).toBe(SECRET2)
    expect(after.subscriber.clientId).toBe('c_refreshed')
    expect(after.refreshBefore).toBe(refreshed.refreshBefore)
  })
})

// ── L35 ──────────────────────────────────────────────────────────────────────

describe('L35 a queued event is re-checked just before it is sent', () => {
  it('another guest\'s event queued for a support subscriber who is then a customer: never sent', async () => {
    const { getUserById } = await import('@/lib/auth')
    const carol = getUserById('u_carol')! as Any
    const role = carol.role
    try {
      await connect('support', 'u_carol')
      await sub(HOOK_A)
      const d = await deliverer()
      await d.drainDue(10)
      answer = async (r) => (r.body.type ? echo(r) : { status: 500 })
      await bookFor('u_alice')
      await d.drainForTypes(['reservation.created']) // queued, first attempt failed
      const before = eventsTo(HOOK_A).length
      carol.role = 'customer'
      answer = echo
      await d.drainDue(10, Date.now() + 60_000)
      expect(eventsTo(HOOK_A).length).toBe(before)
    } finally {
      carol.role = role
    }
  })

  it('the client revoked during a pass: no further event goes out', async () => {
    await connect('support', 'u_carol', 'c_l35')
    await sub(HOOK_A)
    const d = await deliverer()
    await d.drainDue(10)
    answer = async (r) => (r.body.type ? echo(r) : { status: 500 })
    await bookFor('u_alice')
    await bookFor('u_alice')
    await d.drainForTypes(['reservation.created']) // two queued
    const { revokeClient } = await import('@/lib/management/auth')
    let first = true
    answer = async (r) => {
      if (!r.body.type && first) { first = false; await revokeClient('c_l35', 'u_bob') }
      return echo(r)
    }
    const before = eventsTo(HOOK_A).length
    await d.drainDue(10, Date.now() + 60_000)
    expect(eventsTo(HOOK_A).length - before).toBeLessThanOrEqual(1)
  })
})

// ── C9 ───────────────────────────────────────────────────────────────────────

describe('C9 a pass with a deadline starts no POST it couldn\'t finish and save', () => {
  it('a due event and a deadline 2 s away: nothing is POSTed, and the event is still pending (saved)', async () => {
    await connect('support', 'u_carol')
    const s = await sub(HOOK_A)
    const d = await deliverer()
    await d.drainDue(10)
    await bookFor()
    // The log is read and the event queued, but no POST starts this close to the deadline.
    await (d.drainSubscription as Any)(s.id, Date.now(), Date.now() + 2000)
    expect(eventsTo(HOOK_A)).toHaveLength(0)
    const store = await import('@/lib/events/webhooks/store')
    expect(((await store.getSubscription(s.id as string))!.pending as Any[]).some((p) => !p.done)).toBe(true)
    await d.drainDue(10)
    expect(eventsTo(HOOK_A)).toHaveLength(1)
  })
})
