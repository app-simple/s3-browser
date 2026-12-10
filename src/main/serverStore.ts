import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ServerConnection, ServerInput, ServerProtocol } from '@shared/types'
import { sealSecret, unlockSecrets, type SealedSecret, type SecretCipher } from './secretVault'

export const DEFAULT_PORTS: Record<ServerProtocol, number> = {
  ftp: 21,
  ftps: 21,
  'ftps-implicit': 990,
  sftp: 22
}

type Endpoint = Pick<ServerInput, 'protocol' | 'host' | 'port' | 'username' | 'keyFile'>

/**
 * Which stored secrets may go with changed settings. A password belongs to one account on one
 * server, so it is only reused while protocol, host, port and user stay the same; a passphrase
 * belongs to one key file.
 */
export function reusableSecrets(before: Endpoint, after: Endpoint): { password: boolean; keyPassphrase: boolean } {
  const port = (e: Endpoint): number => (e.port > 0 ? e.port : DEFAULT_PORTS[e.protocol])
  const password =
    before.protocol === after.protocol &&
    before.host.trim() === after.host.trim() &&
    port(before) === port(after) &&
    before.username.trim() === after.username.trim()
  return { password, keyPassphrase: (before.keyFile ?? '') === (after.keyFile ?? '') }
}

type ServerFields = Omit<ServerConnection, 'hasPassword' | 'hasPassphrase'>

interface StoredServer extends ServerFields {
  password: SealedSecret | null
  keyPassphrase: SealedSecret | null
}

interface StoreShape {
  version: 1
  servers: StoredServer[]
}

export interface ServerSecrets {
  password?: string
  keyPassphrase?: string
}

/** Saved FTP, FTPS and SFTP servers in <dir>/servers.json; secrets sealed like the S3 ones. */
export function createServerStore(dir: string, cipher: SecretCipher) {
  const file = join(dir, 'servers.json')
  /** plain secrets by server id, filled by unlock() and kept current by save() */
  const secrets = new Map<string, ServerSecrets>()

  function read(): StoreShape {
    if (!existsSync(file)) return { version: 1, servers: [] }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as StoreShape
      return Array.isArray(parsed?.servers) ? parsed : { version: 1, servers: [] }
    } catch {
      return { version: 1, servers: [] }
    }
  }

  function write(data: StoreShape): void {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, file)
  }

  function view(s: StoredServer): ServerConnection {
    const { password, keyPassphrase, ...rest } = s
    return { ...rest, hasPassword: !!password?.secret, hasPassphrase: !!keyPassphrase?.secret }
  }

  return {
    /** decrypt every stored secret; once at startup, after the app is ready */
    async unlock(): Promise<void> {
      const data = read()
      const records = data.servers.flatMap((s) => [
        ...(s.password ? [{ id: `${s.id}:password`, ...s.password }] : []),
        ...(s.keyPassphrase ? [{ id: `${s.id}:passphrase`, ...s.keyPassphrase }] : [])
      ])
      const out = await unlockSecrets(records, cipher)
      secrets.clear()
      for (const s of data.servers) {
        const password = out.secrets.get(`${s.id}:password`)
        const keyPassphrase = out.secrets.get(`${s.id}:passphrase`)
        secrets.set(s.id, {
          ...(password ? { password } : {}),
          ...(keyPassphrase ? { keyPassphrase } : {})
        })
      }
      if (out.unreadable.length > 0) {
        console.warn(`Could not decrypt ${out.unreadable.length} server secret(s)`)
      }
      if (out.rewritten.size === 0) return
      for (const s of data.servers) {
        s.password = out.rewritten.get(`${s.id}:password`) ?? s.password
        s.keyPassphrase = out.rewritten.get(`${s.id}:passphrase`) ?? s.keyPassphrase
      }
      write(data)
    },

    list: (): ServerConnection[] => read().servers.map(view),

    get(id: string): ServerConnection | undefined {
      const found = read().servers.find((s) => s.id === id)
      return found ? view(found) : undefined
    },

    secrets: (id: string): ServerSecrets => ({ ...secrets.get(id) }),

    async save(input: ServerInput): Promise<ServerConnection> {
      // sealed before reading the file, so the read-modify-write below has no await in it
      const password = input.password ? await sealSecret(input.password, cipher) : undefined
      const keyPassphrase = input.keyPassphrase ? await sealSecret(input.keyPassphrase, cipher) : undefined

      const data = read()
      const id = input.id ?? randomUUID()
      const existing = data.servers.find((s) => s.id === id)
      const host = input.host.trim()
      const port = input.port > 0 ? input.port : DEFAULT_PORTS[input.protocol]
      // a key trusted for one address says nothing about another
      const sameAddress = existing && existing.host === host && existing.port === port
      const reuse = existing ? reusableSecrets(existing, input) : { password: false, keyPassphrase: false }
      const hostKey =
        input.hostKey === null ? undefined : (input.hostKey ?? (sameAddress ? existing.hostKey : undefined))

      const server: StoredServer = {
        id,
        name: input.name.trim() || host || 'Unnamed server',
        protocol: input.protocol,
        host,
        port,
        username: input.username.trim(),
        auth: input.auth,
        ...(input.keyFile ? { keyFile: input.keyFile } : {}),
        ...(input.startPath ? { startPath: input.startPath } : {}),
        ...(input.allowInsecureTls ? { allowInsecureTls: true } : {}),
        ...(input.encoding ? { encoding: input.encoding } : {}),
        ...(hostKey ? { hostKey } : {}),
        createdAt: existing?.createdAt ?? Date.now(),
        password: password ?? (reuse.password ? existing?.password : null) ?? null,
        keyPassphrase: keyPassphrase ?? (reuse.keyPassphrase ? existing?.keyPassphrase : null) ?? null
      }
      data.servers = existing ? data.servers.map((s) => (s.id === id ? server : s)) : [...data.servers, server]
      write(data)

      const known = secrets.get(id) ?? {}
      const nextPassword = input.password || (reuse.password ? known.password : undefined)
      const nextPassphrase = input.keyPassphrase || (reuse.keyPassphrase ? known.keyPassphrase : undefined)
      secrets.set(id, {
        ...(nextPassword ? { password: nextPassword } : {}),
        ...(nextPassphrase ? { keyPassphrase: nextPassphrase } : {})
      })
      return view(server)
    },

    remove(id: string): void {
      const data = read()
      data.servers = data.servers.filter((s) => s.id !== id)
      write(data)
      secrets.delete(id)
    },

    setHostKey(id: string, fingerprint: string): void {
      const data = read()
      const found = data.servers.find((s) => s.id === id)
      if (!found) throw new Error('Unknown server')
      found.hostKey = fingerprint
      write(data)
    }
  }
}

export type ServerStore = ReturnType<typeof createServerStore>
