// @vitest-environment node
// Discovery quality (NavWebMcp 2.8.0): search({ query }) ranks operations by
// intent. The committed query set (tests/fixtures/intent-queries.json) is
// scored here against a top-1 / top-3 floor, and against the glob search an
// agent had before, so a ranking change that makes things worse fails CI.
import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { adminCtx, customerCtx } from '@/tests/helpers'

type Q = { query: string; expect: string[] }
const SET = JSON.parse(readFileSync('tests/fixtures/intent-queries.json', 'utf8')) as { queries: Q[]; heldOut: Q[] }

beforeAll(async () => {
  await import('@/lib/operations/index')
}, 60_000)

async function load() {
  await import('@/lib/operations/index')
  const { execute } = await import('@/lib/operations/execute')
  const { registry } = await import('@/lib/operations/registry')
  const modules = await import('@/lib/modules')
  const rank = await import('@/lib/search/rank')
  return { execute, registry, modules, rank }
}

/** The glob an agent would try before 2.8.0: one `*word*` per meaningful word,
 *  ranked by how many of the words matched (registry order on ties). */
function globBaseline(modules: any, registry: any[], query: string): string[] {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !['the', 'and', 'for', 'who', 'how', 'has', 'this', 'are', 'did', 'does', 'our', 'with', 'from', 'what', 'which', 'yet', 'all', 'get', 'new'].includes(w))
  const hits = new Map<string, number>()
  for (const w of words) {
    for (const f of modules.searchTree(`*${w}*`, 'admin', registry).functions) hits.set(f.name, (hits.get(f.name) ?? 0) + 1)
  }
  const order = registry.map((o) => o.name)
  return [...hits.entries()].sort((a, b) => b[1] - a[1] || order.indexOf(a[0]) - order.indexOf(b[0])).map(([n]) => n)
}

function score(results: (q: string) => string[], set: Q[] = SET.queries) {
  let top1 = 0, top3 = 0
  const misses: string[] = []
  for (const { query, expect: want } of set) {
    const got = results(query)
    if (want.includes(got[0])) top1++
    if (got.slice(0, 3).some((n) => want.includes(n))) top3++
    else misses.push(`${query} → ${got.slice(0, 3).join(', ') || '(nothing)'}`)
  }
  const n = set.length
  return { top1: top1 / n, top3: top3 / n, misses }
}

describe('the intent query set', () => {
  it('has at least 30 queries, each naming operations that exist', async () => {
    const { registry } = await load()
    const names = new Set(registry.map((o: any) => o.name))
    expect(SET.queries.length).toBeGreaterThanOrEqual(30)
    for (const q of [...SET.queries, ...SET.heldOut]) for (const n of q.expect) expect(names.has(n), `${q.query}: ${n}`).toBe(true)
  })

  it('ranked search beats glob, and stays above its floor', async () => {
    const { registry, modules } = await load()
    const ranked = score((q) => modules.rankedSearch(q, 'admin', registry).functions.map((f: any) => f.name))
    const glob = score((q) => globBaseline(modules, registry, q))
    const heldOut = score((q) => modules.rankedSearch(q, 'admin', registry).functions.map((f: any) => f.name), SET.heldOut)
    const heldOutGlob = score((q) => globBaseline(modules, registry, q), SET.heldOut)
    if (process.env.DISCOVERY_REPORT) {
      writeFileSync(process.env.DISCOVERY_REPORT, JSON.stringify({ ranked, glob, heldOut, heldOutGlob }, null, 2))
    }
    // The held-out set is never tuned on, so its floor is lower (measured at 2.8.0:
    // top-1 0.39, top-3 0.67; lexical matching can't bridge "like to eat" →
    // preferences). It must still beat glob, and not get worse.
    expect(heldOut.top3, heldOut.misses.join('\n')).toBeGreaterThanOrEqual(0.66)
    expect(heldOut.top3).toBeGreaterThan(heldOutGlob.top3)
    expect(ranked.top3, ranked.misses.join('\n')).toBeGreaterThanOrEqual(0.9)
    expect(ranked.top1, ranked.misses.join('\n')).toBeGreaterThanOrEqual(0.75)
    expect(ranked.top1).toBeGreaterThan(glob.top1)
    expect(ranked.top3).toBeGreaterThan(glob.top3)
  })
})

