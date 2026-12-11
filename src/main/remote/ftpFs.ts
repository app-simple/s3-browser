import { PassThrough, type Readable, type Writable } from 'node:stream'
import { Client, FileType, type FileInfo } from 'basic-ftp'
import type { RemoteEntry } from '@shared/types'
import { ConnectionLimitError, isPlainName, joinRemote, type RemoteFs } from './types'

export interface FtpConfig {
  host: string
  port: number
  user: string
  password: string
  /** true: explicit FTPS (AUTH TLS); 'implicit': TLS from the first byte */
  secure: false | true | 'implicit'
  allowInsecureTls: boolean
  encoding: 'utf8' | 'latin1'
}

const CONNECT_TIMEOUT_MS = 20_000
/** basic-ftp applies it to the control and the data connection: a transfer that stalls fails */
const IDLE_TIMEOUT_MS = 60_000

export function entriesFromFtp(dir: string, list: FileInfo[]): RemoteEntry[] {
  return list
    .filter((f) => isPlainName(f.name))
    .map((f) => {
      const type = f.type === FileType.Directory ? 'folder' : f.type === FileType.SymbolicLink ? 'link' : 'file'
      return {
        name: f.name,
        path: joinRemote(dir, f.name),
        type,
        size: type === 'file' ? f.size : 0,
        ...(f.modifiedAt ? { modified: f.modifiedAt.toISOString() } : {})
      }
    })
}

/** Servers say "no more connections" with 421 or in their own words, sometimes as a 530. */
export function isConnectionLimit(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if ((err as { code?: unknown }).code === 421) return true
  // "too many connections" (vsftpd, Pure-FTPd, FileZilla), "the maximum number of clients" (ProFTPD)
  return /too many (connections|users|clients)|maximum number of (allowed )?(clients|connections|users)/i.test(err.message)
}

async function connect(cfg: FtpConfig): Promise<Client> {
  const client = new Client(IDLE_TIMEOUT_MS)
  client.ftp.encoding = cfg.encoding
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Could not connect to ${cfg.host} within 20 seconds`)), CONNECT_TIMEOUT_MS)
  })
  try {
    await Promise.race([
      client.access({
        host: cfg.host,
        port: cfg.port,
        user: cfg.user,
        password: cfg.password,
        secure: cfg.secure,
        secureOptions: { rejectUnauthorized: !cfg.allowInsecureTls, servername: cfg.host }
      }),
      timeout
    ])
    return client
  } catch (err) {
    client.close()
    if (isConnectionLimit(err)) throw new ConnectionLimitError((err as Error).message)
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The file's data as a stream that ends only once the download has settled. basic-ftp ends its
 * destination as soon as the data connection is done, but the server confirms the transfer
 * ("226") afterwards on the control connection: whoever reads to the end would otherwise hand the
 * connection on while it is still busy, and basic-ftp closes a client given a second task.
 */
export function downloadStream(download: (dest: Writable) => Promise<unknown>): PassThrough {
  const wire = new PassThrough()
  const out = new PassThrough()
  wire.pipe(out, { end: false })
  const drained = new Promise<void>((resolve) => wire.once('end', resolve))
  // a reader that gives up stops the transfer
  out.once('close', () => {
    if (!wire.readableEnded) wire.destroy()
  })
  download(wire).then(
    async () => {
      await drained
      out.end()
    },
    (err: unknown) => {
      wire.destroy()
      out.destroy(err instanceof Error ? err : new Error(String(err)))
    }
  )
  return out
}

/** One FTP or FTPS connection. It runs one command at a time; the pool hands it to one user. */
export async function openFtp(cfg: FtpConfig): Promise<RemoteFs> {
  const client = await connect(cfg)
  return {
    alive: () => !client.closed,

    async list(path) {
      return entriesFromFtp(path, await client.list(path))
    },

    async stat(path) {
      // a link resolves the way the server sees it: a folder if we can change into it
      const back = await client.pwd()
      try {
        await client.cd(path)
        await client.cd(back)
        return { type: 'folder', size: 0 }
      } catch {
        return { type: 'file', size: await client.size(path) }
      }
    },

    async read(path, signal): Promise<Readable> {
      const aborted = (): Error => Object.assign(new Error('Transfer aborted'), { name: 'AbortError' })
      if (signal.aborted) {
        client.close()
        return new PassThrough().destroy(aborted())
      }
      const stop = (): void => {
        // the connection is mid-transfer: closing it is the only way to stop the server
        client.close()
        out.destroy(aborted())
      }
      const out = downloadStream((dest) =>
        client.downloadTo(dest, path).finally(() => signal.removeEventListener('abort', stop))
      )
      signal.addEventListener('abort', stop, { once: true })
      return out
    },

    async close() {
      client.close()
    }
  }
}
