import { Readable } from 'node:stream'
import type { RemoteEntry } from '@shared/types'
import { ConnectionLimitError, joinRemote, type RemoteFs } from '../remote/types'

export type FakeTree = Record<string, string | { link: string }>

export interface FakeRemoteOptions {
  /** connections the server accepts at once; more fail with ConnectionLimitError */
  maxConnections?: number
  /** every open fails with this error */
  failOpen?: Error
  /** more open connections than this get a plain error, as a server refusing a login does */
  refuseBeyond?: number
  /** reads wait this long before the data flows */
  readDelayMs?: number
}

/**
 * Stands in for an FTP or SFTP server: a tree of files ("/a/b.txt": "content") and links
 * ("/www": { link: "/public_html" }); folders exist implicitly. Counts connections.
 */
export function fakeRemote(tree: FakeTree, opts: FakeRemoteOptions = {}) {
  const stats = { opened: 0, closed: 0, open: 0, attempts: 0 }
  /** connections the server has dropped: like ssh2, requests on them never get an answer */
  const dropped = new Set<() => void>()

  const isFolder = (path: string): boolean => {
    const base = path === '/' ? '/' : `${path}/`
    return Object.keys(tree).some((k) => k.startsWith(base))
  }

  /** resolve links along the path, as a server does */
  function resolve(path: string, depth = 0): string {
    if (depth > 20) throw new Error(`Too many levels of links: ${path}`)
    for (const [key, value] of Object.entries(tree)) {
      if (typeof value === 'string') continue
      if (path === key || path.startsWith(`${key}/`)) return resolve(value.link + path.slice(key.length), depth + 1)
    }
    return path
  }

  function list(dir: string): RemoteEntry[] {
    const real = resolve(dir)
    if (!isFolder(real)) throw new Error(`No such folder: ${dir}`)
    const base = real === '/' ? '/' : `${real}/`
    const names = new Map<string, RemoteEntry>()
    for (const [key, value] of Object.entries(tree)) {
      if (!key.startsWith(base)) continue
      const name = key.slice(base.length).split('/')[0]
      const direct = key === base + name
      const path = joinRemote(dir, name)
      if (direct) {
        names.set(
          name,
          typeof value === 'string'
            ? { name, path, type: 'file', size: Buffer.byteLength(value) }
            : { name, path, type: 'link', size: 0 }
        )
      }
      else if (!names.has(name)) names.set(name, { name, path, type: 'folder', size: 0 })
    }
    return [...names.values()]
  }

  async function open(): Promise<RemoteFs> {
    stats.attempts++
    if (opts.failOpen) throw opts.failOpen
    if (opts.refuseBeyond !== undefined && stats.open >= opts.refuseBeyond) throw new Error('530 Login refused')
    if (opts.maxConnections !== undefined && stats.open >= opts.maxConnections) {
      throw new ConnectionLimitError('421 Too many connections')
    }
    stats.opened++
    stats.open++
    let closed = false
    let gone = false
    dropped.add(() => (gone = true))
    const hang = (): Promise<never> => new Promise(() => undefined)
    return {
      alive: () => !closed && !gone,
      list: async (path) => (gone ? hang() : list(path)),
      stat: async (path) => {
        const real = resolve(path)
        const value = tree[real]
        if (typeof value === 'string') return { type: 'file', size: Buffer.byteLength(value) }
        if (isFolder(real)) return { type: 'folder', size: 0 }
        throw new Error(`No such file: ${path}`)
      },
      read: async (path, signal) => {
        const value = tree[resolve(path)]
        if (typeof value !== 'string') throw new Error(`No such file: ${path}`)
        if (opts.readDelayMs) await new Promise((r) => setTimeout(r, opts.readDelayMs))
        if (signal.aborted) throw new Error('aborted')
        return Readable.from([Buffer.from(value)])
      },
      close: async () => {
        if (closed) return
        closed = true
        stats.closed++
        stats.open--
      }
    }
  }

  return {
    open,
    /** the server goes away: every open connection dies without the client noticing a request fail */
    dropConnections() {
      for (const drop of dropped) drop()
      dropped.clear()
    },
    get attempts() {
      return stats.attempts
    },
    get opened() {
      return stats.opened
    },
    get closed() {
      return stats.closed
    }
  }
}
