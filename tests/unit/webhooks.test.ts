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

  it('after 5 attempts an event is abandoned, and the watermark moves past it', async () => {
    answer = (r) => (r.body.type === 'verification' ? echoChallenge(r) : { status: 500 })
    await connect('customer', 'u_alice')
    const s = await sub()
    await bookFor('u_alice')
    let t = Date.now()
    for (const wait of [0, 31_000, 121_000, 301_000, 601_000]) { t += wait; await deliver(t) }
    expect(events()).toHaveLength(5)
    const { getSubscription } = await import('@/lib/events/webhooks/store')
    expect((await getSubscription(s.id as string))!.pending).toHaveLength(0)
    await deliver(t + 3_600_000 - 1)
    expect(events()).toHaveLength(5)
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
