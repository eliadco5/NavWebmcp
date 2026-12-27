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

// 3.13.2: the second ledger (docs/plans/security-remediation-2.md): the
// 2026-12-25 scan's 26 findings open on 3.13.1 and the 16 Copilot comments,
// each fixed with a named test in a test file that exists; and the 44 that scan
// didn't check again, each pointing at its row of the first ledger.
describe('security remediation ledger 2', () => {
  const doc2 = readFileSync(path.join(__dirname, '../../docs/plans/security-remediation-2.md'), 'utf8')
  const cells = (l: string) => l.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim())
  const open = doc2.split('\n').filter((l) => /^\| [SLC]\d+ \|/.test(l)).map(cells)
  const stale = doc2.slice(doc2.indexOf('## Not checked again')).split('\n').filter((l) => /^\| (High|Medium|Low) \|/.test(l)).map(cells)

  it('lists 26 scan findings and 16 review comments, each fixed', () => {
    expect(open.filter((r) => /^[SL]/.test(r[0]))).toHaveLength(26)
    expect(open.filter((r) => r[0].startsWith('C'))).toHaveLength(16)
    expect(open.filter((r) => r[1] === 'High')).toHaveLength(2)
    expect(new Set(open.map((r) => r[0])).size).toBe(open.length)
    for (const r of open) expect(r.join(' '), r[0]).toMatch(/Fixed in 3\.13\.2/)
  })

  it('each names a test in a file that exists', () => {
    const files = new Set(['scan2-high', 'scan2-medium', 'scan2-low', 'scan2-webhooks', 'bugreport/scan2-capture', 'redis-live'])
    for (const r of open) {
      const test = r[r.length - 1]
      const named = [...test.matchAll(/([a-z0-9/-]+): "/g)].map((m) => m[1])
      expect(named.length, r[0]).toBeGreaterThan(0)
      for (const f of named) expect(files, `${r[0]}: ${f}`).toContain(f)
    }
  })

  it('the 44 not checked again each point at a fixed row of the first ledger', () => {
    expect(stale).toHaveLength(44)
    const first = new Map(rows('## Findings').map((r) => [r[0], r]))
    for (const s of stale) {
      const n = s[2].replace('#', '')
      expect(first.get(n)?.[5], s[1]).toBe('Fixed')
    }
  })
})

// 3.13.3: the PR 7 review section, R1–R20, each fixed and naming its test.
describe('security remediation ledger 2: the PR 7 review', () => {
  const doc2 = readFileSync(path.join(__dirname, '../../docs/plans/security-remediation-2.md'), 'utf8')
  const rowsR = doc2.slice(doc2.indexOf('## The PR 7 review')).split('\n').filter((l) => /^\| R\d+ \|/.test(l)).map((l) => l.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim()))
  it('lists R1–R20 once each, fixed in 3.13.3, each with its test', () => {
    expect(rowsR.map((r) => r[0])).toEqual(Array.from({ length: 20 }, (_, i) => `R${i + 1}`))
    for (const r of rowsR) {
      expect(r[3], r[0]).toBe('Fixed in 3.13.3')
      expect(r[4].length, r[0]).toBeGreaterThan(5)
    }
  })
})

// 3.13.4: the PR 8 review section, Q1–Q11.
describe('security remediation ledger 2: the PR 8 review', () => {
  const doc2 = readFileSync(path.join(__dirname, '../../docs/plans/security-remediation-2.md'), 'utf8')
  const rowsQ = doc2.slice(doc2.indexOf('## The PR 8 review')).split('\n').filter((l) => /^\| Q\d+ \|/.test(l)).map((l) => l.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim()))
  it('lists Q1–Q11 once each; Q1–Q10 fixed in 3.13.4 with a test, Q11 answered', () => {
    expect(rowsQ.map((r) => r[0])).toEqual(Array.from({ length: 11 }, (_, i) => `Q${i + 1}`))
    for (const r of rowsQ.slice(0, 10)) expect(r[2], r[0]).toBe('Fixed in 3.13.4')
    expect(rowsQ[10][2]).toBe('Answered')
  })
})

// 3.13.5: the third ledger (docs/plans/security-remediation-3.md): the
// 2026-12-27 scan (F1–F14) and the PR 9 review (P1–P8). S1–S4 are fixed in
// 3.13.5 with a test; S5 and S6 are open until the next pull request.
describe('security remediation ledger 3', () => {
  const doc3 = readFileSync(path.join(__dirname, '../../docs/plans/security-remediation-3.md'), 'utf8')
  const rows = (prefix: string) => doc3.split('\n').filter((l) => new RegExp(`^\\| ${prefix}\\d+ \\|`).test(l)).map((l) => l.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim()))
  it('lists F1–F14 once each; S1–S4 fixed in 3.13.5 with a test, S5/S6 open', () => {
    const f = rows('F')
    expect(f.map((r) => r[0])).toEqual(Array.from({ length: 14 }, (_, i) => `F${i + 1}`))
    for (const r of f) {
      if (['S1', 'S2', 'S3', 'S4'].includes(r[3])) { expect(r[4], r[0]).toBe('Fixed in 3.13.5'); expect(r[5].length, r[0]).toBeGreaterThan(5) }
      else expect(r[4], r[0]).toBe(`Open (${r[3]})`)
    }
  })
  it('lists P1–P8 once each; each fixed in 3.13.5 with a test, or open', () => {
    const p = rows('P')
    expect(p.map((r) => r[0])).toEqual(Array.from({ length: 8 }, (_, i) => `P${i + 1}`))
    for (const r of p) expect(r[3] === 'Fixed in 3.13.5' ? r[4].length > 5 : /^Open \(S[56]\)$/.test(r[3]), r[0]).toBe(true)
  })
})
