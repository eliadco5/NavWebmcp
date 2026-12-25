// @vitest-environment node
// Security phase P5 (NavWebMcp 3.12.0): who may see or change what. One case
// (or a few) per finding of the 2026-12-24 scan this phase closes.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import type { OperationContext } from '@navwebmcp/server'
import { adminCtx, customerCtx, supportCtx } from '@/tests/helpers'

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))

const ENV = ['AUTH_MODE', 'IDP_ROLE_MAP', 'IDP_PERMISSION_MAP']
const saved: Record<string, string | undefined> = {}
beforeEach(async () => {
  jar.clear()
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.REDIS_URL
  await import('@/lib/operations/server')
})
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
})

type R = { success: boolean; data?: any; error?: any } // eslint-disable-line @typescript-eslint/no-explicit-any
const exec = async (name: string, args: Record<string, unknown>, ctx: OperationContext) =>
  (await import('@navwebmcp/server')).execute(name, args, ctx) as Promise<R>

describe("a customer reaches only their own guest record", () => {
  it.each(['getLoyaltyStatus', 'getGuestPreferences'])('%s: another guest is NOT_FOUND, directly and inside invoke', async (name) => {
    for (const guestId of ['g_001', 'g_002', 'g_003']) {
      expect((await exec(name, { guestId }, customerCtx)).error?.code).toBe('NOT_FOUND')
      const batch = await exec('invoke', { calls: [{ name, args: { guestId } }] }, customerCtx)
      expect(batch.data.results[0].error.code).toBe('NOT_FOUND')
    }
    expect((await exec(name, { guestId: 'g_001' }, supportCtx)).success).toBe(true)
    const svc = (await import('@navwebmcp/server')).serviceContext({ id: 'crm-sync', operations: [name] }, 'svc.t')
    expect((await exec(name, { guestId: 'g_001' }, svc)).success).toBe(true)
  })

  it("updateGuestPreferences: another guest's record is refused, also as a dry run, and stays byte-for-byte unchanged", async () => {
    const { crmPreferences } = await import('@/lib/seed')
    const before = JSON.stringify(crmPreferences().get('g_002') ?? null)
    expect((await exec('updateGuestPreferences', { guestId: 'g_002', specialNotes: 'poisoned' }, customerCtx)).error.code).toBe('NOT_FOUND')
    expect((await exec('updateGuestPreferences', { guestId: 'g_002', specialNotes: 'poisoned', dryRun: true }, customerCtx)).error.code).toBe('NOT_FOUND')
    expect((await exec('invoke', { name: 'updateGuestPreferences', args: { guestId: 'g_002', specialNotes: 'poisoned' } }, customerCtx)).error?.code).toBe('NOT_FOUND')
    expect(JSON.stringify(crmPreferences().get('g_002') ?? null)).toBe(before)
    expect((await exec('updateGuestPreferences', { guestId: 'g_002', specialNotes: 'from support' }, supportCtx)).success).toBe(true)
  })
})

describe('cancelling follows the reservation life cycle', () => {
  it('a checked-in reservation is refused for its owner and for an admin, in the preview and the run', async () => {
    const { store } = await import('@/lib/store')
    const { executeApproved } = await import('@/tests/helpers')
    const { execute } = await import('@navwebmcp/server')
    store.updateReservation('res_001', { userId: 'u_alice' })
    const own = await exec('cancelReservation', { reservationId: 'res_001' }, customerCtx)
    expect(own.error.code).toBe('INVALID_STATE')
    const admin = await executeApproved(execute, 'cancelAnyReservation', { reservationId: 'res_001' }, adminCtx) as R
    expect(admin.error.code).toBe('INVALID_STATE')
    expect(store.getReservationById('res_001')?.status).toBe('checked-in')
    // Every occupied table still maps to a reservation.
    for (const t of store.tables.values()) if (t.reservationId) expect(store.getReservationById(t.reservationId)).toBeDefined()
  })
})

describe('Apps tools answer a hidden operation like a made-up one', () => {
  it('review_action and show_dashboard checks', async () => {
    const { checkReview, checkDashboard } = await import('@navwebmcp/server/mcp')
    for (const access of ['customer', 'support', 'admin'] as const) {
      const hidden = checkReview({ name: 'getStoreStats' }, access)
      const madeUp = checkReview({ name: 'noSuchOpAtAll' }, access)
      expect(JSON.stringify(hidden).replaceAll('getStoreStats', 'X')).toBe(JSON.stringify(madeUp).replaceAll('noSuchOpAtAll', 'X'))
      const d1 = checkDashboard({ panels: [{ name: 'getStoreStats' }] }, access)
      const d2 = checkDashboard({ panels: [{ name: 'noSuchOpAtAll' }] }, access)
      expect(d1.ok).toBe(d2.ok)
    }
  })
})

