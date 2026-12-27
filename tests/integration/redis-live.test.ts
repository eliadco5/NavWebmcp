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
    const { execute } = await import('@navwebmcp/server')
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
    const { execute } = await import('@navwebmcp/server')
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
    const { execute } = await import('@navwebmcp/server')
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
    const { callWindow, CALL_WINDOW_MS } = await import('@navwebmcp/server')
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
    const { execute } = await import('@navwebmcp/server')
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

  // ── 3.4.0: webhook subscriptions on Redis ─────────────────────────────────
  it('webhooks: prepare/upsert/remove are fenced; a removed key cannot be revived by a late upsert', async () => {
    const store = await import('@/lib/events/webhooks/store')
    const key = { id: 'sub_live_fence', principal: 'user:u_alice', name: 'reservation.created', arguments: {}, url: 'https://hooks.example.com/live' }
    const base = { ...key, subscriber: { userId: 'u_alice', role: 'customer' as const, clientId: 'c_live' }, secret: 'whsec_' + crypto.randomBytes(32).toString('base64'), refreshBefore: Date.now() + 3_600_000, start: { pos: '0-0', t: Date.now() } }
    const op1 = await store.prepare(key)
    const op2 = await store.prepare(key)
    await expect(store.upsert(base, op1)).rejects.toThrow(/superseded/)
    const { created } = await store.upsert(base, op2)
    expect(created).toBe(true)
    expect((await store.getSubscription(key.id))?.url).toBe(key.url)
    const op3 = await store.prepare(key)
    expect(await store.remove(key.id)).toBe(true)
    await expect(store.upsert(base, op3)).rejects.toThrow(/superseded/)
    expect(await store.getSubscription(key.id)).toBeNull()
    expect(await store.remove(key.id)).toBe(false)
  })

  it('webhooks: the secret is sealed at rest, and the indexes, due set and lease work', async () => {
    const store = await import('@/lib/events/webhooks/store')
    const { getRedis } = await import('@/lib/shared-state/redis')
    const secret = 'whsec_' + crypto.randomBytes(32).toString('base64')
    const key = { id: 'sub_live_idx', principal: 'user:u_alice', name: 'reservation.cancelled', arguments: {}, url: 'https://hooks.example.com/idx' }
    const op = await store.prepare(key)
    await store.upsert({ ...key, subscriber: { userId: 'u_alice', role: 'customer', clientId: 'c_live' }, secret, refreshBefore: Date.now() + 3_600_000, start: { pos: '0-0', t: Date.now() } }, op)
    const raw = await (await getRedis())!.get(`webmcp:wh:${process.env.VERCEL_ENV}:sub:${key.id}`)
    expect(raw).not.toContain(secret.slice(6))
    const b = await store.backend()
    expect(await b.byType('reservation.cancelled')).toContain(key.id)
    expect(await b.due(Date.now() + 1, 10)).toContain(key.id)
    const l1 = await b.lease('live-lease', 5000)
    expect(l1).toBeTruthy()
    expect(await b.lease('live-lease', 5000)).toBeNull()
    await b.release('live-lease', l1!)
    expect(await b.lease('live-lease', 5000)).toBeTruthy()
  })

  it('webhooks: an event in the Redis log is delivered once, signed, even with drains racing', async () => {
    globalThis.__webhookBackground = 'off'
    const seen: { headers: Record<string, string>; body: Record<string, unknown> }[] = []
    globalThis.__guardedFetch = async (_url, req) => {
      const body = JSON.parse(req.body ?? '{}')
      seen.push({ headers: req.headers ?? {}, body })
      return { status: 200, headers: {}, body: body.type === 'verification' ? JSON.stringify({ challenge: body.challenge }) : '' }
    }
    try {
      await import('@/lib/operations/index')
      // Installs the event log (the Redis stream) and the sources that emit into it.
      await import('@/lib/events')
      const { subscribe } = await import('@/lib/events/webhooks/handlers')
      const { drainForTypes } = await import('@/lib/events/webhooks/deliver')
      const { execute } = await import('@navwebmcp/server')
      const viewer = { userId: 'u_alice', role: 'customer' as const, clientId: 'c_live' }
      const s = await subscribe({ name: 'reservation.created', arguments: {}, delivery: { mode: 'webhook', url: 'https://hooks.example.com/race', secret: 'whsec_' + crypto.randomBytes(32).toString('base64') }, cursor: null }, viewer, {})
      let booked = false
      for (let i = 1; i < 14 && !booked; i++) {
        const d = new Date(); d.setDate(d.getDate() + i)
        const date = d.toISOString().slice(0, 10)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const a = (await execute('searchAvailability', { date, partySize: 2 }, { userId: 'u_alice', role: 'customer', token: '' })) as any
        const slot = a.data?.slots?.[0]
        if (!slot) continue
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        booked = ((await execute('book', { date, time: slot.time, partySize: 2, name: 'Live hook' }, { userId: 'u_alice', role: 'customer', token: '' })) as any).success
      }
      expect(booked).toBe(true)
      await Promise.all([drainForTypes(['reservation.created']), drainForTypes(['reservation.created']), drainForTypes(['reservation.created'])])
      const events = seen.filter((x) => !x.body.type)
      expect(events).toHaveLength(1)
      expect(events[0].headers['x-mcp-subscription-id']).toBe(s.id)
    } finally {
      globalThis.__guardedFetch = undefined
      globalThis.__webhookBackground = undefined
    }
  })
  // 3.12.1 (security P6, finding #36): one pending request per (service, op,
  // arguments), a per-service cap, decided requests leave the lists.
  it('the approvals store dedupes and caps a service\'s requests, and prunes decided ones', async () => {
    const { serverApprovalsPort } = await import('@/lib/approvals/store')
    const { ApprovalQueueFull } = await import('@navwebmcp/server')
    process.env.SERVICE_MAX_PENDING_APPROVALS = '2'
    try {
      const svc = `live_${crypto.randomUUID().slice(0, 8)}`
      const owner = `u_owner_${svc}`
      const base = { userId: `service:${svc}`, clientId: '', operation: 'cancelAnyReservation', summary: 's',
        expiresAt: new Date(Date.now() + 60_000).toISOString(), approvers: [owner], service: { id: svc } }
      const a = await serverApprovalsPort.create({ ...base, token: `t1_${svc}`, argsHash: 'h1' })
      const again = await serverApprovalsPort.create({ ...base, token: `t2_${svc}`, argsHash: 'h1' })
      expect(again.id).toBe(a.id)
      expect(again.reused).toBe(true)
      expect((await serverApprovalsPort.forToken(`t2_${svc}`))?.id).toBe(a.id)
      await serverApprovalsPort.create({ ...base, token: `t3_${svc}`, argsHash: 'h2' })
      await expect(serverApprovalsPort.create({ ...base, token: `t4_${svc}`, argsHash: 'h3' })).rejects.toBeInstanceOf(ApprovalQueueFull)
      expect(await serverApprovalsPort.listPending(owner)).toHaveLength(2)
      expect((await serverApprovalsPort.decide(a.id, { userId: owner }, 'declined')).ok).toBe(true)
      expect(await serverApprovalsPort.listPending(owner)).toHaveLength(1)
      await serverApprovalsPort.create({ ...base, token: `t5_${svc}`, argsHash: 'h3' })
    } finally {
      delete process.env.SERVICE_MAX_PENDING_APPROVALS
    }
  })
  // ── The 2026-12-25 scan and the Copilot review (3.13.2): the Redis scripts ──

  it('C13: the event trim watermark never moves backwards, and the count trim is exact', async () => {
    const { getRedis } = await import('@/lib/shared-state/redis')
    const { TRIM_SCRIPT } = await import('@/lib/events')
    const r = (await getRedis())!
    const key = `webmcp:${NS}:c13:stream`
    const mark = `${key}:trimmed`
    for (let i = 0; i < 6; i++) await r.xAdd(key, '*', { e: String(i) })
    // Another instance already trimmed further (a newer watermark).
    await r.set(mark, '99999999999999-0')
    await r.eval(TRIM_SCRIPT, { keys: [key, mark], arguments: ['3', '60000'] })
    expect(await r.xLen(key)).toBe(3)
    expect(await r.get(mark)).toBe('99999999999999-0')
    await r.del(mark)
    for (let i = 0; i < 2; i++) await r.xAdd(key, '*', { e: String(i) })
    const last = await r.eval(TRIM_SCRIPT, { keys: [key, mark], arguments: ['3', '60000'] })
    expect(await r.get(mark)).toBe(last)
    expect(await r.xLen(key)).toBe(3)
  })

  it('C13 (through the log): an append that count-trims never lowers a newer watermark another instance set', async () => {
    process.env.EVENTS_MAX_PER_TYPE = '2'
    try {
      const { serverEventLog } = await import('@/lib/events')
      const { getRedis } = await import('@/lib/shared-state/redis')
      const r = (await getRedis())!
      globalThis.__webhookBackground = 'off'
      const name = `c13type${NS}`
      const ev = (i: number) => ({ eventId: `e${i}`, name, timestamp: new Date().toISOString(), data: { i } }) as never
      for (let i = 0; i < 3; i++) await serverEventLog.append(ev(i))
      const marks: string[] = []
      for await (const batch of r.scanIterator({ MATCH: `*${name}*:trimmed`, COUNT: 100 })) marks.push(...(Array.isArray(batch) ? batch : [batch]))
      expect(marks).toHaveLength(1)
      // Another instance trimmed further meanwhile.
      await r.set(marks[0], '99999999999999-0')
      await serverEventLog.append(ev(3))
      expect(await r.get(marks[0])).toBe('99999999999999-0')
    } finally {
      delete process.env.EVENTS_MAX_PER_TYPE
      globalThis.__webhookBackground = undefined
    }
  })

  it('S9/L38: parallel submissions from one reporter to a full store never remove another reporter\'s', async () => {
    globalThis.__bugReports = []
    const { addBugReport, listStoredBugReports, MAX_BUG_REPORTS, MAX_REPORTS_PER_REPORTER } = await import('@/lib/bugreports')
    await import('@/lib/bugreport/server')
    const report = (id: string, userId: string) => ({ id, createdAt: new Date().toISOString(), category: 'other', description: 'x', reporter: { userId, role: 'customer', displayName: userId }, status: 'open', calls: [], sinks: [], attachments: [], finalized: false }) as never
    const owners = Math.ceil(MAX_BUG_REPORTS / MAX_REPORTS_PER_REPORTER)
    for (let i = 0; i < MAX_BUG_REPORTS - 2; i++) await addBugReport(report(`bug_live_k${i}_${NS}`, `u_keep${i % owners}`))
    const kept = (await listStoredBugReports()).map((x) => x.id)
    await Promise.allSettled(Array.from({ length: 30 }, (_, i) => addBugReport(report(`bug_live_f${i}_${NS}`, 'u_flooder'))))
    const ids = new Set((await listStoredBugReports()).map((x) => x.id))
    expect(kept.every((id) => ids.has(id))).toBe(true)
    expect([...ids].filter((id) => id.includes('bug_live_f')).length).toBeLessThanOrEqual(MAX_REPORTS_PER_REPORTER)
  })

  it('C1: parallel attachment entries on a Redis-backed report are all kept', async () => {
    const { submitBugReport, addAttachment } = await import('@/lib/bugreport/server')
    const { findBugReport, listStoredBugReports, deleteBugReport } = await import('@/lib/bugreports')
    const { BUG_REPORT_FIXTURE } = await import('@/tests/fixtures/bugReport')
    // The test above leaves the store full of other reporters' reports.
    for (const old of await listStoredBugReports()) await deleteBugReport(old.id)
    const r = await submitBugReport({ id: 'u_alice', role: 'customer', displayName: 'Alice' } as never, JSON.stringify({ ...BUG_REPORT_FIXTURE, screenshot: undefined }))
    if (!r.ok) throw new Error(r.message)
    globalThis.__bugReports = []
    const png = Buffer.from('89504e470d0a1a0a0000', 'hex')
    await Promise.all((['screenshot', 'before', 'after'] as const).map((k) => addAttachment(r.report.id, k, r.uploadToken, 'image/png', png)))
    expect((await findBugReport(r.report.id))?.attachments.map((a) => a.kind).sort()).toEqual(['after', 'before', 'screenshot'])
  })

  it('L33: a webhook record is written or deleted only at the version it was read', async () => {
    const { backend, resetMemoryWebhooks } = await import('@/lib/events/webhooks/store')
    resetMemoryWebhooks()
    const b = await backend()
    const rec = { id: `sub_live_${NS}`, principal: 'u_alice', name: 'reservation.created', arguments: {}, url: 'https://x.example/h', subscriber: { userId: 'u_alice', role: 'customer', clientId: 'c' }, secret: 's', refreshBefore: Date.now() + 60_000, createdAt: Date.now(), scanPos: '0-0', scanT: 0, pending: [], status: { active: true, lastError: null }, rev: 3 } as never
    await b.put(rec)
    expect(await b.putIf({ ...(rec as object), status: { active: false, lastError: null } } as never, 2)).toBe(false)
    expect(await b.putIf(rec, 3)).toBe(true)
    expect(((await b.get(`sub_live_${NS}`)) as { rev: number }).rev).toBe(4)
    expect(await b.delIf(`sub_live_${NS}`, 3)).toBe(false)
    expect(await b.delIf(`sub_live_${NS}`, 4)).toBe(true)
    expect(await b.get(`sub_live_${NS}`)).toBeNull()
  })

  // ── Scan 2026-12-27 S2 (W1): caller-written text never breaks the scripts ──
  it('W1: a record with a lone surrogate in pending event data is saved and deleted at its revision only', async () => {
    const { backend, resetMemoryWebhooks } = await import('@/lib/events/webhooks/store')
    resetMemoryWebhooks()
    const b = await backend()
    const id = `sub_w1_${NS}`
    const rec = { id, principal: 'u_alice', name: 'reservation.created', arguments: {}, url: 'https://x.example/h', subscriber: { userId: 'u_alice', role: 'customer', clientId: 'c' }, secret: 's', refreshBefore: Date.now() + 60_000, createdAt: Date.now(), scanPos: '0-0', scanT: 0,
      pending: [{ pos: '1-0', eventId: 'e', webhookId: 'w', attempts: 1, firstAt: 0, nextAt: 0, event: { eventId: 'e', name: 'reservation.created', timestamp: 't', data: { name: 'Eve \ud800 here' } } }],
      status: { active: true, lastError: null }, rev: 3 } as never
    await b.put(rec)
    expect(await b.putIf(rec, 2)).toBe(false)
    expect(await b.putIf(rec, 3)).toBe(true)
    expect(((await b.get(id)) as { rev: number }).rev).toBe(4)
    expect(await b.delIf(id, 3)).toBe(false)
    expect(await b.delIf(id, 4)).toBe(true)
    expect(await b.get(id)).toBeNull()
  })

  it('W1: the same with a lone surrogate in the arguments, and for a record stored by 3.13.4', async () => {
    const { backend, resetMemoryWebhooks } = await import('@/lib/events/webhooks/store')
    const { getRedis } = await import('@/lib/shared-state/redis')
    resetMemoryWebhooks()
    const b = await backend()
    const id = `sub_w1b_${NS}`
    const rec = { id, principal: 'u_alice', name: 'reservation.created', arguments: { guest: '\udfff' }, url: 'https://x.example/h', subscriber: { userId: 'u_alice', role: 'customer', clientId: 'c' }, secret: 's', refreshBefore: Date.now() + 60_000, createdAt: Date.now(), scanPos: '0-0', scanT: 0, pending: [], status: { active: true, lastError: null }, rev: 7 } as never
    await b.put(rec)
    // As 3.13.4 wrote it: the revision anywhere in the object, not first.
    const r = (await getRedis())!
    const key = (await r.keys(`*sub*${id}*`))[0]
    const { rev, ...rest } = rec as { rev: number }
    await r.set(key, JSON.stringify({ ...rest, rev }), { EX: 600 })
    expect(await b.putIf(rec, 6)).toBe(false)
    expect(await b.putIf(rec, 7)).toBe(true)
    expect(await b.delIf(id, 7)).toBe(false)
    expect(await b.delIf(id, 8)).toBe(true)
  })

  it('W2: a pass\'s last word on its due marker keeps one written meanwhile', async () => {
    const { backend } = await import('@/lib/events/webhooks/store')
    const b = await backend()
    const id = `sub_w2_${NS}`
    await b.setDue(id, 1000)
    const seen = await b.dueAt(id)
    expect(seen).toBe(1000)
    // Unchanged since the pass read it: set, or removed.
    await b.settleDue(id, null, seen)
    expect(await b.dueAt(id)).toBeNull()
    // A write marked it due meanwhile: never erased; the earlier of the two kept.
    await b.setDue(id, 2000)
    await b.settleDue(id, null, null)
    expect(await b.dueAt(id)).toBe(2000)
    await b.settleDue(id, 1500, 1000)
    expect(await b.dueAt(id)).toBe(1500)
    await b.settleDue(id, 9000, 1000)
    expect(await b.dueAt(id)).toBe(1500)
    await b.setDue(id, null)
  })

  it('C16: a rate-limit window key always has its expiry', async () => {
    const { consumeRateLimit } = await import('@/lib/rate-limit')
    const { getRedis } = await import('@/lib/shared-state/redis')
    await consumeRateLimit(`live-c16-${NS}`, 5, 60)
    const r = (await getRedis())!
    const keys: string[] = []
    for await (const batch of r.scanIterator({ MATCH: `*live-c16-${NS}*`, COUNT: 100 })) keys.push(...(Array.isArray(batch) ? batch : [batch]))
    expect(keys).toHaveLength(1)
    expect(await r.pTTL(keys[0])).toBeGreaterThan(0)
  })
  // ── The Copilot review of PR 7: the bug-report store's scripts ──

  it('R12/R13: expired ids hold no place, and reports from before 3.13.2 get their owner back', async () => {
    globalThis.__bugReports = []
    const { addBugReport, listStoredBugReports, deleteBugReport, MAX_BUG_REPORTS } = await import('@/lib/bugreports')
    await import('@/lib/bugreport/server')
    for (const old of await listStoredBugReports()) await deleteBugReport(old.id)
    const { getRedis } = await import('@/lib/shared-state/redis')
    const { keyFor } = await import('@/lib/shared-state')
    const r = (await getRedis())!
    const report = (id: string, userId: string) => ({ id, createdAt: new Date().toISOString(), category: 'other', description: 'x', reporter: { userId, role: 'customer', displayName: userId }, status: 'open', calls: [], sinks: [], attachments: [], finalized: false })
    // R12: a full index of reports whose keys expired.
    for (let i = 0; i < MAX_BUG_REPORTS; i++) await r.lPush(keyFor('bugreports:index'), `bug_gone${i}_${NS}`)
    await expect(addBugReport(report(`bug_new_${NS}`, 'u_newcomer') as never)).resolves.toBeDefined()
    for (const old of await listStoredBugReports()) await deleteBugReport(old.id)
    await r.del(keyFor('bugreports:index'))
    // R13: a full store written by 3.13.1 (no owners hash); u_old may still replace its own oldest.
    for (let i = 0; i < MAX_BUG_REPORTS; i++) {
      const id = `bug_v1_${i}_${NS}`
      await r.set(keyFor(`bugreport:${id}`), JSON.stringify(report(id, i === 0 ? 'u_old' : `u_other${i}`)), { EX: 600 })
      await r.lPush(keyFor('bugreports:index'), id)
    }
    await r.del(keyFor('bugreports:owners'))
    const displaced = await addBugReport(report(`bug_v2_${NS}`, 'u_old') as never)
    expect(displaced.map((x) => x.id)).toEqual([`bug_v1_0_${NS}`])
    for (const old of await listStoredBugReports()) await deleteBugReport(old.id)
  })

  it('R17: an attachment entry is refused once the report is finalized', async () => {
    const { addBugAttachment, updateBugReport, findBugReport, listStoredBugReports, deleteBugReport } = await import('@/lib/bugreports')
    const { submitBugReport } = await import('@/lib/bugreport/server')
    const { BUG_REPORT_FIXTURE } = await import('@/tests/fixtures/bugReport')
    for (const old of await listStoredBugReports()) await deleteBugReport(old.id)
    const s = await submitBugReport({ id: 'u_alice', role: 'customer', displayName: 'Alice' } as never, JSON.stringify({ ...BUG_REPORT_FIXTURE, screenshot: undefined }))
    if (!s.ok) throw new Error(s.message)
    const rep = (await findBugReport(s.report.id))!
    await updateBugReport({ ...rep, finalized: true })
    expect(await addBugAttachment(s.report.id, { kind: 'after', mime: 'image/png', bytes: 3 })).toBe(false)
    expect((await findBugReport(s.report.id))?.attachments.some((a) => a.kind === 'after')).toBe(false)
    expect(await addBugAttachment(`bug_absent_${NS}`, { kind: 'after', mime: 'image/png', bytes: 3 })).toBe(false)
  })
})
