// @vitest-environment node
// MCP Events webhook delivery (NavWebMcp 3.4.0): events/subscribe and
// events/unsubscribe over the real MCP SDK, endpoint verification, Standard
// Webhooks signing, delivery from the event log with retries, the safe
// watermark, re-authorisation, and the SSRF guard. The subscription contract
// runs twice: on our handlers and on mcp-handler's experimental helper
// (EVENTS_WEBHOOK_CONTROL=experimental), over the same store and worker.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import crypto from 'node:crypto'
import http from 'node:http'
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import { z } from 'zod'
import type { Role } from '@/lib/auth'
import type { GuardedRequest, GuardedResponse } from '@/lib/net/guarded-fetch'

const SECRET = 'whsec_' + crypto.randomBytes(32).toString('base64')
const SECRET2 = 'whsec_' + crypto.randomBytes(32).toString('base64')
const HOOK = 'https://hooks.example.com/mcp/alice'

// ── A fake receiver, behind the guarded fetch's test hook ────────────────────
interface Received { url: string; headers: Record<string, string>; body: Record<string, unknown>; raw: string }
let received: Received[] = []
let answer: (r: Received) => { status: number; body?: string } = () => ({ status: 200 })

function verifies(r: Received, secret = SECRET): boolean {
  const key = Buffer.from(secret.slice(6), 'base64')
  const expected = crypto.createHmac('sha256', key).update(`${r.headers['webhook-id']}.${r.headers['webhook-timestamp']}.${r.raw}`).digest('base64')
  return r.headers['webhook-signature'].split(' ').includes(`v1,${expected}`)
}
const echoChallenge = (r: Received) => (r.body.type === 'verification' ? { status: 200, body: JSON.stringify({ challenge: r.body.challenge }) } : { status: 200 })

beforeEach(async () => {
  received = []
  answer = echoChallenge
  globalThis.__webhookBackground = 'off'
  globalThis.__guardedFetch = async (url: URL, req: GuardedRequest): Promise<GuardedResponse> => {
    const r: Received = { url: url.toString(), headers: req.headers ?? {}, raw: req.body ?? '', body: req.body ? JSON.parse(req.body) : {} }
    received.push(r)
    const a = answer(r)
    return { status: a.status, headers: {}, body: a.body ?? '' }
  }
  const { resetMemoryWebhooks } = await import('@/lib/events/webhooks/store')
  resetMemoryWebhooks()
  delete process.env.EVENTS_WEBHOOK_CONTROL
  delete process.env.EVENTS_MAX_WEBHOOKS
})

afterEach(async () => {
  await client?.close()
  globalThis.__guardedFetch = undefined
  globalThis.__webhookBackground = undefined
})

// ── An MCP client ────────────────────────────────────────────────────────────
let client: Client
const Any = z.object({}).passthrough()
const rpc = (method: string, params: Record<string, unknown> = {}) => client.request({ method, params } as never, Any) as Promise<Record<string, unknown>>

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

const sub = (extra: Record<string, unknown> = {}) => rpc('events/subscribe', { name: 'reservation.created', arguments: {}, delivery: { mode: 'webhook', url: HOOK, secret: SECRET }, cursor: null, ...extra })

async function bookFor(userId = 'u_alice', role: Role = 'customer') {
  const { execute } = await import('@navwebmcp/server')
  for (let i = 1; i < 14; i++) {
    const d = new Date(); d.setDate(d.getDate() + i)
    const date = d.toISOString().slice(0, 10)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = (await execute('searchAvailability', { date, partySize: 2 }, { userId, role, token: '' })) as any
    const slot = s.data?.slots?.[0]
    if (!slot) continue
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = (await execute('book', { date, time: slot.time, partySize: 2, name: 'Hooked' }, { userId, role, token: '' })) as any
    if (r.success) return r.data.reservation as { id: string }
  }
  throw new Error('could not book')
}
const deliver = async (now?: number) => (await import('@/lib/events/webhooks/deliver')).drainForTypes(['reservation.created'], now)
const events = () => received.filter((r) => !r.body.type)

