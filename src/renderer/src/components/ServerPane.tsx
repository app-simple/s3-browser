import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { RemoteEntry, RemoteRef, ServerConnection } from '@shared/types'
import { filterEntries } from '@shared/listing'
import RemoteTable from './RemoteTable'
import { PlusIcon, RefreshIcon, RemoteIcon, XIcon } from './Icons'

/** Drag data type for rows dragged from the server pane onto the bucket. */
export const REMOTE_DRAG_TYPE = 'application/x-s3b-remote'

export interface RemoteDrag {
  serverId: string
  refs: RemoteRef[]
}

interface Props {
  servers: ServerConnection[]
  serverId: string | null
  onPickServer: (id: string) => void
  onClose: () => void
  /** a bucket is open on the left */
  canImport: boolean
  onImport: (serverId: string, refs: RemoteRef[]) => void
  onAddServer: () => void
  /** files of an import are being counted on the server */
  counting: boolean
  onCancelCount: () => void
}

type Status = 'loading' | 'ok' | 'error'

const toRef = (e: RemoteEntry): RemoteRef => ({ path: e.path, type: e.type })

export default function ServerPane(props: Props) {
  const { servers, serverId, onPickServer, onClose, onAddServer } = props
  const server = servers.find((s) => s.id === serverId)

  return (
    <section className="pane server-pane">
      {server ? (
        // new settings mean a new connection: start over with them
        <Browser key={JSON.stringify(server)} server={server} {...props} />
      ) : (
        <>
          <div className="topbar">
            <span className="pane-title">Open a server</span>
            <span className="spacer" />
            <button className="ghost" title="Close" onClick={onClose}>
              <XIcon />
            </button>
          </div>
          <div className="content">
            <div className="server-picker">
              {servers.map((s) => (
                <button key={s.id} className="server-choice" onClick={() => onPickServer(s.id)}>
                  <RemoteIcon />
                  <span className="name">{s.name}</span>
                  <span className="where">{s.host}</span>
                </button>
              ))}
              <button className="server-choice" onClick={onAddServer}>
                <PlusIcon />
                <span className="name">New server…</span>
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  )
}

function Browser({
  server,
  onClose,
  canImport,
  onImport,
  counting,
  onCancelCount
}: Props & { server: ServerConnection }) {
  const [path, setPath] = useState<string | null>(null)
  const [entries, setEntries] = useState<RemoteEntry[]>([])
  const [status, setStatus] = useState<Status>('loading')
  const [error, setError] = useState<string | null>(null)
  const [slow, setSlow] = useState(false)
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // bumped per listing, so a late answer for a folder left behind is dropped
  const gen = useRef(0)

  /**
   * List a folder (none: the start folder). A link is tried as a folder; if that fails it is a
   * file, and the current folder stays as it was.
   */
  const load = useCallback(
    async (target?: string, asLink = false): Promise<void> => {
      const mine = ++gen.current
      setStatus('loading')
      setSlow(false)
      const timer = setTimeout(() => mine === gen.current && setSlow(true), 1000)
      try {
        let result = await window.api.remote.list(server.id, target)
        if (mine !== gen.current) return
        if (result.status === 'unknownHostKey') {
          const trusted = await window.api.dialog.confirm(
            'Trust this server?',
            `${server.host} identifies itself with this host key:\n\n${result.fingerprint}\n\n` +
              'Compare it with the fingerprint from the server’s administrator or hosting panel. ' +
              'Once trusted, the app refuses to connect if the key ever changes.',
            'Trust'
          )
          if (!trusted) throw new Error('Not connected: the host key was not trusted.')
          await window.api.servers.trustHostKey(server.id, result.fingerprint)
          result = await window.api.remote.list(server.id, target)
          if (mine !== gen.current) return
        }
        if (result.status === 'changedHostKey') {
          throw new Error(
            `The server's host key has changed. Trusted: ${result.expected} — presented now: ` +
              `${result.fingerprint}. This can mean someone is intercepting the connection. If you ` +
              'know the key was replaced, use Edit server → Reset host key.'
          )
        }
        if (result.status !== 'ok') throw new Error('Not connected: the host key was not trusted.')
        setPath(result.path)
        setEntries(result.entries)
        setSelected(new Set())
        setFilter('')
        setError(null)
        setStatus('ok')
      } catch (err) {
        if (mine !== gen.current) return
        if (asLink) {
          // not a folder after all: stay where we are
          setStatus('ok')
          return
        }
        setError(err instanceof Error ? err.message : String(err))
        setStatus('error')
      } finally {
        clearTimeout(timer)
        if (mine === gen.current) setSlow(false)
      }
    },
    [server.id, server.host]
  )

  // one connection stays free for browsing while the pane shows this server
  useEffect(() => {
    window.api.remote.setBrowsing(server.id, true).catch(() => undefined)
    void load(server.startPath || undefined)
    return () => {
      gen.current++
      // the server may have been deleted meanwhile
      window.api.remote.setBrowsing(server.id, false).catch(() => undefined)
    }
  }, [server.id, server.startPath, load])

  const visible = useMemo(() => filterEntries(entries, filter), [entries, filter])
  const visibleSet = useMemo(() => new Set(visible.map((e) => e.path)), [visible])
  // only what can be seen counts as selected, as in the bucket pane
  const selectedEntries = visible.filter((e) => selected.has(e.path) && visibleSet.has(e.path))

  const crumbs = useMemo(() => {
    const parts = (path ?? '').split('/').filter(Boolean)
    return parts.map((label, i) => ({
      label,
      path: `/${parts.slice(0, i + 1).join('/')}`
    }))
  }, [path])

  // the pane is half a window wide: deep paths show "…" for the folders above the parent
  const shownCrumbs =
    crumbs.length > 2
      ? [{ label: '…', path: crumbs[crumbs.length - 3].path }, ...crumbs.slice(-2)]
      : crumbs

  function toggle(p: string): void {
    setSelected((s) => {
      const next = new Set(s)
      if (next.has(p)) next.delete(p)
      else next.add(p)
      return next
    })
  }

  function toggleAll(paths: string[]): void {
    setSelected((s) => (paths.length > 0 && paths.every((p) => s.has(p)) ? new Set() : new Set(paths)))
  }

  function dragStart(entry: RemoteEntry, e: React.DragEvent): void {
    // dragging a selected row takes the whole selection along, otherwise just that row
    const refs = selected.has(entry.path) ? selectedEntries.map(toRef) : [toRef(entry)]
    const data: RemoteDrag = { serverId: server.id, refs }
    e.dataTransfer.setData(REMOTE_DRAG_TYPE, JSON.stringify(data))
    e.dataTransfer.effectAllowed = 'copy'
  }

  const dot = status === 'ok' ? 'ok' : status === 'error' ? 'error' : 'busy'

  return (
    <>
      <div className="topbar">
        <span
          className={`status-dot ${dot}`}
          title={status === 'ok' ? 'Connected' : status === 'error' ? 'Error' : 'Connecting'}
        />
        <div className="crumbs">
          <span
            className={`crumb ${crumbs.length === 0 ? 'current' : ''}`}
            title={`${server.username ? `${server.username}@` : ''}${server.host}`}
            onClick={() => crumbs.length > 0 && void load('/')}
          >
            {server.name}
          </span>
          {shownCrumbs.map((c, i) => (
            <span key={c.path} style={{ display: 'contents' }}>
              <span className="sep">/</span>
              <span
                className={`crumb ${i === shownCrumbs.length - 1 ? 'current' : ''}`}
                title={c.path}
                onClick={() => i !== shownCrumbs.length - 1 && void load(c.path)}
              >
                {c.label}
              </span>
            </span>
          ))}
        </div>
        <span className="spacer" />
        {status !== 'error' && path !== null && (
          <input
            value={filter}
            placeholder="Filter…"
            onChange={(e) => setFilter(e.target.value)}
            style={{ maxWidth: 160 }}
          />
        )}
        <button className="ghost" title="Close server" onClick={onClose}>
          <XIcon />
        </button>
      </div>

      <div className="toolbar">
        {counting ? (
          <>
            <button disabled>
              <span className="spinner" /> Counting files on server…
            </button>
            <button onClick={onCancelCount}>Cancel</button>
          </>
        ) : (
          <button
            className="primary"
            disabled={!canImport || selectedEntries.length === 0}
            title={
              canImport
                ? 'Import the selection into the open bucket folder'
                : 'Open a bucket on the left first'
            }
            onClick={() => onImport(server.id, selectedEntries.map(toRef))}
          >
            → To bucket
          </button>
        )}
        <span className="spacer" />
        {selectedEntries.length > 0 && (
          <span className="toolbar-note">{selectedEntries.length} selected</span>
        )}
        <button className="ghost" title="Refresh" onClick={() => void load(path ?? undefined)}>
          {status === 'loading' ? <span className="spinner" /> : <RefreshIcon />}
        </button>
      </div>

      {error && (
        <div className="banner error">
          <span style={{ flex: 1 }}>{error}</span>
          <button onClick={() => void load(path ?? (server.startPath || undefined))}>Retry</button>
        </div>
      )}

      <div className="content">
        {slow && (
          <div className="list-note">
            <span className="spinner" /> Waiting for a connection — running imports from this server may be
            using them…
          </div>
        )}
        {path !== null && (
          <>
            <RemoteTable
              entries={visible}
              selected={selected}
              onToggle={toggle}
              onToggleAll={toggleAll}
              onOpen={(e) => void load(e.path, e.type === 'link')}
              onDragStart={dragStart}
            />
            {entries.length === 0 && status === 'ok' && (
              <div className="list-note">This folder is empty.</div>
            )}
            {entries.length > 0 && visible.length === 0 && (
              <div className="list-note">Nothing in this folder has “{filter.trim()}” in its name.</div>
            )}
          </>
        )}
      </div>
    </>
  )
}
