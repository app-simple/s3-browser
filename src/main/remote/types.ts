import type { Readable } from 'node:stream'
import type { RemoteEntry } from '@shared/types'

/** One connection to an FTP, FTPS or SFTP server, reduced to what browsing and importing need. */
export interface RemoteFs {
  list(path: string): Promise<RemoteEntry[]>
  /** follows links; throws when the path does not exist */
  stat(path: string): Promise<{ type: 'file' | 'folder'; size: number }>
  read(path: string, signal: AbortSignal): Promise<Readable>
  /** false once the server or the network ended the connection; it is then of no further use */
  alive(): boolean
  close(): Promise<void>
}

/** The server refused another connection, e.g. "421 Too many connections". */
export class ConnectionLimitError extends Error {
  constructor(message = 'The server allows no more connections') {
    super(message)
    this.name = 'ConnectionLimitError'
  }
}

/** First contact with an SFTP server whose host key is not trusted yet. */
export class UnknownHostKeyError extends Error {
  constructor(readonly fingerprint: string) {
    super(`The server's host key is not trusted yet (${fingerprint})`)
    this.name = 'UnknownHostKeyError'
  }
}

/** The SFTP server answered with another host key than the trusted one. */
export class HostKeyMismatchError extends Error {
  constructor(
    readonly fingerprint: string,
    readonly expected: string
  ) {
    super(`The server's host key has changed (now ${fingerprint}, trusted ${expected})`)
    this.name = 'HostKeyMismatchError'
  }
}

/**
 * A name a listing may contain: one path segment. Anything else ("..", "a/b", NUL) only comes
 * from a broken or hostile server and could steer paths and bucket keys elsewhere.
 */
export function isPlainName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0')
}

export function joinRemote(dir: string, name: string): string {
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`
}

export function parentRemote(path: string): string {
  const trimmed = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
  const cut = trimmed.lastIndexOf('/')
  return cut <= 0 ? '/' : trimmed.slice(0, cut)
}
