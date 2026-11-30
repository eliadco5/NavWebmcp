// @vitest-environment node
// The packages under packages/ keep their rules (scripts/check-packages.mjs):
// no app imports, only the intended files packed, ESM with types, a README and
// an example, and the gzip budget of anything that runs in the browser.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'

describe('packages/', () => {
  it('every package keeps the rules (npm run check:packages)', () => {
    const r = spawnSync(process.execPath, ['scripts/check-packages.mjs'], { encoding: 'utf8' })
    expect(r.status, r.stdout + r.stderr).toBe(0)
  }, 60_000)

  it('the app consumes the packages by name, like any other user would', async () => {
    const { buildIndex } = await import('@navwebmcp/search')
    const { UntrustedText } = await import('@navwebmcp/untrusted')
    const { getModelContext } = await import('@navwebmcp/webmcp-polyfill')
    const { BugReportSchema } = await import('@navwebmcp/bug-reporter/schema')
    const { createBugReportHandler } = await import('@navwebmcp/bug-reporter-server')
    expect([typeof buildIndex, typeof UntrustedText, typeof getModelContext, typeof BugReportSchema.parse, typeof createBugReportHandler])
      .toEqual(['function', 'function', 'function', 'function', 'function'])
  })
})
