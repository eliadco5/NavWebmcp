// The security remediation ledger (docs/plans/security-remediation.md) stays
// whole: all 93 findings of the 2026-12-24 scan, each in exactly one phase,
// the phase table's counts matching, and every fixed finding naming its test.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const doc = readFileSync(path.join(__dirname, '../../docs/plans/security-remediation.md'), 'utf8')

/** Table rows as cells, split on unescaped pipes. */
function rows(afterHeading: string): string[][] {
  const section = doc.slice(doc.indexOf(afterHeading))
  return section
    .split('\n')
    .filter((l) => /^\| (P?\d+) \|/.test(l))
    .map((l) => l.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim()))
}

describe('security remediation ledger', () => {
  const findings = rows('## Findings')
  const phases = rows('| Phase | Theme').filter((r) => r[0].startsWith('P'))

  it('lists all 93 findings, numbered in order', () => {
    expect(findings).toHaveLength(93)
    expect(findings.map((r) => Number(r[0]))).toEqual(Array.from({ length: 93 }, (_, i) => i + 1))
    expect(findings.filter((r) => r[1] === 'Critical')).toHaveLength(3)
    expect(findings.filter((r) => r[1] === 'High')).toHaveLength(24)
    expect(findings.filter((r) => r[1] === 'Medium')).toHaveLength(38)
    expect(findings.filter((r) => r[1] === 'Low')).toHaveLength(28)
  })

  it('each finding is in one of the phases, and the phase table counts them', () => {
    const names = phases.map((p) => p[0])
    for (const f of findings) expect(names, f[2]).toContain(f[4])
    for (const p of phases) expect(Number(p[2]), p[0]).toBe(findings.filter((f) => f[4] === p[0]).length)
  })

  it('a fixed finding names its regression test, and a phase is fixed only when all of its findings are', () => {
    for (const f of findings) {
      expect(['Open', 'Fixed'], f[2]).toContain(f[5])
      if (f[5] === 'Fixed') expect(f[6], f[2]).not.toBe('')
    }
    for (const p of phases) {
      const all = findings.filter((f) => f[4] === p[0])
      if (p[3].startsWith('Fixed')) expect(all.every((f) => f[5] === 'Fixed'), p[0]).toBe(true)
    }
  })
})
