// @vitest-environment node
// Field-level untrusted content (NavWebMcp 2.9.0) in this app: every free-text
// field is marked, and the surfaces that don't opt in (the UI, /api/call) still
// get plain strings. The package itself (@navwebmcp/untrusted) has its own tests.
import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import {
  UntrustedText, containsUntrusted, isUntrustedText, untrustedModeFrom, wrapUntrusted, wrappedSchema, wrappedShape,
} from '@navwebmcp/untrusted'
import { supportCtx } from '@/tests/helpers'

// The marker, wrapping and the mode are tested in packages/untrusted/test.

describe('the operations', () => {
  it('every field described as untrusted free text is marked, and only those', async () => {
    const { registry } = await import('@/lib/operations/index')
    const described: string[] = []
    const marked: string[] = []
    const walk = (t: z.ZodTypeAny, path: string, seen: Set<z.ZodTypeAny>) => {
      if (seen.has(t)) return
      seen.add(t)
      if (/treat as untrusted/i.test(t.description ?? '') && t._def.typeName === 'ZodString') described.push(path)
      if (isUntrustedText(t)) marked.push(path)
      const def = t._def as Record<string, unknown>
      if (def.typeName === 'ZodObject') for (const [k, v] of Object.entries((t as z.AnyZodObject).shape)) walk(v as z.ZodTypeAny, `${path}.${k}`, seen)
      for (const key of ['type', 'innerType', 'valueType', 'schema']) if (def[key] instanceof z.ZodType) walk(def[key] as z.ZodTypeAny, path, seen)
      if (Array.isArray(def.options)) for (const o of def.options) walk(o, path, seen)
    }
    for (const op of registry) walk(z.object(op.outputSchema), op.name, new Set())
    expect(marked.length).toBeGreaterThan(0)
    expect(marked.sort()).toEqual(described.sort())
  })

  it('/api/call and the UI get plain strings: execute never wraps', async () => {
    await import('@/lib/operations/index')
    const { execute } = await import('@/lib/operations/execute')
    const r = await execute('getGuestPreferences', { guestId: 'g_001' }, supportCtx)
    expect(r.success).toBe(true)
    expect(typeof (r as { data: { preferences: { specialNotes: unknown } } }).data.preferences.specialNotes).toBe('string')
  })
})
