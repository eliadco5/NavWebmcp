// @vitest-environment node
// Security remediation P7 (NavWebMcp 3.12.2): with REDIS_URL configured, a
// decision every instance must see (a revocation, a freeze, a used token) fails
// closed when Redis can't be read or written, instead of quietly using this
// instance's copy. Without REDIS_URL nothing changes. Each block is one finding
// of the 2026-12-24 scan (docs/plans/security-remediation.md).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

/** A tiny Redis: hashes and strings, up, down (no client) or failing (every command rejects). */
const state = vi.hoisted(() => ({
  mode: 'up' as 'up' | 'down' | 'failing',
  hashes: new Map<string, Map<string, string>>(),
  strings: new Map<string, string>(),
}))
vi.mock('@/lib/shared-state/redis', () => {
  const gate = async <T>(f: () => T): Promise<T> => {
    if (state.mode === 'failing') throw new Error('redis failing (test)')
    return f()
  }
  const h = (k: string) => {
    if (!state.hashes.has(k)) state.hashes.set(k, new Map())
    return state.hashes.get(k)!
  }
  const client: Any = {
    hGet: (k: string, f: string) => gate(() => h(k).get(f) ?? null),
    hSetNX: (k: string, f: string, v: string) => gate(() => (h(k).has(f) ? 0 : (h(k).set(f, v), 1))),
    hGetAll: (k: string) => gate(() => Object.fromEntries(h(k))),
    expire: () => gate(() => 1),
    get: (k: string) => gate(() => state.strings.get(k) ?? null),
    mGet: (ks: string[]) => gate(() => ks.map((k) => state.strings.get(k) ?? null)),
    set: (k: string, v: string, o?: { NX?: boolean }) => gate(() => {
      if (o?.NX && state.strings.has(k)) return null
      state.strings.set(k, v)
      return 'OK'
    }),
    del: (k: string) => gate(() => (state.strings.delete(k) ? 1 : 0)),
    sAdd: () => gate(() => 1),
    sMembers: () => gate(() => []),
    sRem: () => gate(() => 0),
    eval: () => gate(() => 1),
    multi() {
      const ops: (() => void)[] = []
      const m: Any = {
        hSet: (k: string, f: string, v: string) => (ops.push(() => h(k).set(f, v)), m),
        expire: () => m,
        set: (k: string, v: string) => (ops.push(() => state.strings.set(k, v)), m),
        sAdd: () => m,
        pExpire: () => m,
        exec: () => gate(() => ops.map((o) => o())),
      }
      return m
    },
  }
  return {
    getRedis: async () => (state.mode === 'down' ? null : client),
    isRedisDown: () => state.mode === 'down',
    resetRedisClientForTests: () => undefined,
  }
})

beforeEach(() => {
  state.mode = 'up'
  state.hashes.clear()
  state.strings.clear()
  process.env.REDIS_URL = 'redis://fake:6379'
  process.env.CREDITS_REDIS_TIMEOUT_MS = '100'
  globalThis.__mgmtRecords = undefined
  globalThis.__mgmtStrictOk = undefined
  globalThis.__creditLedgers = undefined
  ;(globalThis as Any).__confirmationUsed = undefined
})
afterEach(() => {
  delete process.env.REDIS_URL
  delete process.env.REVOCATION_GRACE_SECONDS
  delete process.env.CREDITS_REDIS_TIMEOUT_MS
})

const endedKey = 'webmcp:mgmt:test:ended'
/** Another instance revoked `id`: it is in Redis only. */
function revokedElsewhere(id: string) {
  const env = process.env.VERCEL_ENV ?? 'dev'
  const key = endedKey.replace(':test:', `:${env}:`)
  if (!state.hashes.has(key)) state.hashes.set(key, new Map())
  state.hashes.get(key)!.set(id, JSON.stringify({ at: new Date().toISOString(), reason: 'revoked', by: 'u_bob' }))
}

async function tokenFor(clientId: string) {
  const { issueToken } = await import('@/lib/auth-tokens')
  const { getUserById } = await import('@/lib/auth')
  return issueToken(getUserById('u_alice')!, { clientId })
}

