import { describe, expect, it } from 'vitest'
import { filterEntries, keepVisibleSelection, shouldLoadNextPage } from './listing'
import type { S3Entry } from './types'

const file = (name: string): S3Entry => ({ type: 'file', key: `docs/${name}`, name, size: 1 })
const folder = (name: string): S3Entry => ({ type: 'folder', key: `docs/${name}/`, name, size: 0 })

describe('filterEntries', () => {
  const entries = [folder('Invoices'), file('report-2026.pdf'), file('notes.txt')]

  it('returns every entry for an empty or blank filter', () => {
    expect(filterEntries(entries, '')).toBe(entries)
    expect(filterEntries(entries, '   ')).toBe(entries)
  })

  it('matches names case-insensitively, ignoring surrounding spaces', () => {
    expect(filterEntries(entries, ' REPORT ').map((e) => e.name)).toEqual(['report-2026.pdf'])
    expect(filterEntries(entries, 'inv').map((e) => e.name)).toEqual(['Invoices'])
  })

  it('matches on the name only, not on the folder the entry sits in', () => {
    expect(filterEntries(entries, 'docs')).toEqual([])
  })
})

describe('shouldLoadNextPage', () => {
  const base = { filter: 'report', nextToken: 'tok', loading: false, error: null }

  it('keeps paging while a filter is set and more pages exist', () => {
    expect(shouldLoadNextPage(base)).toBe(true)
  })

  it('stops without a filter, at the last page, while a page loads, or after an error', () => {
    expect(shouldLoadNextPage({ ...base, filter: '  ' })).toBe(false)
    expect(shouldLoadNextPage({ ...base, nextToken: undefined })).toBe(false)
    expect(shouldLoadNextPage({ ...base, loading: true })).toBe(false)
    expect(shouldLoadNextPage({ ...base, error: 'Access Denied' })).toBe(false)
  })
})

describe('keepVisibleSelection', () => {
  const visible = [file('a.txt'), file('b.txt')]

  it('drops selected keys that are no longer shown', () => {
    const selected = new Set(['docs/a.txt', 'docs/hidden.txt'])
    expect([...keepVisibleSelection(selected, visible)]).toEqual(['docs/a.txt'])
  })

  it('returns the same set when everything selected is still shown, so nothing re-renders', () => {
    const selected = new Set(['docs/a.txt', 'docs/b.txt'])
    expect(keepVisibleSelection(selected, visible)).toBe(selected)
    const none = new Set<string>()
    expect(keepVisibleSelection(none, [])).toBe(none)
  })
})
