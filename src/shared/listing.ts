import type { S3Entry } from './types'

/** Entries whose name contains the filter text, ignoring case; a blank filter keeps them all. */
export function filterEntries<T extends { name: string }>(entries: T[], filter: string): T[] {
  const needle = filter.trim().toLowerCase()
  if (!needle) return entries
  return entries.filter((e) => e.name.toLowerCase().includes(needle))
}

/**
 * A filter only sees the pages already listed, so while one is set the rest of the folder is
 * listed page by page. An error stops it, so a failing listing is not retried in a loop.
 */
export function shouldLoadNextPage(state: {
  filter: string
  nextToken: string | undefined
  loading: boolean
  error: string | null
}): boolean {
  return state.filter.trim() !== '' && !!state.nextToken && !state.loading && !state.error
}

/**
 * The selection limited to the entries on screen, so an action never reaches an entry the filter
 * hides. The same set comes back when nothing was dropped, so a state update is a no-op.
 */
export function keepVisibleSelection(selected: Set<string>, visible: S3Entry[]): Set<string> {
  if (selected.size === 0) return selected
  const shown = new Set(visible.map((e) => e.key))
  const kept = new Set([...selected].filter((k) => shown.has(k)))
  return kept.size === selected.size ? selected : kept
}