// ── The subscription contract, on both control paths ─────────────────────────
// mcp-handler 2.4's experimental helper still answers with an earlier draft's
// error codes (-32015 callback, -32011 for both not-found and forbidden) where
// SEP-3415 Final has -32027, -32023 and -32024. Asserted as is, so this test
// says so the day the helper catches up.
const CODES = {
  ours: { callback: -32027, notFound: -32023, forbidden: -32024 },
  experimental: { callback: -32015, notFound: -32011, forbidden: -32011 },
} as const

for (const path of ['ours', 'experimental'] as const) {
  describe(`subscribing (${path})`, () => {
    const code = CODES[path]
    beforeEach(() => { if (path === 'experimental') process.env.EVENTS_WEBHOOK_CONTROL = 'experimental' })

    it('events/list still lists poll and webhook delivery, and events/poll still works', async () => {
      await connect('customer', 'u_alice')
      const list = (await rpc('events/list')) as { events: { name: string; delivery: string[] }[] }
      const created = list.events.find((e) => e.name === 'reservation.created')!
      expect(created.delivery).toEqual(expect.arrayContaining(['poll', 'webhook']))
      const polled = await rpc('events/poll', { name: 'reservation.created', arguments: {}, cursor: null })
      expect(polled).toMatchObject({ events: [], truncated: false })
    })

    it('verifies the endpoint with a signed challenge, then grants a TTL and a cursor', async () => {
      await connect('customer', 'u_alice')
      const r = await sub()
      const v = received.find((x) => x.body.type === 'verification')!
      expect(v).toBeDefined()
      expect(verifies(v)).toBe(true)
      expect(v.headers['webhook-id']).toMatch(/^msg_verification_/)
      expect(v.headers['x-mcp-subscription-id']).toBe(r.id)
      expect(r.id).toMatch(/^sub_/)
      expect(typeof r.cursor).toBe('string')
      expect(r.truncated).toBe(false)
      const ttl = Date.parse(r.refreshBefore as string) - Date.now()
      expect(ttl).toBeGreaterThan(3_500_000)
      expect(ttl).toBeLessThanOrEqual(3_600_000)
    })

    it('a refresh keeps the id, skips re-verification, and reports delivery status', async () => {
      await connect('customer', 'u_alice')
      const first = await sub()
      const before = received.length
      const again = await sub({ ttlMs: 120_000 })
      expect(again.id).toBe(first.id)
      expect(received.length).toBe(before)
      expect(again.deliveryStatus).toMatchObject({ active: true, lastError: null })
      expect(Date.parse(again.refreshBefore as string) - Date.now()).toBeLessThanOrEqual(120_000)
    })

    it('an endpoint that does not echo the challenge is CallbackEndpointError challenge_failed', async () => {
      answer = () => ({ status: 200, body: '{"challenge":"nope"}' })
      await connect('customer', 'u_alice')
      await expect(sub()).rejects.toMatchObject({ code: code.callback, data: { reason: 'challenge_failed' } })
    })

    it('an endpoint answering 500 is CallbackEndpointError http_5xx', async () => {
      answer = () => ({ status: 500 })
      await connect('customer', 'u_alice')
      await expect(sub()).rejects.toMatchObject({ code: code.callback, data: { reason: 'http_5xx' } })
    })

    it('a secret that is not whsec_ + 24–64 bytes is InvalidParams', async () => {
      await connect('customer', 'u_alice')
      await expect(rpc('events/subscribe', { name: 'reservation.created', arguments: {}, delivery: { mode: 'webhook', url: HOOK, secret: 'whsec_c2hvcnQ=' } })).rejects.toMatchObject({ code: -32602 })
    })

    it('an http URL is InvalidParams', async () => {
      await connect('customer', 'u_alice')
      await expect(sub({ delivery: { mode: 'webhook', url: 'http://hooks.example.com/x', secret: SECRET } })).rejects.toMatchObject({ code: -32602 })
    })

    it('unsubscribe removes it; a second one is NotFound', async () => {
      await connect('customer', 'u_alice')
      await sub()
      await expect(rpc('events/unsubscribe', { name: 'reservation.created', arguments: {}, delivery: { url: HOOK } })).resolves.toBeDefined()
      await expect(rpc('events/unsubscribe', { name: 'reservation.created', arguments: {}, delivery: { url: HOOK } })).rejects.toMatchObject({ code: code.notFound })
    })

    it('a role that may not subscribe to the type is refused', async () => {
      await connect('customer', 'u_alice')
      await expect(sub({ name: 'task.assigned' })).rejects.toMatchObject({ code: code.forbidden })
    })

    it('delivers through the same worker: signed, with the subscription id', async () => {
      await connect('customer', 'u_alice')
      const s = await sub()
      await bookFor('u_alice')
      await deliver()
      const e = events()
      expect(e).toHaveLength(1)
      expect(verifies(e[0])).toBe(true)
      expect(e[0].headers['x-mcp-subscription-id']).toBe(s.id)
      expect(e[0].body).toMatchObject({ name: 'reservation.created' })
    })
  })
}

