import { app, safeStorage } from 'electron'
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync
} from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Account, AccountInput } from '@shared/types'
import { sealSecret, unlockSecrets, type SealedSecret, type SecretCipher } from './secretVault'

interface StoredAccount extends Account {
  /** base64 of safeStorage-encrypted secret, or plain text when encryption is unavailable */
  secret: string
  encrypted: boolean
}

interface StoreShape {
  version: 1
  accounts: StoredAccount[]
}

const EMPTY: StoreShape = { version: 1, accounts: [] }

function configDir(): string {
  const dir = app.getPath('userData')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

function configPath(): string {
  return join(configDir(), 'accounts.json')
}

function read(): StoreShape {
  const file = configPath()
  if (!existsSync(file)) return { ...EMPTY, accounts: [] }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as StoreShape
    if (!parsed || !Array.isArray(parsed.accounts)) return { ...EMPTY, accounts: [] }
    return parsed
  } catch {
    return { ...EMPTY, accounts: [] }
  }
}

function write(data: StoreShape): void {
  const file = configPath()
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, file)
}

const cipher: SecretCipher = {
  available: () => safeStorage.isAsyncEncryptionAvailable(),
  encrypt: (plain) => safeStorage.encryptStringAsync(plain),
  decrypt: (data) => safeStorage.decryptStringAsync(data),
  // gone in Electron 46; until then it reads anything the async API cannot
  legacyDecrypt:
    typeof safeStorage.decryptString === 'function'
      ? (data) => safeStorage.decryptString(data)
      : undefined
}

/** Plain secrets by account id, filled once by unlockAccountSecrets after the app is ready. */
let secrets = new Map<string, string>()
let secureStorage = false

/**
 * A copy of accounts.json from before secrets were re-sealed, in case one will not open again.
 * It holds secrets too, so it lives only until the next start opens every secret, or until a
 * connection is changed or deleted, which would leave an old secret behind in it.
 */
function backupPath(): string {
  return join(configDir(), 'accounts.before-reseal.json')
}

function backupBeforeRewrite(): void {
  try {
    copyFileSync(configPath(), backupPath(), constants.COPYFILE_EXCL)
    chmodSync(backupPath(), 0o600)
  } catch {
    /* already there from an earlier run */
  }
}

function dropBackup(): void {
  rmSync(backupPath(), { force: true })
}

/**
 * Decrypt every stored secret into memory. Runs once at startup, before any IPC handler,
 * because safeStorage's async API is only usable after the app is ready. Secrets only the
 * legacy API could read are written back sealed with the async one.
 */
export async function unlockAccountSecrets(): Promise<void> {
  // safeStorage counts as "available" on Linux even when it fell back to the basic_text
  // backend, which encrypts with a hard-coded key: report that as unprotected so the UI warns
  const available = await safeStorage.isAsyncEncryptionAvailable()
  secureStorage =
    available &&
    !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')

  const out = await unlockSecrets(read().accounts, cipher)
  secrets = out.secrets
  if (out.unreadable.length > 0) {
    console.warn(`Could not decrypt the secret key of ${out.unreadable.length} connection(s)`)
  }
  if (out.rewritten.size === 0) {
    // every secret opened as stored, re-sealed ones included: the copy is no longer needed
    if (out.unreadable.length === 0) dropBackup()
    return
  }

  backupBeforeRewrite()
  const data = read()
  data.accounts = data.accounts.map((a) => {
    const sealed = out.rewritten.get(a.id)
    return sealed ? { ...a, ...sealed } : a
  })
  write(data)
}

function strip(a: StoredAccount): Account {
  const { secret: _secret, encrypted: _encrypted, ...rest } = a
  return rest
}

export function listAccounts(): Account[] {
  return read().accounts.map(strip)
}

export function getAccount(id: string): Account | undefined {
  const found = read().accounts.find((a) => a.id === id)
  return found ? strip(found) : undefined
}

export function getCredentials(id: string): { accessKeyId: string; secretAccessKey: string } | undefined {
  const found = read().accounts.find((a) => a.id === id)
  if (!found) return undefined
  return { accessKeyId: found.accessKeyId, secretAccessKey: secrets.get(id) ?? '' }
}

export async function saveAccount(input: AccountInput): Promise<Account> {
  // secrets pasted from files or web consoles often carry stray whitespace,
  // which breaks request signing with a misleading SignatureDoesNotMatch
  const newSecret = input.secretAccessKey ? input.secretAccessKey.trim() : undefined
  // sealed before reading the file, so the read-modify-write below has no await in it
  const sealed = newSecret !== undefined ? await sealSecret(newSecret, cipher) : undefined

  const data = read()
  const now = Date.now()
  const id = input.id ?? randomUUID()
  const existing = data.accounts.find((a) => a.id === id)

  let secretFields: SealedSecret
  if (sealed) secretFields = sealed
  else if (existing) secretFields = { secret: existing.secret, encrypted: existing.encrypted }
  else secretFields = { secret: '', encrypted: false }

  const account: StoredAccount = {
    id,
    name: input.name.trim() || 'Unnamed connection',
    provider: input.provider,
    endpoint: input.endpoint.trim(),
    region: input.region.trim() || 'us-east-1',
    accessKeyId: input.accessKeyId.trim(),
    forcePathStyle: !!input.forcePathStyle,
    allowInsecureTls: !!input.allowInsecureTls,
    createdAt: existing?.createdAt ?? now,
    ...secretFields
  }

  data.accounts = existing
    ? data.accounts.map((a) => (a.id === id ? account : a))
    : [...data.accounts, account]

  write(data)
  dropBackup()
  if (newSecret !== undefined) secrets.set(id, newSecret)
  else if (!existing) secrets.set(id, '')
  return strip(account)
}

export function deleteAccount(id: string): void {
  const data = read()
  data.accounts = data.accounts.filter((a) => a.id !== id)
  write(data)
  dropBackup()
  secrets.delete(id)
}

export function encryptionAvailable(): boolean {
  return secureStorage
}
