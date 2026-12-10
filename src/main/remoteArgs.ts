import { isAbsolute } from 'node:path'
import type { ServerInput, ServerProtocol } from '@shared/types'

const PROTOCOLS: ServerProtocol[] = ['ftp', 'ftps', 'ftps-implicit', 'sftp']
const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/

function fail(what: string): never {
  throw new Error(`Invalid server settings: ${what}`)
}

const text = (value: unknown, what: string): string => (typeof value === 'string' ? value : fail(what))

function optional<T>(value: unknown, parse: (v: unknown) => T): T | undefined {
  return value === undefined || value === '' ? undefined : parse(value)
}

export function hostKeyArg(value: unknown): string {
  if (typeof value !== 'string' || !FINGERPRINT.test(value)) fail('host key')
  return value
}

/** Rebuild the renderer's server settings field by field; nothing unexpected reaches the store. */
export function serverInput(value: unknown): ServerInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('settings')
  const o = value as Record<string, unknown>
  const protocol = PROTOCOLS.find((p) => p === o.protocol) ?? fail('protocol')
  const host = text(o.host, 'host').trim()
  if (!host || host.length > 255 || /\s/.test(host)) fail('host')
  if (typeof o.port !== 'number' || !Number.isInteger(o.port) || o.port < 0 || o.port > 65535) fail('port')
  if (o.auth !== 'password' && o.auth !== 'key') fail('login')
  if (o.auth === 'key' && protocol !== 'sftp') fail('key login is only for SFTP')

  const id = optional(o.id, (v) => {
    const s = text(v, 'id')
    return /^[A-Za-z0-9-]{1,64}$/.test(s) ? s : fail('id')
  })
  const keyFile = optional(o.keyFile, (v) => {
    const s = text(v, 'key file')
    // a network share or device path would make the main process reach out to another machine
    return isAbsolute(s) && !/^[\\/]{2}/.test(s) && !s.includes('\0') ? s : fail('key file')
  })
  const startPath = optional(o.startPath, (v) => {
    const s = text(v, 'start folder')
    return s.startsWith('/') && !s.includes('\0') && s.length <= 4096 ? s : fail('start folder')
  })
  const encoding = optional(o.encoding, (v) => (v === 'utf8' || v === 'latin1' ? v : fail('encoding')))
  const password = optional(o.password, (v) => text(v, 'password'))
  const keyPassphrase = optional(o.keyPassphrase, (v) => text(v, 'passphrase'))
  const hostKey = o.hostKey === null ? null : optional(o.hostKey, (v) => {
    try {
      return hostKeyArg(v)
    } catch {
      return fail('host key')
    }
  })

  return {
    ...(id ? { id } : {}),
    name: text(o.name ?? '', 'name'),
    protocol,
    host,
    port: o.port,
    username: text(o.username ?? '', 'user name'),
    auth: o.auth,
    ...(keyFile ? { keyFile } : {}),
    ...(startPath ? { startPath } : {}),
    ...(o.allowInsecureTls === true ? { allowInsecureTls: true } : {}),
    ...(encoding ? { encoding } : {}),
    ...(password ? { password } : {}),
    ...(keyPassphrase ? { keyPassphrase } : {}),
    ...(hostKey !== undefined ? { hostKey } : {})
  }
}