describe("an agent's audit query is shaped only by what it may see", () => {
  it('a real internal operation that ran answers like a made-up name; the cursor points at a shown event', async () => {
    await import('@/lib/audit')
    const s = await import('@navwebmcp/server')
    s.installAuditRecorder((await import('@/lib/audit')).auditOperation)
    await import('@/lib/management/service')
    const svc = s.serviceContext({ id: 'monitor', operations: ['getStoreStats'] }, 'svc.t')
    for (let i = 0; i < 5; i++) await exec('getStoreStats', {}, svc)
    const agent: OperationContext = { ...adminCtx, actor: { type: 'agent', userId: 'u_bob', role: 'admin', assurance: 'verified', agent: { clientId: 'c_a' } } }
    const real = await exec('queryAudit', { action: 'getStoreStats', limit: 2 }, agent)
    const fake = await exec('queryAudit', { action: 'noSuchOpZz', limit: 2 }, agent)
    expect(real.data).toEqual(fake.data)
    const byService = await exec('queryAudit', { channel: 'service', limit: 2 }, agent)
    expect(byService.data.count).toBe(0)
    expect(byService.data.nextBeforeSeq).toBeUndefined()
  })
})

async function ssoAdmin(groups: string[]) {
  process.env.AUTH_MODE = 'idp'
  process.env.IDP_ROLE_MAP = JSON.stringify({ managers: 'admin' })
  process.env.IDP_PERMISSION_MAP = JSON.stringify({
    'no-audit': { deny: ['queryAudit', 'listUserSessions'] },
    'no-payments': { deny: ['listPayments'] },
  })
  const { upsertIdpUser } = await import('@/lib/access/idp-users')
  const rec = await upsertIdpUser({ protocol: 'oidc', issuer: 'https://idp.test', subject: `adm-${groups.join('-')}`, displayName: 'A', groups })
  const { createSession } = await import('@/lib/auth-tokens')
  const { SESSION_COOKIE } = await import('@/lib/constants')
  jar.set(SESSION_COOKIE, createSession({ id: rec.userId, username: 'a', displayName: 'A', role: 'admin' }, `s_${rec.userId}`))
  return rec.userId
}

describe("admin REST routes follow the organisation's per-operation denies", () => {
  it('a denied twin operation is a 403 on its route; other routes still work', async () => {
    await ssoAdmin(['managers', 'no-audit'])
    const audit = await import('@/app/api/admin/audit/route')
    expect((await audit.GET(new NextRequest('http://localhost/api/admin/audit'))).status).toBe(403)
    const sessions = await import('@/app/api/admin/sessions/route')
    expect((await sessions.GET(new NextRequest('http://localhost/api/admin/sessions'))).status).toBe(403)
    const credits = await import('@/app/api/admin/credits/route')
    expect((await credits.GET(new NextRequest('http://localhost/api/admin/credits'))).status).toBe(200)
  })

  it('an unrestricted SSO admin is unaffected', async () => {
    await ssoAdmin(['managers'])
    const audit = await import('@/app/api/admin/audit/route')
    expect((await audit.GET(new NextRequest('http://localhost/api/admin/audit'))).status).toBe(200)
  })

  it("an admin can't give a service an operation they are denied, and the refusal is audited", async () => {
    await ssoAdmin(['managers', 'no-payments'])
    const route = await import('@/app/api/admin/service-tokens/route')
    const mint = (operations: string[]) => route.POST(new Request('http://localhost/api/admin/service-tokens', {
      method: 'POST', body: JSON.stringify({ id: 'leaky', operations }), headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
    }) as never)
    const refused = await mint(['listPayments'])
    expect(refused.status).toBe(400)
    expect((await refused.json()).error.message).toMatch(/not permitted for you/)
    const { queryAudit } = await import('@/lib/audit')
    expect((await queryAudit({ action: 'admin.service_token_issued', outcome: 'denied' })).events.length).toBeGreaterThan(0)
  })
})

describe('a scoped token and the components on the page', () => {
  it('a token limited to finance sees no tasks table, and cannot read or drive it', async () => {
    const { putSnapshot, claimCommands } = await import('@/lib/ui-relay/store')
    await putSnapshot('u_alice', {
      tabId: 'tab_scope', visible: true, focusedAt: Date.now(), activeTab: 'tasks',
      components: [{ id: 'tasks.table', kind: 'table', title: 'Tasks', stateSchema: {}, state: { filters: {} }, version: 1, actions: [], view: { total: 7 }, operation: 'searchTasks' }],
    } as never)
    const scoped: OperationContext = { ...supportCtx, userId: 'u_alice', scope: { modules: ['finance'] } }
    const listed = await exec('ui_list', {}, scoped)
    expect(listed.data.components.map((c: { id: string }) => c.id)).not.toContain('tasks.table')
    expect((await exec('ui_get_state', { componentId: 'tasks.table' }, scoped)).error).toMatchObject({ code: 'FORBIDDEN', details: [{ path: 'scope' }] })
    expect((await exec('ui_set_state', { componentId: 'tasks.table', patch: { filters: { status: 'open' } } }, scoped)).error.code).toBe('FORBIDDEN')
    expect(await claimCommands('u_alice', 'tab_scope')).toEqual([])
    // An unscoped token behaves as before.
    const plain: OperationContext = { ...supportCtx, userId: 'u_alice' }
    expect((await exec('ui_list', {}, plain)).data.components.map((c: { id: string }) => c.id)).toContain('tasks.table')
  })
})
