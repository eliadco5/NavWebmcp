// @vitest-environment node
// Opt-in: runs the management stores against a REAL Redis.
//   REDIS_LIVE_URL=redis://localhost:6379 npx vitest run tests/integration/redis-live.test.ts
// Skipped otherwise. Uses its own namespace and deletes its keys afterwards.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import crypto from 'node:crypto'

const URL = process.env.REDIS_LIVE_URL
const NS = `livetest${Date.now()}`

describe.skipIf(!URL)('against a real Redis', () => {
  beforeAll(() => {
    process.env.REDIS_URL = URL
    process.env.VERCEL_ENV = NS // namespaces every key this run writes
  })
  afterAll(async () => {
    const { getRedis } = await import('@/lib/shared-state/redis')
    const r = await getRedis()
    if (r) {
      for await (const batch of r.scanIterator({ MATCH: `*${NS}*`, COUNT: 500 })) {
        const keys = Array.isArray(batch) ? batch : [batch]
        if (keys.length) await r.del(keys)
      }
      await r.quit()
    }
    delete process.env.REDIS_URL
    delete process.env.VERCEL_ENV
  })

  it('credits: concurrent ledger updates never lose a write (CAS)', async () => {
    const { updateLedger, getLedger, freshLedger } = await import('@/lib/credits/ledger')
    const { profile } = await import('@/lib/credits/policy')
    const p = profile('agent')
    // Fewer than the CAS retry budget would ever need to fall back in-process.
    await Promise.all(Array.from({ length: 4 }, () =>
      updateLedger('a:live', (cur) => {
        const l = cur ?? freshLedger(p, Date.now())
        return { next: { ...l, calls: l.calls + 1 }, value: null }
      })))
    const { ledger } = await getLedger('a:live')
    expect(ledger?.calls).toBe(4)
    expect(ledger?.v).toBe(4)
  })

  it('audit: concurrent appends form one verifiable chain; tampering is detected', async () => {
    const store = await import('@/lib/audit/store')
    const body = (i: number) => ({
      v: 1 as const, id: `e${i}`, ts: new Date().toISOString(), category: 'operation' as const,
      action: 'op', outcome: 'success' as const, channel: 'ui' as const,
      actor: { type: 'human' as const, userId: 'u_alice', role: 'customer' as const, assurance: 'asserted' as const },
    })
    const events = await Promise.all(Array.from({ length: 25 }, (_, i) => store.appendAuditEvent(body(i))))
    expect(events.every(Boolean)).toBe(true)
    const v = await store.verifyAuditChain()
    expect(v).toMatchObject({ ok: true, checked: 25, durable: true })
    expect((await store.queryAudit({ limit: 3 })).events.map((e) => e.seq)).toEqual([25, 24, 23])

    // Tamper with one stored entry directly in Redis.
    const { getRedis } = await import('@/lib/shared-state/redis')
    const r = (await getRedis())!
    const key = `webmcp:audit:${NS}:v1`
    const [entry] = await r.xRange(key, '10-0', '10-0')
    const forged = { ...JSON.parse(entry.message.e), outcome: 'failure' }
    await r.xDel(key, '10-0')
    await r.xAdd(key, '10-0', { e: JSON.stringify(forged) }).catch(() => undefined) // ids must increase: may be refused
    const after = await store.verifyAuditChain()
    expect(after.ok).toBe(false)
  })

  it('metrics: counters, latency buckets and active-user HLLs round-trip', async () => {
    const { recordCallMetrics } = await import('@/lib/telemetry/metrics')
    const { getUsageSummary } = await import('@/lib/telemetry/summary')
    const now = Date.now()
    const base = {
      operation: 'createReservation', permission: 'write' as const, success: true, durationMs: 40, startedAt: now,
      meta: { requestId: 'r', callId: 'c', channel: 'mcp' as const },
    }
    await recordCallMetrics({ ...base, actor: { type: 'agent', userId: 'u_alice', role: 'customer', assurance: 'verified', agent: { clientId: 'c_live' } } })
    await recordCallMetrics({ ...base, meta: { ...base.meta, channel: 'ui' }, actor: { type: 'human', userId: 'u_bob', role: 'admin', assurance: 'asserted' } })
    const s = await getUsageSummary({ from: now - 60_000, to: now + 60_000 })
    expect(s.totals).toMatchObject({ calls: 2, writes: 2 })
    expect(s.adoption).toMatchObject({ activeUsers: 2, activeAgentClients: 1, agentShareOfWrites: 0.5 })
    expect(s.latency.p50Ms).toBe(50)
  })

  it('sessions/clients: revocation is visible to a fresh read', async () => {
    const { recordClient, listClients, getEnd } = await import('@/lib/management/sessions')
    const { revokeClient } = await import('@/lib/management/auth')
    await recordClient({ clientId: 'c_livex', userId: 'u_alice', role: 'customer', kind: 'connected', createdAt: new Date().toISOString() })
    await revokeClient('c_livex', 'u_bob')
    globalThis.__mgmtRecords = undefined // drop the in-process copy: read from Redis only
    expect(await getEnd('c_livex')).toMatchObject({ reason: 'revoked', by: 'u_bob' })
    expect((await listClients({ userId: 'u_alice' })).find((c) => c.clientId === 'c_livex')?.endReason).toBe('revoked')
  })

  it('idempotency: concurrent claims on one key admit exactly one; done records replay; release frees', async () => {
    const { serverIdempotencyStore: store } = await import('@/lib/idempotency')
    const claims = await Promise.all(Array.from({ length: 20 }, () => store.claim('live-k', 'h1', 60_000)))
    const won = claims.filter((c) => c.claimed)
    expect(won).toHaveLength(1)
    const token = (won[0] as { token: string }).token
    expect(token.startsWith('r:')).toBe(true) // claimed in Redis, not the in-process fallback
    for (const c of claims) if (!c.claimed) expect(c.record).toMatchObject({ state: 'pending', argsHash: 'h1' })

    await store.release('live-k', 'r:someone-else') // not ours: ignored
    await store.complete('live-k', token, { success: true, data: { n: 1 } }, 60_000)
    const again = await store.claim('live-k', 'h1', 60_000)
    expect(again).toMatchObject({ claimed: false, record: { state: 'done', result: { success: true, data: { n: 1 } } } })

    const p = await store.claim('live-free', 'h2', 60_000)
    expect(p.claimed).toBe(true)
    await store.release('live-free', (p as { token: string }).token)
    expect((await store.claim('live-free', 'h2', 60_000)).claimed).toBe(true)
  })

  it('idempotency: a keyed write through execute() replays from Redis after the in-process copy is gone', async () => {
    await import('@/lib/operations/index')
    await import('@/lib/idempotency')
    const { execute } = await import('@/lib/operations/execute')
    const ctx = { userId: 'u_carol', role: 'support' as const, token: '' }
    const args = { title: 'Live idem', department: 'Housekeeping', priority: 'low', idempotencyKey: `live-${NS}` }
    const first = await execute('createTask', args, ctx) as any
    globalThis.__idempotencyMem = undefined // a second instance has no in-process record
    const second = await execute('createTask', args, ctx) as any
    expect(first.success).toBe(true)
    expect(second).toMatchObject({ success: true, idempotency: { replayed: true } })
    expect(second.data.task.taskId).toBe(first.data.task.taskId)
  })

  it('confirmation: a token is accepted once across instances, even when two race', async () => {
    await import('@/lib/operations/index')
    await import('@/lib/confirmation')
    const { execute } = await import('@/lib/operations/execute')
    const { tasksStore } = await import('@/lib/seed/tasks')
    const ctx = { userId: 'u_bob', role: 'admin' as const, token: '' }
    const created = await execute('createTask', { title: `Live conf ${NS}`, department: 'Housekeeping', priority: 'low' }, ctx) as any
    const taskId = created.data.task.taskId
    const ask = await execute('deleteTask', { taskId }, ctx) as any
    expect(ask.error.code).toBe('CONFIRMATION_REQUIRED')
    const token = ask.error.confirmation.token
    // Twenty "instances" with no in-process record of used tokens.
    const { serverConfirmationPort: port } = await import('@/lib/confirmation')
    const nonce = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).n
    const results = await Promise.all(Array.from({ length: 20 }, async () => {
      globalThis.__confirmationUsed = undefined
      return port.consumeOnce(nonce, 60_000)
    }))
    expect(results.filter(Boolean)).toHaveLength(1)
    // ...so the real call now finds it used.
    const run = await execute('deleteTask', { taskId, confirmationToken: token }, ctx) as any
    expect(run.error.code).toBe('CONFIRMATION_STALE')
    expect(tasksStore().has(taskId)).toBe(true)
  })

  it('events: writes land in a Redis stream that a poll on another "instance" reads, in order', async () => {
    await import('@/lib/operations/index')
    const { serverEventLog } = await import('@/lib/events')
    const { pollEvents } = await import('@/lib/events/poll')
    const { execute } = await import('@/lib/operations/execute')
    const viewer = { userId: 'u_bob', role: 'admin' as const, clientId: 'c_live' }
    const start = await pollEvents({ name: 'task.assigned' }, viewer)
    const ctx = { userId: 'u_bob', role: 'admin' as const, token: '' }
    for (const n of [1, 2, 3]) {
      await execute('createTask', { title: `Live event ${n}`, department: 'Ops', priority: 'low', assigneeId: 'u_carol' }, ctx)
    }
    // Another instance: nothing in this process's memory.
    globalThis.__eventsMem = undefined
    const next = await pollEvents({ name: 'task.assigned', cursor: start.cursor }, viewer)
    expect(next.events.map((e) => (e.data.title as { untrusted: string }).untrusted)).toEqual(['Live event 1', 'Live event 2', 'Live event 3'])
    expect(await serverEventLog.head('task.assigned')).toMatch(/^\d+-\d+$/)
    const { getRedis } = await import('@/lib/shared-state/redis')
    const r = (await getRedis())!
    const key = `webmcp:events:${NS}:task.assigned`
    expect(await r.xLen(key)).toBe(3)
    expect(await r.pTTL(key)).toBeGreaterThan(0)
  })

  it('maxCallsPerHour: one count shared by every "instance", on a key that expires with its window', async () => {
    const { serverCallCounter } = await import('@/lib/call-limit')
    const { callWindow, CALL_WINDOW_MS } = await import('@/lib/call-limit/port')
    const w = callWindow(Date.now())
    expect(await serverCallCounter.hit('c:live', w.start, CALL_WINDOW_MS)).toBe(1)
    expect(await serverCallCounter.hit('c:live', w.start, CALL_WINDOW_MS)).toBe(2)
    // Another instance: nothing in this process's memory.
    globalThis.__callLimitMem = undefined
    expect(await serverCallCounter.hit('c:live', w.start, CALL_WINDOW_MS)).toBe(3)
    const { getRedis } = await import('@/lib/shared-state/redis')
    const r = (await getRedis())!
    const ttl = await r.pTTL(`webmcp:calls:${NS}:c:live:${w.start}`)
    expect(ttl).toBeGreaterThan(0)
    expect(ttl).toBeLessThanOrEqual(CALL_WINDOW_MS + 60_000)
  })

  it('SAML: an assertion is accepted once across "instances"; an IdP user record reads back', async () => {
    const { firstUse } = await import('@/lib/access/saml')
    expect(await firstUse('_assertion-live-1')).toBe(true)
    globalThis.__oneUse = undefined // another instance
    expect(await firstUse('_assertion-live-1')).toBe(false)
    const { upsertIdpUser, getIdpUser } = await import('@/lib/access/idp-users')
    const u = await upsertIdpUser({ protocol: 'oidc', issuer: 'https://idp.live', subject: 'live-1', displayName: 'Live', groups: ['g1'] })
    globalThis.__mgmtRecords = undefined
    expect((await getIdpUser(u.userId))?.groups).toEqual(['g1'])
  })

  it('OAuth: a code and a refresh token are each accepted once across "instances"', async () => {
    const { markOnce } = await import('@/lib/one-use')
    expect(await markOnce('oauth-code', 'live-code-1', 60_000)).toBe(true)
    globalThis.__oneUse = undefined // another instance
    expect(await markOnce('oauth-code', 'live-code-1', 60_000)).toBe(false)
    const { putRecordIfAbsent } = await import('@/lib/management/records')
    expect(await putRecordIfAbsent('refreshUsed', 'live-rt-1', { at: 'now' })).toBe(true)
    globalThis.__mgmtRecords = undefined
    expect(await putRecordIfAbsent('refreshUsed', 'live-rt-1', { at: 'now' })).toBe(false)
  })

  it('EMA: an ID-JAG is accepted once across "instances"; an email link reads back', async () => {
    const { markOnce } = await import('@/lib/one-use')
    const jti = `https://idp.live|${crypto.randomUUID()}`
    expect(await markOnce('id-jag', jti, 60_000)).toBe(true)
    globalThis.__oneUse = undefined // another instance
    expect(await markOnce('id-jag', jti, 60_000)).toBe(false)
    const { getRecord, putRecord } = await import('@/lib/management/records')
    const id = `idp_live${crypto.randomUUID().slice(0, 8)}`
    await putRecord('idpLinks', id, { userId: 'idp_target' })
    globalThis.__mgmtRecords = undefined
    expect(await getRecord('idpLinks', id)).toEqual({ userId: 'idp_target' })
  })

  it('shared state: another instance saving the same section mid-request loses neither booking', async () => {
    await import('@/lib/operations/index')
    const { execute } = await import('@/lib/operations/execute')
    const { withSharedState, keyFor } = await import('@/lib/shared-state')
    const { getRedis } = await import('@/lib/shared-state/redis')
    const r = (await getRedis())!
    const ctx = (userId: string) => ({ userId, role: 'customer' as const, token: '', actor: { type: 'human' as const, userId, role: 'customer' as const, assurance: 'asserted' as const }, meta: { channel: 'ui' as const } })
    // Seed the section, so both "instances" start from the same version.
    await withSharedState(async () => { await execute('book', { date: '2027-02-01', time: '10:00', partySize: 2, name: 'Seed' }, ctx('u_alice') as never) })()
    const v0 = Number(await r.get(keyFor('booking:v')))
    let otherId = ''
    const mine = await withSharedState(async () => {
      // Instance B saves first: it read v0 too, added its booking and wrote v0+1.
      const theirs = JSON.parse((await r.get(keyFor('booking')))!)
      otherId = 'other_' + crypto.randomUUID().slice(0, 6)
      theirs.reservations.push({ id: otherId, slotId: 'slot_2027-02-01_2000', name: 'B', partySize: 2, date: '2027-02-01', time: '20:00', createdAt: new Date().toISOString(), userId: 'u_bob', status: 'pending' })
      await r.multi().set(keyFor('booking'), JSON.stringify(theirs)).set(keyFor('booking:v'), String(v0 + 1)).exec()
      // This instance's own booking, from the state it hydrated at v0.
      return execute('book', { date: '2027-02-01', time: '12:00', partySize: 2, name: 'A' }, ctx('u_alice') as never)
    })()
    expect(mine.success).toBe(true)
    const saved = JSON.parse((await r.get(keyFor('booking')))!) as { reservations: { id: string; name: string }[] }
    const ids = saved.reservations.map((x) => x.id)
    expect(ids).toContain(otherId)
    expect(ids).toContain((mine as { data: { reservation: { id: string } } }).data.reservation.id)
    expect(saved.reservations.some((x) => x.name === 'Seed')).toBe(true)
    expect(Number(await r.get(keyFor('booking:v')))).toBe(v0 + 2)
  })

  it('activity feed: its own list, newest first, trimmed at 100, read by readAuditEntries', async () => {
    const { auditLog } = await import('@/lib/auditlog')
    const { flushFeedNow, readAuditEntries, keyFor } = await import('@/lib/shared-state')
    const { getRedis } = await import('@/lib/shared-state/redis')
    const r = (await getRedis())!
    for (let i = 0; i < 120; i++) auditLog.record(`op${i}`, {}, true, 'agent')
    await flushFeedNow()
    expect(await r.lLen(keyFor('feed'))).toBe(100)
    const feed = await readAuditEntries()
    expect(feed[0].operation).toBe('op119')
    expect(feed.at(-1)!.operation).toBe('op20')
    // Not part of the sections every request reads.
    expect(await r.exists(keyFor('audit'))).toBe(0)
  })
})