describe('#91 a revoked credential is never accepted because Redis can\'t be read', () => {
  it('an agent token revoked on another instance: refused (retryable) while Redis fails', async () => {
    revokedElsewhere('c_p7a')
    state.mode = 'failing'
    const { authenticateAgentToken } = await import('@/lib/management/auth')
    const claims = await authenticateAgentToken(await tokenFor('c_p7a'))
    expect(claims?.unavailable).toMatch(/shared store/)
  })

  it('a session cookie: refused as UNAVAILABLE, never signed in unchecked', async () => {
    const { createSession, newSessionId } = await import('@/lib/auth-tokens')
    const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
    const sid = newSessionId()
    const cookie = createSession(getUserById('u_alice')!, sid)
    revokedElsewhere(sid)
    state.mode = 'down'
    const { authenticateSession } = await import('@/lib/management/auth')
    const jar = new Map([[SESSION_COOKIE, cookie]])
    const auth = await authenticateSession({ get: (n: string) => (jar.has(n) ? { value: jar.get(n)! } : undefined), delete: (n: string) => jar.delete(n) } as Any)
    expect(auth.user).toBeNull()
    expect((auth as Any).reason).toBe('UNAVAILABLE')
    expect(jar.has(SESSION_COOKIE)).toBe(true)
  })

  it('a refresh or code grant: temporarily_unavailable (503), no token issued', async () => {
    state.mode = 'failing'
    const { getEnd } = await import('@/lib/management/sessions')
    const { StoreUnavailable } = await import('@/lib/management/records')
    await expect(getEnd('c_p7b')).rejects.toBeInstanceOf(StoreUnavailable)
  })

  it('a grace period rests only on a recent good check of that same credential', async () => {
    const { getEnd } = await import('@/lib/management/sessions')
    expect(await getEnd('c_p7c')).toBeNull()
    state.mode = 'failing'
    expect(await getEnd('c_p7c')).toBeNull()
    await expect(getEnd('c_other')).rejects.toThrow(/shared store/)
    process.env.REVOCATION_GRACE_SECONDS = '0'
    await expect(getEnd('c_p7c')).rejects.toThrow(/shared store/)
  })

  it('without REDIS_URL: this instance\'s records, as before', async () => {
    delete process.env.REDIS_URL
    state.mode = 'failing'
    const { getEnd } = await import('@/lib/management/sessions')
    expect(await getEnd('c_p7d')).toBeNull()
  })
})

describe('#76 a revocation the shared store didn\'t take is never reported as done', () => {
  it('revoking while Redis fails: the admin is told and the audit says failure; this instance refuses it', async () => {
    const { recordClient } = await import('@/lib/management/sessions')
    await recordClient({ clientId: 'c_p7e', userId: 'u_alice', role: 'customer', createdAt: new Date().toISOString() } as Any)
    const audit = await import('@/lib/audit')
    const seen: Any[] = []
    vi.spyOn(audit, 'auditAdmin').mockImplementation((async (e: Any) => { seen.push(e); return null }) as Any)
    state.mode = 'failing'
    const { managementService } = await import('@/lib/management/service')
    const r = await managementService.revokeClient('c_p7e', { type: 'human', userId: 'u_bob', role: 'admin', assurance: 'verified' } as Any)
    expect(r.unavailable).toMatch(/shared store/)
    expect(seen.at(-1)).toMatchObject({ action: 'admin.agent_client_revoked', outcome: 'failure', errorCode: 'UNAVAILABLE' })
    const { getEnd } = await import('@/lib/management/sessions')
    expect((await getEnd('c_p7e'))?.reason).toBe('revoked')
  })

  it('a service revocation the store didn\'t take throws, so the route answers 503', async () => {
    state.mode = 'down'
    const { revokeService } = await import('@/lib/management/service-tokens')
    await expect(revokeService('svc_p7', 'u_bob')).rejects.toThrow(/shared store/)
  })
})

describe('#75 a freeze an instance has seen stays in force while Redis is slow', () => {
  it('read once, then Redis fails: the fallback ledger still sees frozen', async () => {
    const { getOverride, updateLedger, freshLedger } = await import('@/lib/credits/ledger')
    const { profile } = await import('@/lib/credits/policy')
    // Another instance froze it: in Redis only.
    const { setOverride } = await import('@/lib/credits/ledger')
    await setOverride('a:c_p7f', { frozen: true, by: 'u_bob', at: new Date().toISOString() } as Any)
    globalThis.__creditLedgers = undefined
    expect((await getOverride('a:c_p7f'))?.frozen).toBe(true)
    state.mode = 'failing'
    let seenFrozen: boolean | undefined
    await updateLedger('a:c_p7f', (cur, o) => { seenFrozen = o?.frozen; return { next: cur ?? freshLedger(profile('agent'), Date.now()), value: null } })
    expect(seenFrozen).toBe(true)
  })

  it('a policy change Redis didn\'t take is reported as failed', async () => {
    state.mode = 'failing'
    const { setOverride, OverrideNotStored } = await import('@/lib/credits/ledger')
    await expect(setOverride('a:c_p7g', { frozen: true, by: 'u_bob', at: '' } as Any)).rejects.toBeInstanceOf(OverrideNotStored)
    // The freeze is kept here even so; lifting it isn't, until Redis has it.
    await expect(setOverride('a:c_p7g', null)).rejects.toBeInstanceOf(OverrideNotStored)
    expect(globalThis.__creditLedgers!.overrides.get('a:c_p7g')?.frozen).toBe(true)
  })
})

