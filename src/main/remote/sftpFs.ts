import { createHash } from 'node:crypto'
import { Transform, pipeline, type Readable } from 'node:stream'
import { Client, type SFTPWrapper, type Stats } from 'ssh2'
import type { RemoteEntry } from '@shared/types'
import { HostKeyMismatchError, UnknownHostKeyError, joinRemote, type RemoteFs } from './types'

export interface SftpConfig {
  host: string
  port: number
  user: string
  password?: string
  privateKey?: Buffer
  passphrase?: string
  /** the trusted fingerprint; undefined on first contact */
  hostKey?: string
}

const CONNECT_TIMEOUT_MS = 20_000
const IDLE_TIMEOUT_MS = 60_000

/** OpenSSH's form, as `ssh-keygen -lf` prints it: "SHA256:" + base64 without padding. */
export function fingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
}

export function checkHostKey(trusted: string | undefined, seen: string): Error | undefined {
  if (trusted === undefined) return new UnknownHostKeyError(seen)
  if (trusted !== seen) return new HostKeyMismatchError(seen, trusted)
  return undefined
}

/**
 * Fails the stream when the server sends nothing for a minute. Time spent waiting for the upload
 * to take what was already received does not count: a slow uplink is not a stalled server.
 */
export function idleGuard(onIdle: () => void): Transform {
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (): void => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      const backedUp = guard.writableLength > 0 || guard.readableLength >= guard.readableHighWaterMark
      if (backedUp) arm()
      else onIdle()
    }, IDLE_TIMEOUT_MS)
  }
  const guard = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      arm()
      cb(null, chunk)
    },
    flush(cb) {
      clearTimeout(timer)
      cb()
    },
    destroy(err, cb) {
      clearTimeout(timer)
      cb(err)
    }
  })
  arm()
  return guard
}

const call = <T>(fn: (cb: (err: Error | null | undefined, value: T) => void) => void): Promise<T> =>
  new Promise((resolve, reject) => fn((err, value) => (err ? reject(err) : resolve(value))))

function connect(cfg: SftpConfig): Promise<{ conn: Client; sftp: SFTPWrapper }> {
  return new Promise((resolve, reject) => {
    const conn = new Client()
    let refused: Error | undefined
    conn.on('ready', () => {
      conn.sftp((err, sftp) => {
        if (err) {
          conn.end()
          reject(err)
        } else resolve({ conn, sftp })
      })
    })
    conn.on('error', (err) => reject(refused ?? err))
    conn.connect({
      host: cfg.host,
      port: cfg.port,
      username: cfg.user,
      password: cfg.password,
      privateKey: cfg.privateKey,
      passphrase: cfg.passphrase,
      readyTimeout: CONNECT_TIMEOUT_MS,
      keepaliveInterval: 15_000,
      hostVerifier: (key: Buffer) => {
        refused = checkHostKey(cfg.hostKey, fingerprint(key))
        return refused === undefined
      }
    })
  })
}

const typeOf = (attrs: Stats): RemoteEntry['type'] =>
  attrs.isSymbolicLink() ? 'link' : attrs.isDirectory() ? 'folder' : 'file'

/** One SSH connection; SFTP runs several requests over it at once. */
export async function openSftp(cfg: SftpConfig): Promise<RemoteFs> {
  const { conn, sftp } = await connect(cfg)
  // requests on an ended ssh2 connection never get an answer, so they are refused up front
  let open = true
  const pending = new Set<(err: Error) => void>()
  conn.on('close', () => {
    open = false
    // and those still waiting when it ended are failed rather than left hanging
    for (const fail of pending) fail(new Error('The connection to the server was closed'))
    pending.clear()
  })
  const request = <T>(fn: (cb: (err: Error | null | undefined, value: T) => void) => void): Promise<T> => {
    if (!open) return Promise.reject(new Error('The connection to the server was closed'))
    return new Promise<T>((resolve, reject) => {
      pending.add(reject)
      call(fn).then(resolve, reject).finally(() => pending.delete(reject))
    })
  }
  return {
    alive: () => open,

    async list(path) {
      const list = await request<{ filename: string; attrs: Stats }[]>((cb) => sftp.readdir(path, cb))
      return list
        .filter((f) => f.filename !== '.' && f.filename !== '..')
        .map((f) => {
          const type = typeOf(f.attrs)
          return {
            name: f.filename,
            path: joinRemote(path, f.filename),
            type,
            size: type === 'file' ? f.attrs.size : 0,
            ...(f.attrs.mtime ? { modified: new Date(f.attrs.mtime * 1000).toISOString() } : {})
          }
        })
    },

    async stat(path) {
      // stat follows links, unlike the attributes readdir reports
      const attrs = await request<Stats>((cb) => sftp.stat(path, cb))
      return attrs.isDirectory() ? { type: 'folder', size: 0 } : { type: 'file', size: attrs.size }
    },

    async read(path, signal): Promise<Readable> {
      if (!open) throw new Error('The connection to the server was closed')
      const source = sftp.createReadStream(path)
      const guard = idleGuard(() => guard.destroy(new Error('Server stopped sending data')))
      const stop = (): void => {
        guard.destroy(Object.assign(new Error('Transfer aborted'), { name: 'AbortError' }))
      }
      if (signal.aborted) stop()
      else signal.addEventListener('abort', stop, { once: true })
      // pipeline destroys the remote stream too when the guard fails or is aborted
      pipeline(source, guard, () => signal.removeEventListener('abort', stop))
      return guard
    },

    async close() {
      conn.end()
    }
  }
}
