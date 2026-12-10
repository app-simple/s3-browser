import { ConnectionLimitError, type RemoteFs } from './types'

export interface Lease {
  fs: RemoteFs
  /** broken: the connection is in an unknown state (e.g. a transfer was cut) and is closed */
  release(broken?: boolean): void
}

export interface Pool {
  acquire(purpose: 'browse' | 'transfer', signal?: AbortSignal): Promise<Lease>
  /** how many transfers may run at once right now */
  transferLimit(): number
  setBrowsing(active: boolean): void
  onChange(listener: () => void): () => void
  /** refuse new requests; idle connections close now, busy ones once released */
  retire(): void
  close(): Promise<void>
}

interface Conn {
  fs: RemoteFs
  busy: number
  idle?: ReturnType<typeof setTimeout>
}

interface Waiter {
  purpose: 'browse' | 'transfer'
  resolve(lease: Lease): void
  reject(err: Error): void
  signal?: AbortSignal
  onAbort?: () => void
}

const abortError = (): Error => Object.assign(new Error('Request aborted'), { name: 'AbortError' })

/** The pool was closed or replaced (e.g. the server was edited); a new one may serve the request. */
export class PoolClosedError extends Error {
  constructor() {
    super('The connection pool is closed')
    this.name = 'PoolClosedError'
  }
}

/** first wait before asking a full server again, doubled up to the maximum */
const FULL_RETRY_MS = 2_000
const FULL_RETRY_MAX_MS = 30_000

/**
 * Connections to one server, shared by browsing and transfers so each counts once against
 * the server's limit. FTP: several connections with one operation each; SFTP: one connection
 * with several. Browsing goes first and, when the server allows more than one slot, keeps one.
 */
export function createPool(opts: {
  open(): Promise<RemoteFs>
  maxConnections: number
  perConnection: number
  idleMs: number
}): Pool {
  const conns: Conn[] = []
  const waiters: Waiter[] = []
  const listeners = new Set<() => void>()
  /** shrinks to what worked once the server refuses a connection */
  let limit = opts.maxConnections
  let opening = 0
  let browsing = false
  let transfers = 0
  let closed = false
  /** set while waiting to ask a server again that was full before anything opened */
  let retry: ReturnType<typeof setTimeout> | undefined
  let retryMs = FULL_RETRY_MS

  const changed = (): void => {
    for (const l of listeners) l()
  }

  function transferLimit(): number {
    const slots = limit * opts.perConnection
    return browsing && slots > 1 ? slots - 1 : slots
  }

  function lease(conn: Conn, purpose: Waiter['purpose']): Lease {
    conn.busy++
    if (conn.idle) clearTimeout(conn.idle)
    conn.idle = undefined
    if (purpose === 'transfer') transfers++
    let released = false
    return {
      fs: conn.fs,
      release(broken = false) {
        if (released) return
        released = true
        conn.busy--
        if (purpose === 'transfer') transfers--
        // one failed request does not doom an SFTP connection others are still using
        const dead = broken && (opts.perConnection === 1 || !conn.fs.alive())
        if (dead || (closed && conn.busy === 0)) drop(conn)
        else if (conn.busy === 0) {
          conn.idle = setTimeout(() => {
            if (conn.busy === 0) drop(conn)
          }, opts.idleMs)
        }
        pump()
      }
    }
  }

  function drop(conn: Conn): void {
    const i = conns.indexOf(conn)
    if (i !== -1) conns.splice(i, 1)
    if (conn.idle) clearTimeout(conn.idle)
    void conn.fs.close().catch(() => undefined)
  }

  function remove(waiter: Waiter): void {
    const i = waiters.indexOf(waiter)
    if (i !== -1) waiters.splice(i, 1)
    if (waiter.onAbort) waiter.signal?.removeEventListener('abort', waiter.onAbort)
  }

  /** browse requests first, otherwise in arrival order */
  function next(): Waiter | undefined {
    return waiters.find((w) => w.purpose === 'browse') ?? waiters.find((w) => transfers < transferLimit())
  }

  function pump(): void {
    if (closed) return
    // a connection the server ended is never handed out again; leases still out just run dry
    for (const c of conns.filter((c) => !c.fs.alive())) drop(c)
    for (;;) {
      const waiter = next()
      if (!waiter) return
      const conn = conns.find((c) => c.busy < opts.perConnection)
      if (conn) {
        remove(waiter)
        waiter.resolve(lease(conn, waiter.purpose))
        continue
      }
      if (conns.length + opening < limit && !retry) grow()
      return
    }
  }

  function grow(): void {
    opening++
    opts.open().then(
      (fs) => {
        opening--
        if (closed) {
          void fs.close().catch(() => undefined)
          return
        }
        retryMs = FULL_RETRY_MS
        const conn: Conn = { fs, busy: 0 }
        conns.push(conn)
        pump()
        // nobody took it after all (a request was cancelled): it idles out like any other
        if (conn.busy === 0 && !conn.idle) {
          conn.idle = setTimeout(() => conn.busy === 0 && drop(conn), opts.idleMs)
        }
      },
      (err: unknown) => {
        opening--
        if (closed) return
        const error = err instanceof Error ? err : new Error(String(err))
        if (conns.length + opening > 0) {
          // the connections that did open are all this server gives us; asking again after
          // every finished file would only pile up refused logins
          limit = conns.length + opening
          changed()
          pump()
          return
        }
        if (error instanceof ConnectionLimitError) {
          // full with nothing of ours open: another client (or the pool this one replaced)
          // holds the connections; requests wait and the server is asked again later
          retry = setTimeout(() => {
            retry = undefined
            pump()
          }, retryMs)
          retryMs = Math.min(retryMs * 2, FULL_RETRY_MAX_MS)
          return
        }
        // nothing works: every waiting request fails with the server's answer
        for (const w of [...waiters]) {
          remove(w)
          w.reject(error)
        }
      }
    )
  }

  function rejectWaiters(): void {
    clearTimeout(retry)
    retry = undefined
    for (const w of [...waiters]) {
      remove(w)
      w.reject(new PoolClosedError())
    }
  }

  return {
    acquire(purpose, signal) {
      if (closed) return Promise.reject(new PoolClosedError())
      if (signal?.aborted) return Promise.reject(abortError())
      return new Promise<Lease>((resolve, reject) => {
        const waiter: Waiter = { purpose, resolve, reject, signal }
        if (signal) {
          waiter.onAbort = () => {
            remove(waiter)
            reject(abortError())
          }
          signal.addEventListener('abort', waiter.onAbort, { once: true })
        }
        waiters.push(waiter)
        pump()
      })
    },
    transferLimit,
    setBrowsing(active) {
      if (browsing === active) return
      browsing = active
      changed()
      pump()
    },
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    retire() {
      closed = true
      rejectWaiters()
      for (const c of conns.filter((c) => c.busy === 0)) drop(c)
    },
    async close() {
      closed = true
      rejectWaiters()
      await Promise.all(
        conns.splice(0).map((c) => {
          if (c.idle) clearTimeout(c.idle)
          return c.fs.close().catch(() => undefined)
        })
      )
    }
  }
}
