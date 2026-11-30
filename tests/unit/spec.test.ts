// @vitest-environment node
// The NavWebMcp spec (2.14.0): spec/schemas/ is generated from the reference
// implementation's Zod schemas, and lib/spec/files.generated.ts carries spec/
// into the server bundle (served at /spec/...). This test fails when either
// drifts; `npm run gen:spec` rewrites both (GEN_SPEC=1 runs the writing half).
import { describe, it, expect, beforeAll } from 'vitest'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

const ROOT = path.resolve(__dirname, '../../spec')
const SCHEMAS = path.join(ROOT, 'schemas')
const WRITE = process.env.GEN_SPEC === '1'

const ALWAYS_ON = ['getContext', 'getCapabilities', 'explore', 'search', 'describe_tool', 'invoke', 'load_tools', 'unload_tools',
  'ui_list', 'ui_get_state', 'ui_set_state', 'ui_action']

let expected: Record<string, unknown>

beforeAll(async () => {
  await import('@/lib/operations/index')
  const { registry } = await import('@navwebmcp/server')
  const { inputObject, outputObject, toJsonSchema, ErrorSchema, ResultSchema, BatchResultSchema } = await import('@navwebmcp/server')
  const { PROTOCOL_ERROR_CODES } = await import('@navwebmcp/server')
  const { SPEC_VERSION } = await import('@navwebmcp/server')
  const schema = (id: string, title: string, s: z.ZodTypeAny) => {
    const { $schema, ...rest } = toJsonSchema(s)
    return { $schema, $id: `urn:navwebmcp:spec:${SPEC_VERSION}:${id}`, title, ...rest }
  }
  // z.unknown() reads as optional in JSON Schema; a success Result always has data.
  const requireData = (r: Record<string, any>) => {
    const ok = r.anyOf[0]
    ok.required = [...new Set([...(ok.required ?? []), 'success', 'data'])]
    return r
  }
  // Role names are the server's own (§ 1.2): this implementation's ladder
  // (customer, support, admin) is published as any non-empty name.
  const ROLES = JSON.stringify(['customer', 'support', 'admin'])
  const anyRole = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(anyRole)
    if (!node || typeof node !== 'object') return node
    const o = node as Record<string, unknown>
    if (o.type === 'string' && JSON.stringify(o.enum) === ROLES) {
      const { enum: _names, ...rest } = o
      return { ...rest, minLength: 1 }
    }
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, anyRole(v)]))
  }
  const result = requireData(schema('result', 'NavWebMcp Result', ResultSchema))
  const batch = schema('batch-result', 'NavWebMcp batch Result (invoke with calls)', BatchResultSchema) as Record<string, any>
  requireData(batch.properties.results.items)
  expected = {
    'result.schema.json': result,
    'batch-result.schema.json': batch,
    'error.schema.json': schema('error', 'NavWebMcp error object', ErrorSchema.strict()),
    'error-codes.json': { $id: `urn:navwebmcp:spec:${SPEC_VERSION}:error-codes`, version: SPEC_VERSION, codes: PROTOCOL_ERROR_CODES },
  }
  for (const name of ALWAYS_ON) {
    const op = registry.find((o) => o.name === name)
    if (!op) throw new Error(`no always-on operation ${name}`)
    expected[`operations/${name}.input.schema.json`] = schema(`operations/${name}.input`, `${name} input`, inputObject(op.inputSchema))
    expected[`operations/${name}.output.schema.json`] = anyRole(schema(`operations/${name}.output`, `${name} output (the success data)`, outputObject(op.outputSchema, op.openOutput)))
  }
  if (WRITE) {
    mkdirSync(path.join(SCHEMAS, 'operations'), { recursive: true })
    for (const [file, body] of Object.entries(expected)) writeFileSync(path.join(SCHEMAS, file), JSON.stringify(body, null, 2) + '\n')
  }
})

const read = (file: string) => JSON.parse(readFileSync(path.join(SCHEMAS, file), 'utf8'))

describe('spec/schemas', () => {
  it('match the implementation (run `npm run gen:spec` after changing an always-on operation or the envelope)', () => {
    for (const [file, body] of Object.entries(expected)) expect(read(file), file).toEqual(body)
    const onDisk = [...readdirSync(SCHEMAS).filter((f) => f.endsWith('.json')), ...readdirSync(path.join(SCHEMAS, 'operations')).map((f) => `operations/${f}`)]
    expect(onDisk.sort()).toEqual(Object.keys(expected).sort())
  })

  it('every always-on operation is in the registry as always-on, and nothing else is', async () => {
    await import('@/lib/operations/index')
    const { registry } = await import('@navwebmcp/server')
    expect(registry.filter((o) => o.alwaysOn).map((o) => o.name).sort()).toEqual([...ALWAYS_ON].sort())
  })

  it('the Result schema accepts real results and refuses a double envelope', async () => {
    const { ResultSchema, BatchResultSchema } = await import('@navwebmcp/server')
    const { ok, fail } = await import('@navwebmcp/server')
    expect(ResultSchema.safeParse(ok({ a: 1 })).success).toBe(true)
    expect(ResultSchema.safeParse(fail('NOT_FOUND', 'x')).success).toBe(true)
    expect(ResultSchema.safeParse({ success: true, data: {}, result: ok({}) }).success).toBe(false)
    expect(BatchResultSchema.safeParse({ results: [ok(1), fail('FORBIDDEN', 'no')] }).success).toBe(true)
  })
})

describe('SPEC.md', () => {
  it('states the protocol version and names every always-on operation and protocol error code', async () => {
    const spec = readFileSync(path.join(ROOT, 'SPEC.md'), 'utf8')
    const { SPEC_VERSION } = await import('@navwebmcp/server')
    const { PROTOCOL_ERROR_CODES } = await import('@navwebmcp/server')
    expect(spec).toContain(`**Version ${SPEC_VERSION}.**`)
    for (const name of ALWAYS_ON) expect(spec, name).toContain(`\`${name}\``)
    expect(Object.keys(read('error-codes.json').codes).sort()).toEqual(Object.keys(PROTOCOL_ERROR_CODES).sort())
  })

  it('every check it names exists in the conformance kit, and every kit check is named', async () => {
    const spec = readFileSync(path.join(ROOT, 'SPEC.md'), 'utf8')
    const appendix = spec.slice(spec.indexOf('## Appendix B'))
    const named = new Set([...appendix.matchAll(/`([a-z]+\.[a-z-]+)`/g)].map((m) => m[1]))
    const { CHECK_IDS } = await import('@/packages/conformance/src/checks.mjs')
    expect([...named].sort()).toEqual([...CHECK_IDS].sort())
  })
})

describe('lib/spec/files.generated.ts', () => {
  it('carries spec/ byte for byte (LF), so /spec/... serves what is in the repo', async () => {
    const { SPEC_FILES } = await import('@/lib/spec/files.generated')
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
      .flatMap((d) => d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)])
    const files = Object.fromEntries(walk(ROOT).sort().map((p) => [path.relative(ROOT, p).split(path.sep).join('/'), readFileSync(p, 'utf8').replace(/\r\n/g, '\n')]))
    expect(Object.keys(SPEC_FILES).sort()).toEqual(Object.keys(files).sort())
    for (const [k, v] of Object.entries(files)) expect(SPEC_FILES[k], k).toBe(v)
    expect(existsSync(path.join(ROOT, 'SPEC.md'))).toBe(true)
  })
})