// ── Our handlers only: details the helper words its own way ──────────────────
describe('subscribe: limits and TTL', () => {
  it('a push mode on events/subscribe is Unsupported', async () => {
    await connect('customer', 'u_alice')
    await expect(sub({ delivery: { mode: 'push', url: HOOK, secret: SECRET } })).rejects.toMatchObject({ code: -32026, data: { feature: 'deliveryMode' } })
  })

  it('a private literal address is refused before any request', async () => {
    await connect('customer', 'u_alice')
    await expect(sub({ delivery: { mode: 'webhook', url: 'https://10.0.0.5/hook', secret: SECRET } })).rejects.toMatchObject({ code: -32602 })
    expect(received).toHaveLength(0)
  })

  it('TTL: a tiny suggestion is clamped up to a minute; null gets the 24 h maximum, never "no expiry"', async () => {
    await connect('customer', 'u_alice')
    const short = await sub({ ttlMs: 1000 })
    expect(Date.parse(short.refreshBefore as string) - Date.now()).toBeGreaterThan(55_000)
    const forever = await sub({ ttlMs: null })
    expect(forever.refreshBefore).not.toBeNull()
    expect(Date.parse(forever.refreshBefore as string) - Date.now()).toBeGreaterThan(86_000_000)
  })

  it('at most EVENTS_MAX_WEBHOOKS per principal: then ResourceExhausted', async () => {
    process.env.EVENTS_MAX_WEBHOOKS = '2'
    await connect('customer', 'u_alice')
    await sub({ arguments: { minPartySize: 1 } })
    await sub({ arguments: { minPartySize: 2 } })
    await expect(sub({ arguments: { minPartySize: 3 } })).rejects.toMatchObject({ code: -32025, data: { limit: 'subscriptions', max: 2 } })
  })

  it('expired grants do not count against the limit, and refreshing an expired key is not exempt', async () => {
    process.env.EVENTS_MAX_WEBHOOKS = '2'
    const store = await import('@/lib/events/webhooks/store')
    const mk = (n: number) => ({ id: `sub_q${n}`, principal: 'user:u_alice', name: 'reservation.created', arguments: {}, url: `https://hooks.example.com/q${n}` })
    const grant = async (n: number, refreshBefore: number) => store.upsert({ ...mk(n), subscriber: { userId: 'u_alice', role: 'customer', clientId: 'c' }, secret: SECRET, refreshBefore, start: { pos: '0-0', t: Date.now() } }, await store.prepare(mk(n)))
    await grant(1, Date.now() + 1000)
    await grant(2, Date.now() + 3_600_000)
    // 1 lapses (kept in the store, but no longer a live grant): room for a third key...
    await new Promise((r) => setTimeout(r, 1100))
    await grant(3, Date.now() + 3_600_000)
    // ...and now 2 and 3 are live: the lapsed key 1 can't just come back.
    await expect(store.prepare(mk(1))).rejects.toThrow(/At most 2/)
    // A live key refreshing is not a new subscription.
    await expect(store.prepare(mk(2))).resolves.toMatch(/^op_/)
  })

  it('concurrent subscribes cannot all take the last slot (attempts in flight count), and a failed attempt gives its slot back', async () => {
    process.env.EVENTS_MAX_WEBHOOKS = '1'
    const store = await import('@/lib/events/webhooks/store')
    const mk = (n: number) => ({ id: `sub_c${n}`, principal: 'user:u_alice', name: 'reservation.created', arguments: {}, url: `https://hooks.example.com/c${n}` })
    const results = await Promise.allSettled([1, 2, 3, 4].map((n) => store.prepare(mk(n))))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const winner = results.findIndex((r) => r.status === 'fulfilled')
    await store.release(mk(winner + 1), (results[winner] as PromiseFulfilledResult<string>).value)
    await expect(store.prepare(mk(4))).resolves.toMatch(/^op_/)
  })

  it('an upsert whose reservation was replaced between prepare and write is refused, and cannot clear the newer one', async () => {
    const store = await import('@/lib/events/webhooks/store')
    const key = { id: 'sub_fence', principal: 'user:u_alice', name: 'reservation.created', arguments: {}, url: 'https://hooks.example.com/fence' }
    const input = { ...key, subscriber: { userId: 'u_alice', role: 'customer' as const, clientId: 'c' }, secret: SECRET, refreshBefore: Date.now() + 3_600_000, start: { pos: '0-0', t: Date.now() } }
    const older = await store.prepare(key)
    const newer = await store.prepare(key)
    await expect(store.upsert(input, older)).rejects.toThrow(/superseded/)
    await store.release(key, older) // the older attempt gives up: the newer one's reservation stays
    await expect(store.upsert(input, newer)).resolves.toMatchObject({ created: true })
  })

  it('a rotated secret is used at once, and the old one still signs for a minute', async () => {
    await connect('customer', 'u_alice')
    await sub()
    await rpc('events/subscribe', { name: 'reservation.created', arguments: {}, delivery: { mode: 'webhook', url: HOOK, secret: SECRET2 } })
    await bookFor('u_alice')
    await deliver()
    const e = events()[0]
    expect(verifies(e, SECRET2)).toBe(true)
    expect(verifies(e, SECRET)).toBe(true)
    expect(e.headers['webhook-signature'].split(' ')).toHaveLength(2)
  })
})