describe('#80 a used confirmation token is never accepted because Redis timed out', () => {
  it('first use needs Redis to confirm it; a used nonce stays refused here; a failed check is retryable', async () => {
    const { serverConfirmationPort } = await import('@/lib/confirmation')
    expect(await serverConfirmationPort.consumeOnce('n1', 60_000)).toBe(true)
    state.mode = 'failing'
    expect(await serverConfirmationPort.consumeOnce('n1', 60_000)).toBe(false)
    expect(await serverConfirmationPort.consumeOnce('n2', 60_000)).toBe('unavailable')
    state.mode = 'up'
    expect(await serverConfirmationPort.consumeOnce('n2', 60_000)).toBe(true)
    // Another instance (no local mark): Redis says used.
    ;(globalThis as Any).__confirmationUsed = undefined
    expect(await serverConfirmationPort.consumeOnce('n1', 60_000)).toBe(false)
  })

  it('without REDIS_URL: the in-process store, as before', async () => {
    delete process.env.REDIS_URL
    state.mode = 'failing'
    const { serverConfirmationPort } = await import('@/lib/confirmation')
    expect(await serverConfirmationPort.consumeOnce('n3', 60_000)).toBe(true)
    expect(await serverConfirmationPort.consumeOnce('n3', 60_000)).toBe(false)
  })

  it('execute: an unconfirmed first use runs nothing and is retryable', async () => {
    await import('@/lib/operations/index')
    await import('@/lib/confirmation')
    const { execute } = await import('@navwebmcp/server')
    const ctx: Any = { userId: 'u_bob', role: 'admin', token: 't', actor: { type: 'agent', userId: 'u_bob', role: 'admin', assurance: 'verified', agent: { clientId: 'c_p7h' } }, meta: { requestId: 'r', channel: 'mcp' } }
    const asked: Any = await execute('cancelAnyReservation', { reservationId: 'res_002' }, ctx)
    expect(asked.error.code).toBe('CONFIRMATION_REQUIRED')
    state.mode = 'failing'
    const r: Any = await execute('cancelAnyReservation', { reservationId: 'res_002', confirmationToken: asked.error.confirmation.token }, ctx)
    expect(r.success).toBe(false)
    expect(r.error.code).toBe('HANDLER_ERROR')
    expect(r.error.retryable).toBe(true)
    const { store } = await import('@/lib/store')
    expect(store.snapshot().reservations.find((x) => x.id === 'res_002')?.status).not.toBe('cancelled')
  })

  it('an approval without a recorded call (a dry run\'s) runs once, through its own claim', async () => {
    delete process.env.REDIS_URL
    const { memoryApprovalsPort } = await import('@navwebmcp/server')
    const rec = await memoryApprovalsPort.create({ token: 'tok_x', expiresAt: new Date(Date.now() + 60_000).toISOString(), userId: 'u', clientId: 'c', operation: 'issueRefund', summary: 's' })
    expect(await memoryApprovalsPort.claimRun(rec.id)).toBe(true)
    expect(await memoryApprovalsPort.claimRun(rec.id)).toBe(false)
  })

  it('a claim the store can\'t confirm runs nothing', async () => {
    const { serverApprovalsPort } = await import('@/lib/approvals/store')
    state.mode = 'failing'
    expect(await serverApprovalsPort.claimRun('0'.repeat(32))).toBe(false)
    state.mode = 'down'
    expect(await serverApprovalsPort.claimRun('0'.repeat(32))).toBe(false)
  })
})

describe('#88 service webhook secrets are sealed at rest', () => {
  it('the stored record holds no usable secret; delivery gets the one the admin was given', async () => {
    delete process.env.REDIS_URL
    const { setServiceWebhook, serviceWebhook } = await import('@/lib/services/webhooks')
    const secret = await setServiceWebhook('svc_p7', 'https://hooks.example.test/x', 'u_bob')
    const raw = globalThis.__mgmtRecords!.get('serviceWebhooks')!.get('svc_p7')!
    expect(raw).not.toContain(secret)
    expect(raw).not.toContain(secret.slice(6))
    expect(JSON.parse(raw).sealed).toMatch(/^s1\./)
    expect((await serviceWebhook('svc_p7'))?.secret).toBe(secret)
  })

  it('a record stored in clear before is sealed on first use, with the same secret', async () => {
    delete process.env.REDIS_URL
    const { putRecord } = await import('@/lib/management/records')
    await putRecord('serviceWebhooks', 'svc_old', { url: 'https://hooks.example.test/y', secret: 'whsec_OLD', createdAt: '', by: 'u_bob' })
    const { serviceWebhook } = await import('@/lib/services/webhooks')
    expect((await serviceWebhook('svc_old'))?.secret).toBe('whsec_OLD')
    const raw = globalThis.__mgmtRecords!.get('serviceWebhooks')!.get('svc_old')!
    expect(raw).not.toContain('whsec_OLD')
    expect((await serviceWebhook('svc_old'))?.secret).toBe('whsec_OLD')
  })
})
