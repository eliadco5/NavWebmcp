// @vitest-environment node
// Zod 4 (no protocol change): the published JSON Schemas keep the exact form
// they had under Zod 3 and zod-to-json-schema, so no tool's schema and no
// capabilityHash moved. Each case is one difference lib/schema.ts undoes.
// And INVALID_INPUT details keep "Required" and a union's real reason.
import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { toJsonSchema, inputObject, outputObject } from '@navwebmcp/server'
import { issueDetails } from '@navwebmcp/server'

const props = (s: Record<string, unknown>) => s.properties as Record<string, Record<string, unknown>>

describe('toJsonSchema keeps the Zod 3 form', () => {
  it('objects: closed unless loose, and a key that may be anything is not required', () => {
    const s = toJsonSchema(outputObject({ inner: z.object({ a: z.string() }), any: z.unknown(), n: z.number() }))
    expect(s.additionalProperties).toBe(false)
    expect(props(s).inner.additionalProperties).toBe(false)
    expect(s.required).toEqual(['inner', 'n'])
    expect(toJsonSchema(outputObject({ a: z.string() }, true)).additionalProperties).toBe(true)
    expect(toJsonSchema(inputObject({ a: z.string() })).additionalProperties).toBe(false)
  })

  it('no safe-integer bounds on .int(); a nullable with checks stays an anyOf', () => {
    const p = props(toJsonSchema(z.object({ i: z.number().int(), ni: z.number().int().nullable(), ns: z.string().nullable() })))
    expect(p.i).toEqual({ type: 'integer' })
    expect(p.ni).toEqual({ anyOf: [{ type: 'integer' }, { type: 'null' }] })
    expect(p.ns).toEqual({ type: ['string', 'null'] })
  })

  it('formats without their regex, records without propertyNames, unions as anyOf', () => {
    const p = props(toJsonSchema(z.object({
      e: z.string().email(),
      r: z.record(z.string(), z.number()),
      u: z.discriminatedUnion('k', [z.object({ k: z.literal('a') }), z.object({ k: z.literal('b') })]),
    })))
    expect(p.e).toEqual({ type: 'string', format: 'email' })
    expect(p.r).toEqual({ type: 'object', additionalProperties: { type: 'number' } })
    expect(p.u.anyOf).toHaveLength(2)
    expect(p.u.oneOf).toBeUndefined()
    expect(JSON.stringify(p)).not.toContain('x-navwebmcp-keep')
  })

  it('draft-07, inputs as accepted (a default makes a key optional)', () => {
    const s = toJsonSchema(inputObject({ d: z.number().default(2), a: z.string() }))
    expect(s.$schema).toBe('http://json-schema.org/draft-07/schema#')
    expect(s.required).toEqual(['a'])
  })
})

describe('issueDetails', () => {
  it('a missing field is "Required"', () => {
    const r = inputObject({ a: z.string() }).safeParse({})
    expect(r.success || issueDetails(r.error.issues)).toEqual([{ path: 'a', message: 'Required' }])
  })

  it('a union reports the option that matched the type', () => {
    const s = inputObject({ name: z.union([z.string(), z.array(z.string()).max(2)]) })
    const r = s.safeParse({ name: ['a', 'b', 'c'] })
    const d = r.success ? [] : issueDetails(r.error.issues)
    expect(d).toHaveLength(1)
    expect(d[0].path).toBe('name')
    expect(d[0].message).toMatch(/<=2/)
    // Neither option's type: Zod's own message.
    const t = s.safeParse({ name: 5 })
    expect(t.success || issueDetails(t.error.issues)).toEqual([{ path: 'name', message: 'Invalid input' }])
  })
})
