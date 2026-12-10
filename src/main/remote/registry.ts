import type { RemoteListResult, ServerConnection, ServerInput, ServerTestResult } from '@shared/types'
import { DEFAULT_PORTS, reusableSecrets, type ServerSecrets } from '../serverStore'
import type { FtpConfig } from './ftpFs'
import { createPool, type Pool } from './pool'
import type { SftpConfig } from './sftpFs'
import { HostKeyMismatchError, UnknownHostKeyError, type RemoteFs } from './types'

export const SERVER_GONE = 'The server connection used by this job no longer exists'

export interface RemoteRegistry {
  /** throws SERVER_GONE when the server was deleted */
  pool(serverId: string): Pool
  browse(serverId: string, path?: string): Promise<RemoteListResult>
  setBrowsing(serverId: string, active: boolean): void
  /** drop the pool after an edit or delete; running transfers finish on the old one */
  invalidate(serverId: string): void
  test(input: ServerInput): Promise<ServerTestResult>
  /** told the server id whenever a pool's limits or browsing change */
  onChange(listener: (serverId: string) => void): () => void
  closeAll(): Promise<void>
}

type Settings = Pick<
  ServerConnection,
  'protocol' | 'host' | 'port' | 'username' | 'auth' | 'keyFile' | 'allowInsecureTls' | 'encoding' | 'hostKey'
>

const hostKeyAnswer = (err: unknown): Exclude<RemoteListResult, { status: 'ok' }> | undefined => {
  if (err instanceof UnknownHostKeyError) return { status: 'unknownHostKey', fingerprint: err.fingerprint }
  if (err instanceof HostKeyMismatchError) {
    return { status: 'changedHostKey', fingerprint: err.fingerprint, expected: err.expected }
  }
  return undefined
}

const entryCount = (n: number): string => (n === 1 ? '1 entry' : `${n} entries`)

export function createRemoteRegistry(deps: {
  getServer(id: string): ServerConnection | undefined
  secrets(id: string): ServerSecrets
  readKeyFile(path: string): Buffer
  openFtp(cfg: FtpConfig): Promise<RemoteFs>
  openSftp(cfg: SftpConfig): Promise<RemoteFs>
}): RemoteRegistry {
  const pools = new Map<string, Pool>()
  const listeners = new Set<(serverId: string) => void>()

  function connect(s: Settings, secrets: ServerSecrets): Promise<RemoteFs> {
    const port = s.port > 0 ? s.port : DEFAULT_PORTS[s.protocol]
    if (s.protocol === 'sftp') {
      const byKey = s.auth === 'key'
      if (byKey && !s.keyFile) throw new Error('No private key file is set for this server')
      return deps.openSftp({
        host: s.host,
        port,
        user: s.username,
        ...(byKey
          ? {
              privateKey: deps.readKeyFile(s.keyFile as string),
              ...(secrets.keyPassphrase ? { passphrase: secrets.keyPassphrase } : {})
            }
          : { password: secrets.password ?? '' }),
        ...(s.hostKey ? { hostKey: s.hostKey } : {})
      })
    }
    return deps.openFtp({
      host: s.host,
      port,
      user: s.username,
      password: secrets.password ?? '',
      secure: s.protocol === 'ftps' ? true : s.protocol === 'ftps-implicit' ? 'implicit' : false,
      allowInsecureTls: !!s.allowInsecureTls,
      encoding: s.encoding ?? 'utf8'
    })
  }

  function pool(serverId: string): Pool {
    const server = deps.getServer(serverId)
    if (!server) throw new Error(SERVER_GONE)
    let found = pools.get(serverId)
    if (found) return found
    const sftp = server.protocol === 'sftp'
    found = createPool({
      // read again on every connection: a host key trusted meanwhile applies at once
      open: async () => {
        const current = deps.getServer(serverId)
        if (!current) throw new Error(SERVER_GONE)
        return connect(current, deps.secrets(serverId))
      },
      maxConnections: sftp ? 1 : 4,
      perConnection: sftp ? 4 : 1,
      idleMs: 60_000
    })
    found.onChange(() => {
      for (const l of listeners) l(serverId)
    })
    pools.set(serverId, found)
    return found
  }

  return {
    pool,

    async browse(serverId, path) {
      const server = deps.getServer(serverId)
      if (!server) throw new Error('This server connection no longer exists')
      const target = path ?? server.startPath ?? '/'
      let lease
      try {
        lease = await pool(serverId).acquire('browse')
      } catch (err) {
        const answer = hostKeyAnswer(err)
        if (answer) return answer
        throw err
      }
      let ok = false
      try {
        const entries = await lease.fs.list(target)
        ok = true
        return { status: 'ok', path: target, entries }
      } finally {
        lease.release(!ok)
      }
    },

    setBrowsing(serverId, active) {
      if (!deps.getServer(serverId)) return
      pool(serverId).setBrowsing(active)
    },

    invalidate(serverId) {
      const old = pools.get(serverId)
      pools.delete(serverId)
      old?.retire()
      for (const l of listeners) l(serverId)
    },

    async test(input) {
      const stored = input.id ? deps.getServer(input.id) : undefined
      // stored secrets only go to the server they were saved for
      const reuse = stored ? reusableSecrets(stored, input) : { password: false, keyPassphrase: false }
      const kept = stored ? deps.secrets(stored.id) : {}
      const settings: Settings = {
        ...input,
        hostKey: input.hostKey === null ? undefined : (input.hostKey ?? stored?.hostKey)
      }
      const secrets: ServerSecrets = {
        password: input.password || (reuse.password ? kept.password : undefined),
        keyPassphrase: input.keyPassphrase || (reuse.keyPassphrase ? kept.keyPassphrase : undefined)
      }
      let fs: RemoteFs
      try {
        fs = await connect(settings, secrets)
      } catch (err) {
        const answer = hostKeyAnswer(err)
        if (answer) return answer
        throw err
      }
      try {
        const path = input.startPath || '/'
        const entries = await fs.list(path)
        return { status: 'ok', message: `Connected — ${entryCount(entries.length)} in ${path}` }
      } finally {
        await fs.close().catch(() => undefined)
      }
    },

    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    async closeAll() {
      const all = [...pools.values()]
      pools.clear()
      await Promise.all(all.map((p) => p.close()))
    }
  }
}
