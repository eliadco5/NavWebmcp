// The ranker (@navwebmcp/server, src/search/rank.ts): tokenizing, stemming, BM25F ranking with weighted fields,
// matchedOn in weight order, custom stop words, and ties.
import { describe, it, expect } from 'vitest'
import { DEFAULT_STOP_WORDS, buildIndex, rank, stem, tokenize } from '@navwebmcp/server'

describe('tokenize and stem', () => {
  it('splits camelCase, drops stop words, stems', () => {
    expect(tokenize('getCheckinStatus')).toEqual(['checkin', 'status'])
    expect(tokenize('Refunds were cancelled for the guests')).toEqual(['refund', 'were', 'cancel', 'guest'])
    expect(tokenize('issue_refund')).toEqual(['issue', 'refund'])
    expect(stem('booking')).toBe('book')
    expect(stem('checked')).toBe('check')
    expect(stem('billed')).toBe('bill')
    expect(stem('stopped')).toBe('stop')
    expect(stem('entries')).toBe('entry')
    expect(stem('status')).toBe('status')
  })

  it('takes custom stop words', () => {
    expect(tokenize('show the refund', new Set(['refund']))).toEqual(['show', 'the'])
    expect(DEFAULT_STOP_WORDS.has('please')).toBe(true)
  })
})

describe('rank', () => {
  const W = { title: 3, body: 1 } as const
  const docs = [
    { id: 'refund', fields: { title: 'Issue a refund', body: 'Give money back to a guest for a payment.' } },
    { id: 'payments', fields: { title: 'List payments', body: 'Every payment, and whether it was refunded.' } },
    { id: 'book', fields: { title: 'Book a table', body: 'Reserve a slot for a party.' } },
  ]
  const index = buildIndex(docs, W)

  it('ranks a title match above a body match, best first, with matchedOn in weight order', () => {
    const hits = rank(index, 'refund a guest')
    expect(hits.map((h) => h.id)).toEqual(['refund', 'payments'])
    expect(hits[0].matchedOn).toEqual(['title', 'body'])
    expect(hits[1].matchedOn).toEqual(['body'])
    expect(hits[0].score).toBeGreaterThan(hits[1].score)
  })

  it('returns nothing for a query of stop words or no match, and honours limit', () => {
    expect(rank(index, 'please show me')).toEqual([])
    expect(rank(index, 'zebra')).toEqual([])
    expect(rank(index, 'payment', 1)).toHaveLength(1)
  })

  it('breaks ties by id, so results are stable', () => {
    const twins = buildIndex([{ id: 'b', fields: { title: 'same words' } }, { id: 'a', fields: { title: 'same words' } }], W)
    expect(rank(twins, 'same').map((h) => h.id)).toEqual(['a', 'b'])
  })

  it('a heavier field weight moves a document up', () => {
    const heavyBody = buildIndex(docs, { title: 1, body: 10 })
    expect(rank(heavyBody, 'payment')[0].id).toBe('payments')
  })
})
