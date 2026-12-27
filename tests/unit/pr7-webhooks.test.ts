// @vitest-environment node
// The Copilot review of PR 7 (docs/plans/security-remediation-2.md): webhook
// delivery. Same fake receiver and MCP client as scan2-webhooks.test.ts.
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

// ── R2 ───────────────────────────────────────────────────────────────────────

describe('R2 the first queued event is re-checked too, after a gap POST', () => {
  it('the client is revoked while the gap envelope is being sent: no event goes out', async () => {
    await connect('support', 'u_carol', 'c_r2')
    const s = await sub(HOOK_A)
    const d = await deliverer()
    await d.drainDue(10)
    await bookFor('u_alice')
    const store = await import('@/lib/events/webhooks/store')
    const b = await store.backend()
    await b.put({ ...(await b.get(s.id as string))!, gapPending: true })
    const { revokeClient } = await import('@/lib/management/auth')
    answer = async (r) => {
      if (r.body.type === 'gap') await revokeClient('c_r2', 'u_bob')
      return echo(r)
    }
    await d.drainForTypes(['reservation.created'])
    expect(eventsTo(HOOK_A)).toHaveLength(0)
  })
})

// ── R15 ──────────────────────────────────────────────────────────────────────

describe('R15 an unsubscribe during a pass leaves nothing due', () => {
  it('removed while the pass is POSTing: no orphan entry in the due set', async () => {
    await connect('support', 'u_carol')
    const s = await sub(HOOK_A)
    const d = await deliverer()
    await d.drainDue(10)
    const store = await import('@/lib/events/webhooks/store')
    answer = async (r) => { if (!r.body.type) await store.remove(s.id as string); return { status: 500 } }
    await bookFor()
    await d.drainForTypes(['reservation.created'])
    expect(await store.getSubscription(s.id as string)).toBeNull()
    expect(globalThis.__webhookMemory!.due.has(s.id as string)).toBe(false)
  })
})
