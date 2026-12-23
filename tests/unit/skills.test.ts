// @vitest-environment node
// Skills over MCP (NavWebMcp 2.9.0): the bytes compiled into the server are the
// skill files in skills/, and the manifest's digests are computed from them.
import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { SKILL_FILES } from '@/lib/skills/files.generated'

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? walk(p) : [p]
  })
}

describe('lib/skills/files.generated.ts', () => {
  it('matches skills/ (run `npm run gen:skills` after editing a skill)', () => {
    const onDisk: Record<string, string> = {}
    for (const p of walk('skills').sort()) onDisk[relative('skills', p).split(sep).join('/')] = readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
    expect(SKILL_FILES).toEqual(onDisk)
  })
})

describe('the catalog', () => {
  it('publishes each file with the SHA-256 and size of the bytes it serves', async () => {
    const { skillCatalog, AGENT_SKILL_URI } = await import('@/lib/skills')
    const catalog = await skillCatalog()
    expect(catalog.entries.map((e) => e.uri)).toEqual([AGENT_SKILL_URI])
    const entry = catalog.entries[0]
    expect(entry.frontmatter).toMatchObject({ name: 'navwebmcp-agent' })
    const resources = entry.resources as { uri: string; digest: string; size: number }[]
    for (const r of resources) {
      const bytes = Buffer.from(SKILL_FILES[r.uri.replace('skill://', '')], 'utf8')
      expect(r.size, r.uri).toBe(bytes.length)
      expect(r.digest, r.uri).toBe(`sha256:${createHash('sha256').update(bytes).digest('hex')}`)
    }
  })

  it("the skill's version is the protocol version", async () => {
    const { PROTOCOL_VERSION } = await import('@navwebmcp/server')
    expect(SKILL_FILES['navwebmcp-agent/SKILL.md']).toMatch(new RegExp(`^---\\nname: navwebmcp-agent\\nversion: ${PROTOCOL_VERSION.replace(/\./g, '\\.')}\\n`))
  })
})
