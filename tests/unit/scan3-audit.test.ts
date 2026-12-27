// @vitest-environment node
// Scan 2026-12-27, group S4 (docs/plans/security-remediation-3.md): audit.
// A1 caller-written text never decides masking (Medium); A2 every service
// event is marked (Low); A3 redaction gaps (Low); A4 a missing high-water
// mark or an unsigned head fails verification (Low).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import crypto from 'node:crypto'
import type { OperationContext } from '@navwebmcp/server'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const INTERNAL = 'getStoreStats' // visibility: "internal" (lib/operations/getStoreStats.ts)
const ENV = ['APP_BASE_URL']
const saved: Record<string, string | undefined> = {}

beforeEach(async () => {
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.REDIS_URL
  process.env.APP_BASE_URL = 'http://localhost:3000'
  await import('@/lib/operations/server')
  await import('@/lib/audit')
  await import('@/lib/management/service')
})
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  vi.restoreAllMocks()
})

const adminAgent = { userId: 'u_bob', role: 'admin', token: '', actor: { type: 'agent', userId: 'u_bob', role: 'admin', assurance: 'verified', agent: { clientId: 'c_admin' } }, meta: { requestId: crypto.randomUUID(), channel: 'mcp' } } as unknown as OperationContext
const agentTrail = async (action: string) => {
  const { execute } = await import('@navwebmcp/server')
  return ((await execute('queryAudit', { action, limit: 100 } as Any, adminAgent)) as Any).data.events as Any[]
}
const ip = () => `198.51.100.${Math.floor(Math.random() * 250) + 1}`
/** What an admin's agent can tell apart about an event: masked or not. */
const shape = (e: Any) => ({ masked: Boolean(e?.output?.masked), keys: Object.keys(e?.output ?? {}).sort().length > 0 })

describe('A1 caller-written text never decides how a control event is shown to an agent', () => {
  it('token refusals with an internal name and a made-up one as client_id and grant_type: the same shape', async () => {
    const { auditOAuthRefusal } = await import('@/lib/audit/refusals')
    const guess = `zz${crypto.randomUUID().slice(0, 6)}`
    await auditOAuthRefusal({ endpoint: 'token', error: 'invalid_client', clientId: INTERNAL, grantType: 'client_credentials', ip: ip() })
    await auditOAuthRefusal({ endpoint: 'token', error: 'invalid_client', clientId: guess, grantType: 'client_credentials', ip: ip() })
    await auditOAuthRefusal({ endpoint: 'token', error: 'unsupported_grant_type', grantType: INTERNAL, ip: ip() })
    await auditOAuthRefusal({ endpoint: 'token', error: 'unsupported_grant_type', grantType: guess, ip: ip() })
    const ev = await agentTrail('auth.oauth_token_refused')
    const of = (s: string) => ev.find((e) => JSON.stringify(e).includes(s) || (e.output?.masked && e.errorCode))
    expect(ev.every((e) => !e.output?.masked)).toBe(true)
    expect(shape(of(guess))).toEqual(shape(ev[0]))
  })

  it('the revocation endpoint and a failed sign-in\'s username: the same', async () => {
    const { auditOAuthRefusal, auditSignInFailure } = await import('@/lib/audit/refusals')
    await auditOAuthRefusal({ endpoint: 'revoke', error: 'invalid_client', clientId: INTERNAL, ip: ip() })
    await auditSignInFailure({ errorCode: 'INVALID_CREDENTIALS', detail: { username: INTERNAL }, ip: ip() })
    expect((await agentTrail('auth.oauth_revoke_refused')).some((e) => e.output?.masked)).toBe(false)
    expect((await agentTrail('auth.login')).some((e) => e.output?.masked)).toBe(false)
  })

  it('where the server itself names an internal operation, it stays masked', async () => {
    const { auditAdmin } = await import('@/lib/audit')
    await auditAdmin({ action: 'admin.approval_decided', outcome: 'success', actor: { type: 'human', userId: 'u_bob', role: 'admin', assurance: 'verified' }, detail: { operation: INTERNAL, clientId: 'c_x' } })
    const ev = (await agentTrail('admin.approval_decided'))
    expect(ev.length).toBeGreaterThan(0)
    expect(ev.every((e) => e.output?.masked)).toBe(true)
  })
})