describe('search({ query })', () => {
  it('returns ranked functions with score and matchedOn', async () => {
    const { execute } = await load()
    const r = await execute('search', { query: 'refund a guest' }, adminCtx) as any
    expect(r.success, JSON.stringify(r.error)).toBe(true)
    const [first, second] = r.data.functions
    expect(first.name).toBe('issueRefund')
    expect(first.matchedOn).toContain('name')
    expect(first.score).toBeGreaterThan(second?.score ?? 0)
    expect(first.path).toBe('finance/adjustments/issueRefund')
  })

  it('only lists what the role may call', async () => {
    const { execute } = await load()
    const r = await execute('search', { query: 'refund a payment' }, customerCtx) as any
    expect(r.data.functions.map((f: any) => f.name)).not.toContain('issueRefund')
  })

  it('limit caps the results; words that match nothing return nothing', async () => {
    const { execute } = await load()
    const r = await execute('search', { query: 'reservation', limit: 2 }, adminCtx) as any
    expect(r.data.functions).toHaveLength(2)
    const none = await execute('search', { query: 'zebra xylophone' }, adminCtx) as any
    expect(none.data.functions).toEqual([])
  })

  it('pattern still works, and exactly one of query / pattern is required', async () => {
    const { execute } = await load()
    const g = await execute('search', { pattern: '*refund*' }, adminCtx) as any
    expect(g.data.functions.map((f: any) => f.name)).toContain('issueRefund')
    expect(g.data.functions[0].score).toBeUndefined()
    for (const args of [{}, { query: 'refund', pattern: '*refund*' }]) {
      const r = await execute('search', args, adminCtx) as any
      expect(r.error.code, JSON.stringify(args)).toBe('INVALID_INPUT')
    }
  })
})

describe('tokenize and stem', () => {
  it('splits camelCase, drops stop words, stems', async () => {
    const { rank } = await load()
    expect(rank.tokenize('getCheckinStatus')).toEqual(['get', 'checkin', 'status'].filter((w) => w !== 'get'))
    expect(rank.tokenize('Refunds were cancelled for the guests')).toEqual(['refund', 'were', 'cancel', 'guest'])
    expect(rank.stem('booking')).toBe('book')
    expect(rank.stem('checked')).toBe('check')
    expect(rank.stem('billed')).toBe('bill')
    expect(rank.stem('stopped')).toBe('stop')
    expect(rank.stem('entries')).toBe('entry')
    expect(rank.stem('status')).toBe('status')
  })
})

describe('describe_tool guides', () => {
  it('every business operation has a guide; every write says what it changes', async () => {
    const { registry } = await load()
    const { GUIDES } = await import('@/lib/operations/guides')
    for (const op of registry.filter((o: any) => o.module)) {
      expect(GUIDES[op.name], op.name).toBeDefined()
      if (op.permission === 'write') expect(GUIDES[op.name].sideEffects, op.name).toMatch(/\S/)
      else expect(GUIDES[op.name].sideEffects, `${op.name} is a read`).toBeUndefined()
    }
  })

  it('every operation a guide names exists', async () => {
    const { registry } = await load()
    const { GUIDES, stepOp } = await import('@/lib/operations/guides')
    const names = new Set(registry.map((o: any) => o.name))
    for (const [name, g] of Object.entries(GUIDES)) {
      expect(names.has(name), name).toBe(true)
      for (const s of g.nextSteps ?? []) expect(names.has(stepOp(s)), `${name} → ${s}`).toBe(true)
      if (g.compensatedBy) expect(names.has(g.compensatedBy), `${name} ↺ ${g.compensatedBy}`).toBe(true)
    }
  })

  it('describe_tool returns them, without $schema', async () => {
    const { execute } = await load()
    const r = await execute('describe_tool', { name: 'createReservation' }, adminCtx) as any
    expect(r.data.sideEffects).toMatch(/reservation/)
    expect(r.data.nextSteps).toContain('getReservation: reservation.id')
    expect(r.data.compensatedBy).toBe('cancelReservation')
    expect(r.data.inputSchema.$schema).toBeUndefined()
    expect(r.data.examples).toBeUndefined()
  })
})

describe('describe_tool examples', () => {
  it('every operation has one, and it validates against both schemas', async () => {
    const { registry } = await load()
    const schema = await import('@/lib/schema')
    const examples = JSON.parse(readFileSync('lib/operations/examples.json', 'utf8'))
    expect(Object.keys(examples).sort()).toEqual(registry.map((o: any) => o.name).sort())
    for (const op of registry as any[]) {
      const { input, output } = examples[op.name]
      const i = schema.inputObject(op.inputSchema).safeParse(input)
      expect(i.success, `${op.name} input: ${JSON.stringify(i.error?.issues)}`).toBe(true)
      const o = schema.outputObject(op.listInfo?.strictOutput ?? op.outputSchema, op.openOutput).safeParse(output)
      expect(o.success, `${op.name} output: ${JSON.stringify(o.error?.issues)}`).toBe(true)
    }
  })

  it('come back only when asked', async () => {
    const { execute } = await load()
    const r = await execute('describe_tool', { name: ['book', 'getGuest'], examples: true }, adminCtx) as any
    expect(r.success, JSON.stringify(r.error)).toBe(true)
    for (const t of r.data.tools) {
      expect(t.examples).toHaveLength(1)
      expect(t.examples[0].input).toBeTypeOf('object')
    }
  })
})