// ── Delivery ─────────────────────────────────────────────────────────────────
describe('delivery', () => {
  it('a customer receives its own bookings and no one else\'s', async () => {
    await connect('customer', 'u_alice')
    await sub()
    await bookFor('u_dave')
    await bookFor('u_alice')
    await deliver()
    expect(events()).toHaveLength(1)
  })

  it('the body is an EventOccurrence with a safe-watermark cursor; free text is wrapped', async () => {
    await connect('customer', 'u_alice')
    await sub()
    await bookFor('u_alice')
    await deliver()
    const b = events()[0].body as Record<string, unknown>
    expect(Object.keys(b).sort()).toEqual(['cursor', 'data', 'eventId', 'name', 'timestamp'])
    expect((b.data as { guestName: unknown }).guestName).toEqual({ untrusted: 'Hooked' })
    expect(events()[0].headers['webhook-id']).toMatch(/^msg_[A-Za-z0-9_-]+$/)
  })

  it('a failure is retried on its own, with backoff and the same webhook-id; the watermark waits for it', async () => {
    let fail = true
    answer = (r) => (r.body.type === 'verification' ? echoChallenge(r) : { status: fail ? 503 : 200 })
    await connect('customer', 'u_alice')
    const s = await sub()
    await bookFor('u_alice')
    const t0 = Date.now()
    await deliver(t0)
    expect(events()).toHaveLength(1)
    const { getSubscription } = await import('@/lib/events/webhooks/store')
    const mid = (await getSubscription(s.id as string))!
    expect(mid.pending).toHaveLength(1)
    expect(mid.pending[0].attempts).toBe(1)
    expect(mid.status.lastError).toBe('http_5xx')
    // Too early: nothing.
    await deliver(t0 + 10_000)
    expect(events()).toHaveLength(1)
    // After the first backoff (30 s): retried with the same message id, and acknowledged.
    fail = false
    await deliver(t0 + 31_000)
    expect(events()).toHaveLength(2)
    expect(events()[1].headers['webhook-id']).toBe(events()[0].headers['webhook-id'])
    expect(events()[1].headers['webhook-timestamp']).toBeDefined()
    const after = (await getSubscription(s.id as string))!
    expect(after.pending).toHaveLength(0)
    expect(after.status).toMatchObject({ active: true, lastError: null })
  })

  it('410 Gone is not retried', async () => {
    answer = (r) => (r.body.type === 'verification' ? echoChallenge(r) : { status: 410 })
    await connect('customer', 'u_alice')
    const s = await sub()
    await bookFor('u_alice')
    await deliver()
    const { getSubscription } = await import('@/lib/events/webhooks/store')
    expect((await getSubscription(s.id as string))!.pending).toHaveLength(0)
    await deliver(Date.now() + 60_000)
    expect(events()).toHaveLength(1)
  })

  it('an event is abandoned once its 15-minute window is over (never sent late), and the watermark moves past it', async () => {
    answer = (r) => (r.body.type === 'verification' ? echoChallenge(r) : { status: 500 })
    await connect('customer', 'u_alice')
    const s = await sub()
    await bookFor('u_alice')
    let t = Date.now()
    // The backoffs put the fifth attempt at 17.5 minutes: past the window, so it is not sent.
    for (const wait of [0, 31_000, 121_000, 301_000, 601_000]) { t += wait; await deliver(t) }
    expect(events()).toHaveLength(4)
    const { getSubscription } = await import('@/lib/events/webhooks/store')
    expect((await getSubscription(s.id as string))!.pending).toHaveLength(0)
    await deliver(t + 3_600_000 - 1)
    expect(events()).toHaveLength(4)
  })

  it('a late successful retry is not sent either: the window is checked before the POST', async () => {
    answer = (r) => (r.body.type === 'verification' ? echoChallenge(r) : { status: 500 })
    await connect('customer', 'u_alice')
    await sub()
    await bookFor('u_alice')
    const t = Date.now()
    await deliver(t)
    expect(events()).toHaveLength(1)
    answer = echoChallenge
    await deliver(t + 16 * 60_000)
    expect(events()).toHaveLength(1)
  })

  it('a revoked agent client gets a signed terminated envelope, and the subscription is gone', async () => {
    await connect('customer', 'u_alice', 'c_revoke_me')
    const s = await sub()
    const { revokeClient } = await import('@/lib/management/auth')
    await revokeClient('c_revoke_me', 'u_bob')
    await bookFor('u_alice')
    await deliver()
    const t = received.find((r) => r.body.type === 'terminated')!
    expect(t).toBeDefined()
    expect(verifies(t)).toBe(true)
    expect(t.body).toMatchObject({ error: { code: -32024, data: { reason: 'Access revoked' } } })
    expect(events()).toHaveLength(0)
    const { getSubscription } = await import('@/lib/events/webhooks/store')
    expect(await getSubscription(s.id as string)).toBeNull()
  })

  it('an expired grant just ends, with nothing sent', async () => {
    await connect('customer', 'u_alice')
    const s = await sub({ ttlMs: 60_000 })
    await bookFor('u_alice')
    await deliver(Date.now() + 61_000)
    expect(events()).toHaveLength(0)
    const { getSubscription } = await import('@/lib/events/webhooks/store')
    expect(await getSubscription(s.id as string)).toBeNull()
  })

  it('a pass that raced an unsubscribe does not bring the subscription back', async () => {
    await connect('customer', 'u_alice')
    const s = await sub()
    await bookFor('u_alice')
    const { remove, getSubscription } = await import('@/lib/events/webhooks/store')
    answer = (r) => { if (!r.body.type) void remove(s.id as string); return { status: 200 } }
    await deliver()
    await new Promise((r) => setTimeout(r, 20))
    expect(await getSubscription(s.id as string)).toBeNull()
  })

  it('a pass that raced a refresh does not undo it', async () => {
    await connect('customer', 'u_alice')
    const s = await sub()
    await bookFor('u_alice')
    const { getSubscription } = await import('@/lib/events/webhooks/store')
    let refreshed: Promise<unknown> | undefined
    answer = (r) => { if (!r.body.type && !refreshed) refreshed = rpc('events/subscribe', { name: 'reservation.created', arguments: {}, delivery: { mode: 'webhook', url: HOOK, secret: SECRET2 } }); return { status: 200 } }
    await deliver()
    await refreshed
    const rec = (await getSubscription(s.id as string))!
    expect(rec).not.toBeNull()
    const { openSecret } = await import('@/lib/events/webhooks/store')
    expect(openSecret(rec.secret)).toBe(SECRET2)
  })

  it('a pass whose final write loses to a refresh leaves the queued delivery, and its webhook-id, for the retry', async () => {
    await connect('customer', 'u_alice')
    const s = await sub()
    await bookFor('u_alice')
    const { getSubscription } = await import('@/lib/events/webhooks/store')
    let posted: string | undefined
    answer = (r) => {
      if (!r.body.type) {
        posted ??= r.headers['webhook-id']
        // A refresh lands while the POST is out: the record's version moves, so the pass's final write is refused.
        globalThis.__webhookMemory!.recs.get(s.id as string)!.version! += 1
      }
      return { status: 200 }
    }
    await deliver()
    const rec = (await getSubscription(s.id as string))!
    expect(rec.pending).toHaveLength(1)
    expect(rec.pending[0].webhookId).toBe(posted)
    // The retry sends it under the same id.
    await deliver()
    expect(events().map((e) => e.headers['webhook-id'])).toEqual([posted, posted])
  })

  it('a pass that started before an unsubscribe and resubscribe cannot touch the new grant (version restarts, generation does not)', async () => {
    await connect('customer', 'u_alice')
    const s = await sub()
    const { getSubscription, remove, backend } = await import('@/lib/events/webhooks/store')
    const old = (await getSubscription(s.id as string))!
    await remove(s.id as string)
    await sub()
    const fresh = (await getSubscription(s.id as string))!
    expect(fresh.version).toBe(old.version) // the same number again...
    expect(fresh.gen).not.toBe(old.gen) // ...but another generation
    const b = await backend()
    expect(await b.delIf(old.id, old.version ?? 0, old.gen)).toBe(false)
    expect(await b.commitDrain({ ...old, version: (old.version ?? 0) + 1 }, old.version ?? 0, null)).toBe(false)
    expect(await getSubscription(s.id as string)).toMatchObject({ gen: fresh.gen })
  })

  it('every subscription to the type is marked due before the first POST, and a short budget leaves the rest to the sweep', async () => {
    await connect('customer', 'u_alice')
    await sub()
    await connect('customer', 'u_bob')
    await sub({ delivery: { mode: 'webhook', url: 'https://hooks.example.com/mcp/bob', secret: SECRET } })
    await bookFor('u_alice')
    const { backend } = await import('@/lib/events/webhooks/store')
    const { drainForTypes, drainDue } = await import('@/lib/events/webhooks/deliver')
    const b = await backend()
    // No time at all: nothing is POSTed, yet both are due.
    const before = received.length
    expect(await drainForTypes(['reservation.created'], Date.now(), { deadline: Date.now() })).toBe(0)
    expect(received.length).toBe(before)
    expect((await b.due(Date.now(), 10)).length).toBe(2)
    // The sweep picks them up.
    expect(await drainDue(10)).toBe(2)
  })

  it('an event queued for another user is not sent after the subscription is refreshed with a customer token', async () => {
    await connect('support', 'u_carol', 'c_carol')
    const s = await sub()
    await bookFor('u_alice')
    answer = (r) => (r.body.type === 'verification' ? echoChallenge(r) : { status: 500 })
    await deliver()
    expect(events()).toHaveLength(1)
    await client.close()
    // Carol, now holding only a customer-level token, refreshes: the queue is kept, her rights are not.
    await connect('customer', 'u_carol', 'c_carol')
    await sub()
    answer = echoChallenge
    await deliver(Date.now() + 60_000)
    expect(events()).toHaveLength(1)
    const { getSubscription } = await import('@/lib/events/webhooks/store')
    expect((await getSubscription(s.id as string))!.pending.filter((p) => !(p as { done?: boolean }).done)).toHaveLength(0)
  })

  it('a client revoked during the pass gets no further events', async () => {
    await connect('customer', 'u_alice', 'c_mid')
    await sub()
    await bookFor('u_alice')
    await bookFor('u_alice')
    const { revokeClient } = await import('@/lib/management/auth')
    answer = (r) => { if (!r.body.type) void revokeClient('c_mid', 'u_bob'); return { status: 200 } }
    await deliver()
    await new Promise((r) => setTimeout(r, 20))
    expect(events()).toHaveLength(1)
    expect(received.some((r) => r.body.type === 'terminated')).toBe(true)
  })

  it('a demo user keeps the role their token carries: bob with a customer token is not an admin to the event log', async () => {
    const { currentViewer } = await import('@/lib/events/access')
    const now = await currentViewer({ userId: 'u_bob', role: 'customer', clientId: 'c' })
    expect(now).toMatchObject({ ok: true, viewer: { role: 'customer' } })
  })

  it('a due marker whose subscription is gone is dropped, not retried for ever', async () => {
    const { backend } = await import('@/lib/events/webhooks/store')
    const { drainDue } = await import('@/lib/events/webhooks/deliver')
    const b = await backend()
    await b.setDue('sub_ghost', Date.now())
    expect(await b.due(Date.now() + 1, 10)).toContain('sub_ghost')
    await drainDue(5)
    expect(await b.due(Date.now() + 1, 10)).not.toContain('sub_ghost')
  })

  it('an event appended while a pass holds the lease is not lost: the subscription is marked due again', async () => {
    await connect('customer', 'u_alice')
    const s = await sub()
    const { backend } = await import('@/lib/events/webhooks/store')
    const { drainSubscription } = await import('@/lib/events/webhooks/deliver')
    const b = await backend()
    await b.setDue(s.id as string, null)
    const held = await b.lease(`sub:${s.id}`, 5000)
    expect(await drainSubscription(s.id as string)).toBeNull() // skipped: the lease is taken
    await b.release(`sub:${s.id}`, held!)
    // The holder lets go and finds the signal... here it is the next pass that takes it.
    await bookFor('u_alice')
    await deliver()
    expect(events()).toHaveLength(1)
  })

  it('two drains at once deliver an event once (the lease)', async () => {
    await connect('customer', 'u_alice')
    await sub()
    await bookFor('u_alice')
    await Promise.all([deliver(), deliver(), deliver()])
    expect(events()).toHaveLength(1)
  })

  it('a replay from a cursor redelivers what came after it', async () => {
    await connect('customer', 'u_alice')
    const s = await sub()
    await bookFor('u_alice')
    await deliver()
    expect(events()).toHaveLength(1)
    // The client lost its endpoint state: unsubscribe, then subscribe again from the old cursor.
    await rpc('events/unsubscribe', { name: 'reservation.created', arguments: {}, delivery: { url: HOOK } })
    await sub({ cursor: s.cursor })
    await deliver()
    expect(events()).toHaveLength(2)
    expect(events()[1].body.eventId).toBe(events()[0].body.eventId)
  })
})

