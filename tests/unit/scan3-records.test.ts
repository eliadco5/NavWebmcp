// @vitest-environment node
// Scan 2026-12-27, group S3 (docs/plans/security-remediation-3.md): records
// that decide access, read while Redis is unreadable. R1 is the Low finding
// (an old remembered revocation let a newer revoked token through), R2 PR 9
// comment #2 (an access cap remembered without a limit).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fakeRedisModule } from '@/tests/helpers/fake-redis'

const fake = await vi.hoisted(async () => {
  const { newFakeRedis: make } = await import('@/tests/helpers/fake-redis')
  return { r: make() }
})
vi.mock('@/lib/shared-state/redis', () => fakeRedisModule(fake.r))

const ENV = ['REDIS_URL', 'IDP_ROLE_MAP']
const saved: Record<string, string | undefined> = {}
let clock = Date.now()

beforeEach(() => {
  for (const k of ENV) saved[k] = process.env[k]
  process.env.REDIS_URL = 'redis://fake:6379'
  fake.r.reset()
  fake.r.mode = 'up'
  globalThis.__mgmtRecords = undefined
  globalThis.__mgmtStrictOk = undefined
  globalThis.__mgmtStrictSeen = undefined
  clock = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => clock)
})
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  vi.restoreAllMocks()
})

/** A record in the shared store only (another instance wrote it). */
async function sharedOnly(kind: string, id: string, value: object) {
  const { putRecord } = await import('@/lib/management/records')
  await putRecord(kind as Parameters<typeof putRecord>[0], id, value)
  globalThis.__mgmtRecords?.get(kind as Parameters<typeof putRecord>[0])?.delete(id)
}

describe('R1 an old remembered revocation never lets a newer token through an outage', () => {
  it('past 30 s without a read, a token the old record would accept is refused as unavailable', async () => {
    const { serviceTokenRevoked } = await import('@/lib/management/service-tokens')
    const { StoreUnavailable } = await import('@/lib/management/records')
    const t0 = clock - 60_000
    await sharedOnly('serviceRevocations', 'svc_r1', { notBefore: t0, by: 'u_bob', at: new Date(t0).toISOString() })
    expect(await serviceTokenRevoked({ id: 'svc_r1', iat: clock })).toBe(false) // read once, remembered
    fake.r.mode = 'failing'
    // Within the grace window, as before.
    clock += 10_000
    expect(await serviceTokenRevoked({ id: 'svc_r1', iat: clock - 5_000 })).toBe(false)
    clock += 25_000
    await expect(serviceTokenRevoked({ id: 'svc_r1', iat: clock - 5_000 })).rejects.toBeInstanceOf(StoreUnavailable)
    // A token the remembered record already refuses stays refused.
    expect(await serviceTokenRevoked({ id: 'svc_r1', iat: t0 - 1 })).toBe(true)
  })

  it('when it was revoked (service webhooks, deferred runs): unavailable past the grace window', async () => {
    const { serviceRevokedAt } = await import('@/lib/management/service-tokens')
    const { StoreUnavailable } = await import('@/lib/management/records')
    await sharedOnly('serviceRevocations', 'svc_r1b', { notBefore: clock - 60_000, by: 'u_bob', at: '' })
    expect(await serviceRevokedAt('svc_r1b')).toBe(clock - 60_000)
    fake.r.mode = 'failing'
    clock += 31_000
    await expect(serviceRevokedAt('svc_r1b')).rejects.toBeInstanceOf(StoreUnavailable)
  })

  it('a newer remembered revocation wins over this instance\'s older written one', async () => {
    const { serviceTokenRevoked, revokeService } = await import('@/lib/management/service-tokens')
    const t0 = clock - 120_000
    await revokeService('svc_r1c', 'u_bob', t0) // this instance's own copy
    const t1 = clock - 10_000
    fake.r.hashes.forEach((h, k) => { if (k.endsWith(':serviceRevocations')) h.set('svc_r1c', JSON.stringify({ notBefore: t1, by: 'u_dan', at: '' })) })
    expect(await serviceTokenRevoked({ id: 'svc_r1c', iat: t1 - 1 })).toBe(true) // read: remembered
    fake.r.mode = 'failing'
    expect(await serviceTokenRevoked({ id: 'svc_r1c', iat: t1 - 1 })).toBe(true)
  })

  it('a client revocation read once is honoured throughout the outage', async () => {
    const { getEnd } = await import('@/lib/management/sessions') as never as { getEnd: (id: string) => Promise<unknown> }
    await sharedOnly('ended', 'c_r1d', { at: new Date(clock).toISOString(), reason: 'revoked', by: 'u_bob' })
    expect(await getEnd('c_r1d')).not.toBeNull()
    fake.r.mode = 'failing'
    clock += 10 * 60_000
    expect(await getEnd('c_r1d')).not.toBeNull()
  })
})

describe('R2 (PR 9 #2) a remembered access cap grants nothing past the grace window', () => {
  it('cap read once, Redis unreadable for over 30 s: the client is refused as unavailable', async () => {
    const { capForClient } = await import('@/lib/oauth/access-cap')
    const { StoreUnavailable } = await import('@/lib/management/records')
    process.env.IDP_ROLE_MAP = JSON.stringify({ desk: 'support' })
    await sharedOnly('accessCaps', 'c_cap_r2', { groups: ['desk'], at: '' })
    const user = { id: 'u_carol', role: 'support' } as never
    expect(await capForClient('c_cap_r2', user)).not.toBeNull()
    fake.r.mode = 'failing'
    clock += 10_000
    expect(await capForClient('c_cap_r2', user)).not.toBeNull()
    clock += 25_000
    await expect(capForClient('c_cap_r2', user)).rejects.toBeInstanceOf(StoreUnavailable)
  })
})
