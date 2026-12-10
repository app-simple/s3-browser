import { useMemo, useState } from 'react'
import type { RemoteEntry } from '@shared/types'
import { formatBytes, formatDate } from '@shared/format'
import { FileIcon, FolderIcon, SymlinkIcon } from './Icons'

type SortKey = 'name' | 'size' | 'modified'

interface Props {
  /** the entries to show, already filtered */
  entries: RemoteEntry[]
  /** selected entries by path */
  selected: Set<string>
  onToggle: (path: string) => void
  onToggleAll: (paths: string[]) => void
  onOpen: (entry: RemoteEntry) => void
  /** a row starts being dragged; the pane fills in what is dragged */
  onDragStart: (entry: RemoteEntry, e: React.DragEvent) => void
}

const icon = (e: RemoteEntry): React.ReactNode =>
  e.type === 'folder' ? <FolderIcon /> : e.type === 'link' ? <SymlinkIcon /> : <FileIcon />

export default function RemoteTable({
  entries,
  selected,
  onToggle,
  onToggleAll,
  onOpen,
  onDragStart
}: Props) {
  const [sortKey, setSortKey] = useState<SortKey>('name')
  const [asc, setAsc] = useState(true)

  const visible = useMemo(() => {
    const dir = asc ? 1 : -1
    return [...entries].sort((a, b) => {
      if ((a.type === 'folder') !== (b.type === 'folder')) return a.type === 'folder' ? -1 : 1
      switch (sortKey) {
        case 'size':
          return (a.size - b.size) * dir
        case 'modified':
          return ((a.modified ?? '') > (b.modified ?? '') ? 1 : -1) * dir
        default:
          return a.name.localeCompare(b.name, undefined, { numeric: true }) * dir
      }
    })
  }, [entries, sortKey, asc])

  function sortBy(key: SortKey): void {
    if (key === sortKey) setAsc((v) => !v)
    else {
      setSortKey(key)
      setAsc(true)
    }
  }

  const allPaths = visible.map((e) => e.path)
  const allSelected = allPaths.length > 0 && allPaths.every((p) => selected.has(p))
  const arrow = (key: SortKey): string => (sortKey === key ? (asc ? ' ↑' : ' ↓') : '')

  return (
    <table className="objects">
      <thead>
        <tr>
          <th className="col-check">
            <input
              type="checkbox"
              style={{ width: 'auto' }}
              checked={allSelected}
              onChange={() => onToggleAll(allPaths)}
            />
          </th>
          <th onClick={() => sortBy('name')}>Name{arrow('name')}</th>
          <th className="col-size" onClick={() => sortBy('size')}>
            Size{arrow('size')}
          </th>
          <th className="col-date" onClick={() => sortBy('modified')}>
            Modified{arrow('modified')}
          </th>
        </tr>
      </thead>
      <tbody>
        {visible.map((e) => (
          <tr
            key={e.path}
            className={selected.has(e.path) ? 'selected' : ''}
            draggable
            onDragStart={(ev) => onDragStart(e, ev)}
            onClick={() => onToggle(e.path)}
            onDoubleClick={() => e.type !== 'file' && onOpen(e)}
          >
            <td className="col-check" onClick={(ev) => ev.stopPropagation()}>
              <input
                type="checkbox"
                style={{ width: 'auto' }}
                checked={selected.has(e.path)}
                onChange={() => onToggle(e.path)}
              />
            </td>
            <td className="name-cell" title={e.type === 'link' ? `${e.path} (link)` : e.path}>
              <div className="name-inner">
                {icon(e)}
                <span
                  className={`label ${e.type === 'folder' ? 'folder' : ''}`}
                  onClick={(ev) => {
                    if (e.type !== 'folder') return
                    ev.stopPropagation()
                    onOpen(e)
                  }}
                >
                  {e.name}
                </span>
              </div>
            </td>
            <td className="col-size">{e.type === 'file' ? formatBytes(e.size) : '—'}</td>
            <td className="col-date">{e.modified ? formatDate(e.modified) : '—'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
