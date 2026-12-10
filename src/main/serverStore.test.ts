import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerInput } from '@shared/types'
import type { SecretCipher } from './secretVault'
import { createServerStore } from './serverStore'

/** "enc:" + text stands for ciphertext; the plain text never shows up as is. */
const cipher = (available = true): SecretCipher => ({
  available: async () => available,
  encrypt: async (plain) => Buffer.from(`enc:${Buffer.from(plain).toString('hex')}`),
  decrypt: async (data) => {
    const text = data.toString()
    if (!text.startsWith('enc:')) throw new Error('cannot decrypt')
    return { result: Buffer.from(text.slice(4), 'hex').toString(), shouldReEncrypt: false }
  }
})

const dir = (): string => mkdtempSync(join(tmpdir(), 'servers-'))

const input = (over: Partial<ServerInput> = {}): ServerInput => ({
  name: 'Web',
  protocol: 'sftp',
  host: 'example.com',
  port: 22,
  username: 'me',
  auth: 'password',
  password: 'pw-secret',
  ...over
})

describe('server store', () => {
  it('saves a server and never writes the password in plain text when encryption is available', async () => {
    const d = dir()
    const store = createServerStore(d, cipher())
    const saved = await store.save(input())
    expect(readFileSync(join(d, 'servers.json'), 'utf8')).not.toContain('pw-secret')
    expect(store.secrets(saved.id).password).toBe('pw-secret')
    expect(saved).toMatchObject({ name: 'Web', host: 'example.com', hasPassword: true, hasPassphrase: false })
  })

  it('keeps the stored password when an edit leaves it empty', async () => {
    const store = createServerStore(dir(), cipher())
    const saved = await store.save(input())
    await store.save(input({ id: saved.id, name: 'Renamed', password: '' }))
    expect(store.secrets(saved.id).password).toBe('pw-secret')
    expect(store.get(saved.id)?.name).toBe('Renamed')
  })

  it.each([
    ['host', { host: 'elsewhere.example' }],
    ['port', { port: 2222 }],
    ['user', { username: 'someone' }],
    ['protocol', { protocol: 'ftps' as const, port: 21 }]
  ])('drops the stored password when the %s changes and no new one is given', async (_, change) => {
    const d = dir()
    const store = createServerStore(d, cipher())
    const saved = await store.save(input())
    const edited = await store.save(input({ id: saved.id, password: '', ...change }))
    expect(edited.hasPassword).toBe(false)
    expect(store.secrets(saved.id).password).toBeUndefined()
    await createServerStore(d, cipher()).unlock()
    const again = createServerStore(d, cipher())
    await again.unlock()
    expect(again.secrets(saved.id).password).toBeUndefined()
  })

  it('drops the stored password when certificate checks are switched off', async () => {
    const store = createServerStore(dir(), cipher())
    const saved = await store.save(input({ protocol: 'ftps', port: 21 }))
    const edited = await store.save(input({ id: saved.id, protocol: 'ftps', port: 21, password: '', allowInsecureTls: true }))
    expect(edited.hasPassword).toBe(false)
  })

  it('drops the stored key passphrase when the key file changes', async () => {
    const store = createServerStore(dir(), cipher())
    const saved = await store.save(input({ auth: 'key', keyFile: '/k/a', keyPassphrase: 'kp-secret' }))
    const edited = await store.save(input({ id: saved.id, auth: 'key', keyFile: '/k/b', password: '' }))
    expect(edited.hasPassphrase).toBe(false)
    expect(store.secrets(saved.id).keyPassphrase).toBeUndefined()
  })

  it('reads secrets back after unlock', async () => {
    const d = dir()
    const saved = await createServerStore(d, cipher()).save(input({ keyPassphrase: 'phrase' }))
    const again = createServerStore(d, cipher())
    expect(again.secrets(saved.id)).toEqual({})
    await again.unlock()
    expect(again.secrets(saved.id)).toEqual({ password: 'pw-secret', keyPassphrase: 'phrase' })
  })

  it('stores plain text with no encryption available, as the S3 connections do', async () => {
    const d = dir()
    const saved = await createServerStore(d, cipher(false)).save(input())
    const again = createServerStore(d, cipher(false))
    await again.unlock()
    expect(again.secrets(saved.id).password).toBe('pw-secret')
  })

  it('sets the host key from a confirmed test and clears it when the input asks for it', async () => {
    const store = createServerStore(dir(), cipher())
    const saved = await store.save(input({ hostKey: 'SHA256:abc' }))
    expect(store.get(saved.id)?.hostKey).toBe('SHA256:abc')
    await store.save(input({ id: saved.id }))
    expect(store.get(saved.id)?.hostKey).toBe('SHA256:abc')
    await store.save(input({ id: saved.id, hostKey: null }))
    expect(store.get(saved.id)?.hostKey).toBeUndefined()
  })

  it('forgets the host key when host or port changes', async () => {
    const store = createServerStore(dir(), cipher())
    const saved = await store.save(input({ hostKey: 'SHA256:abc' }))
    await store.save(input({ id: saved.id, host: 'other.example.com' }))
    expect(store.get(saved.id)?.hostKey).toBeUndefined()
    store.setHostKey(saved.id, 'SHA256:def')
    await store.save(input({ id: saved.id, host: 'other.example.com', port: 2222 }))
    expect(store.get(saved.id)?.hostKey).toBeUndefined()
  })

  it('fills the default port per protocol when 0 is given', async () => {
    const store = createServerStore(dir(), cipher())
    const port = async (protocol: ServerInput['protocol']) =>
      (await store.save(input({ protocol, port: 0 }))).port
    expect(await port('ftp')).toBe(21)
    expect(await port('ftps')).toBe(21)
    expect(await port('ftps-implicit')).toBe(990)
    expect(await port('sftp')).toBe(22)
  })

  it.skipIf(process.platform === 'win32')('writes the file with mode 0600', async () => {
    const d = dir()
    await createServerStore(d, cipher()).save(input())
    expect(statSync(join(d, 'servers.json')).mode & 0o777).toBe(0o600)
  })

  it('does not hand out secrets through list or get', async () => {
    const store = createServerStore(dir(), cipher())
    const saved = await store.save(input({ keyPassphrase: 'kp-secret' }))
    for (const server of [store.get(saved.id), ...store.list()]) {
      expect(JSON.stringify(server)).not.toMatch(/pw-secret|kp-secret|enc:/)
      expect(server).not.toHaveProperty('password')
      expect(server).not.toHaveProperty('keyPassphrase')
    }
  })

  it('forgets a removed server and its secrets', async () => {
    const store = createServerStore(dir(), cipher())
    const saved = await store.save(input())
    store.remove(saved.id)
    expect(store.get(saved.id)).toBeUndefined()
    expect(store.secrets(saved.id)).toEqual({})
  })
})