describe('A2 every event about a service is hidden from an admin\'s agent', () => {
  it('a service refused at the MCP door (its actor names it, without actor.service)', async () => {
    const { auditDoorRefusal } = await import('@/lib/audit/refusals')
    await auditDoorRefusal({ principalKey: 's:svc_a2', actor: { type: 'agent', userId: 'service:svc_a2', role: 'admin', assurance: 'verified', agent: { clientId: '' } } as Any, channel: 'mcp', operation: 'getWaitTime', errorCode: 'INSUFFICIENT_CREDITS' })
    const { queryAudit } = await import('@/lib/audit')
    const raw = (await queryAudit({ limit: 500 })).events.filter((e: Any) => e.actor?.userId === 'service:svc_a2')
    expect(raw.length).toBe(1)
    expect(raw[0].service).toBe(true)
    expect(JSON.stringify(await agentTrail('getWaitTime'))).not.toContain('svc_a2')
  })

  it('the suppressed-events summary of a service token\'s rejections', async () => {
    const { auditTokenRejection } = await import('@/lib/audit/refusals')
    for (let i = 0; i < 8; i++) await auditTokenRejection({ surface: 'service', rejection: { kind: 'service', reason: 'revoked', serviceId: 'svc_a2b' } })
    // The next event from the same source, a window later, writes the summary first.
    const real = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => real + 61_000)
    globalThis.__rateLimits = undefined
    await auditTokenRejection({ surface: 'service', rejection: { kind: 'service', reason: 'revoked', serviceId: 'svc_a2b' } })
    const { queryAudit } = await import('@/lib/audit')
    const summaries = (await queryAudit({ limit: 500, action: 'audit.suppressed' })).events.filter((e: Any) => JSON.stringify(e).includes('svc_a2b'))
    expect(summaries.length).toBeGreaterThan(0)
    expect(summaries.every((e: Any) => e.service === true)).toBe(true)
    expect(JSON.stringify(await agentTrail('audit.suppressed'))).not.toContain('svc_a2b')
  })
})

describe('A3 nothing of a contact the patterns did not see whole is stored', () => {
  const pad = (n: number) => 'averylongname@example-domain.com '.repeat(40).slice(0, n) // shrinks a lot once masked
  it('an email, a card number and a phone number across the scan limit, after text that masking shortened', async () => {
    const { boundedText } = await import('@/lib/audit/redact')
    for (const [value, probe] of [
      ['jonathan.smith@company.example', /jon|smith/],
      ['4242 4242 4242 4242', /4242|424/],
      ['+1 (212) 555-0199', /\+1|\(2|212|555|019/],
    ] as const) {
      for (const cut of [2, 6, 10, 14]) {
        const s = pad(628 - cut) + ' ' + value + ' tail '.repeat(30)
        const out = boundedText(s).replace(/…\[\+\d+\]$/, '') // the "how much was cut" suffix
        expect(out, `${value} @${cut}`).not.toMatch(probe)
      }
    }
  })

  it('every address in a run joined by %2C, +, - or _ is masked', async () => {
    const { boundedText } = await import('@/lib/audit/redact')
    for (const join of ['%2C', '+', '-', '_']) {
      const out = boundedText(['ann@x.com', 'bob@y.org', 'cy@z.net'].join(join))
      expect(out, join).not.toMatch(/ann|bob|cy@|x\.com|y\.org|z\.net/)
    }
  })

  it('no digits of a number remain in a long space-separated list of phone numbers', async () => {
    const { boundedText } = await import('@/lib/audit/redact')
    const formats = [(i: number) => `555 ${1000 + i}`, (i: number) => `07 ${10 + i} ${20 + i}`, (i: number) => `(212) 555-${1000 + i}`, (i: number) => `212.555.${1000 + i}`, (i: number) => `212 555 ${1000 + i}`]
    for (const n of [5, 7, 9, 13, 21, 30]) {
      for (const fmt of formats) {
        const out = boundedText('Call ' + Array.from({ length: n }, (_, i) => fmt(i)).join(' '))
        expect(out, `${n} × ${fmt(0)}`).not.toMatch(/\d/)
      }
    }
  })

  it('still linear on long runs without a match', { timeout: 30_000 }, async () => {
    const { redact } = await import('@/lib/audit/redact')
    for (const s of ['a%'.repeat(40_000), '@a'.repeat(40_000), '1 '.repeat(40_000), 'a@b.c%2C'.repeat(10_000)]) {
      const t0 = Date.now()
      redact({ s })
      expect(Date.now() - t0).toBeLessThan(500)
    }
  })
})

describe('A4 a trail whose marks were removed fails verification', () => {
  const body = () => ({ v: 1, id: crypto.randomUUID(), ts: new Date().toISOString(), category: 'operation', action: 'getWaitTime', outcome: 'success', channel: 'ui', actor: { type: 'human', userId: 'u', role: 'customer', assurance: 'asserted' } })

  it('high-water mark deleted, newest events removed, head set to an earlier event in plain form: fails', async () => {
    const s = await import('@/lib/audit/store')
    for (let i = 0; i < 5; i++) await s.appendAuditEvent(body() as Any)
    const mem = globalThis.__auditStore! as Any
    const third = mem.events[2]
    mem.events = mem.events.slice(0, 3)
    mem.hwm = undefined
    mem.head = { seq: third.seq, hash: third.hash, raw: `${third.seq}:${third.hash}`, signed: false, valid: false }
    globalThis.__auditSeen = 0
    expect((await s.verifyAuditChain()).ok).toBe(false)
  })

  it('a signed head with its high-water mark deleted: fails too', async () => {
    const s = await import('@/lib/audit/store')
    for (let i = 0; i < 3; i++) await s.appendAuditEvent(body() as Any)
    const mem = globalThis.__auditStore! as Any
    mem.hwm = undefined
    globalThis.__auditSeen = 0
    expect(await s.verifyAuditChain()).toMatchObject({ ok: false, problem: 'head_rolled_back' })
  })
})