// ── Signing and the SSRF guard ───────────────────────────────────────────────
describe('signing', () => {
  it('matches the Standard Webhooks reference vector', async () => {
    const { signature } = await import('@/lib/events/webhooks/sign')
    expect(signature('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}'))
      .toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=')
  })

  it('accepts only whsec_ + base64 of 24–64 bytes', async () => {
    const { secretBytes } = await import('@/lib/events/webhooks/sign')
    expect(secretBytes(SECRET)?.length).toBe(32)
    expect(secretBytes('whsec_' + crypto.randomBytes(23).toString('base64'))).toBeNull()
    expect(secretBytes('whsec_' + crypto.randomBytes(65).toString('base64'))).toBeNull()
    expect(secretBytes('sk_' + crypto.randomBytes(32).toString('base64'))).toBeNull()
    expect(secretBytes('whsec_not*base64')).toBeNull()
  })
})

describe('the guarded fetch', () => {
  beforeEach(() => { globalThis.__guardedFetch = undefined })

  it('knows the non-public ranges, v4 and v6', async () => {
    const { privateAddress } = await import('@/lib/net/guarded-fetch')
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1']) {
      expect(privateAddress(ip), ip).toBe(true)
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111']) expect(privateAddress(ip), ip).toBe(false)
  })

  it('an IPv4-mapped IPv6 address is judged by its IPv4, in any spelling (URL parsing writes it in hex)', async () => {
    const { privateAddress, checkUrl } = await import('@/lib/net/guarded-fetch')
    expect(new URL('https://[::ffff:127.0.0.1]/').hostname).toBe('[::ffff:7f00:1]')
    for (const ip of ['::ffff:7f00:1', '::ffff:7f00:0001', '0:0:0:0:0:ffff:7f00:1', '::ffff:a00:1', '::ffff:c0a8:101', '::ffff:a9fe:a9fe', '::7f00:1', '64:ff9b::7f00:1', 'fe80::1%eth0']) {
      expect(privateAddress(ip), ip).toBe(true)
    }
    expect(privateAddress('::ffff:808:808')).toBe(false) // 8.8.8.8
    expect(() => checkUrl(new URL('https://[::ffff:127.0.0.1]/'))).toThrow(/public/)
    expect(() => checkUrl(new URL('https://[::ffff:7f00:1]/'))).toThrow(/public/)
  })

  it('refuses http, credentials and private literals before any I/O', async () => {
    const { checkUrl } = await import('@/lib/net/guarded-fetch')
    expect(() => checkUrl(new URL('http://example.com/'))).toThrow(/https/)
    expect(() => checkUrl(new URL('https://u:p@example.com/'))).toThrow(/credentials/)
    expect(() => checkUrl(new URL('https://127.0.0.1/'))).toThrow(/public/)
    expect(() => checkUrl(new URL('https://[::1]/'))).toThrow(/public/)
  })

  it('a name that resolves to a private address is refused at connect time', async () => {
    const { guardedRequest } = await import('@/lib/net/guarded-fetch')
    await expect(guardedRequest(new URL('https://localhost:9/'))).rejects.toMatchObject({ reason: 'blocked' })
  })

  it('never follows a redirect', async () => {
    const server = http.createServer((_req, res) => { res.writeHead(302, { location: 'http://169.254.169.254/' }); res.end() })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as { port: number }).port
    process.env.NAVWEBMCP_INSECURE_OUTBOUND_ORIGINS = `http://127.0.0.1:${port}`
    try {
      const { guardedRequest } = await import('@/lib/net/guarded-fetch')
      const r = await guardedRequest(new URL(`http://127.0.0.1:${port}/`))
      expect(r.status).toBe(302)
    } finally {
      delete process.env.NAVWEBMCP_INSECURE_OUTBOUND_ORIGINS
      server.close()
    }
  })

  it('the local-testing escape hatch is never honoured in production', async () => {
    const { checkUrl } = await import('@/lib/net/guarded-fetch')
    process.env.NAVWEBMCP_INSECURE_OUTBOUND_ORIGINS = 'http://127.0.0.1:4100'
    process.env.VERCEL_ENV = 'production'
    try {
      expect(() => checkUrl(new URL('http://127.0.0.1:4100/hook'))).toThrow()
    } finally {
      delete process.env.NAVWEBMCP_INSECURE_OUTBOUND_ORIGINS
      delete process.env.VERCEL_ENV
    }
  })
})
