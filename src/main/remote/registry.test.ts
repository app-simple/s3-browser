import { describe, expect, it, vi } from 'vitest'
import type { ServerConnection } from '@shared/types'
import { fakeRemote } from '../testing/fakeRemote'
import { createRemoteRegistry } from './registry'
import { HostKeyMismatchError, UnknownHostKeyError } from './types'
import type { FtpConfig } from './ftpFs'
import type { SftpConfig } from './sftpFs'

const server = (over: Partial<ServerConnection> = {}): ServerConnection => ({
  id: 's1',
  name: 'Web',
  protocol: 'ftp',
  host: 'example.com',
  port: 21,
  username: 'me',
  auth: 'password',
  hasPassword: true,
  hasPassphrase: false,
  createdAt: 0,
  ...over
})

function registry(servers: ServerConnection[], open?: { ftp?: () => Promise<never>; sftp?: () => Promise<never> }) {
  const remote = fakeRemote({ '/home/a.txt': 'a', '/b.txt': 'b' })
  const ftpConfigs: FtpConfig[] = []
  const sftpConfigs: SftpConfig[] = []
  const reg = createRemoteRegistry({
    getServer: (id) => servers.find((s) => s.id === id),
    secrets: () => ({ password: 'pw', keyPassphrase: 'kp' }),
    readKeyFile: (path) => Buffer.from(`key at ${path}`),
    openFtp: async (cfg) => {
      ftpConfigs.push(cfg)
      return open?.ftp ? open.ftp() : remote.open()
    },
    openSftp: async (cfg) => {
      sftpConfigs.push(cfg)
      return open?.sftp ? open.sftp() : remote.open()
    }
  })
  return { reg, remote, ftpConfigs, sftpConfigs }
}

describe('remote registry', () => {
  it('lists the start folder, or the root without one', async () => {
    const { reg } = registry([server({ startPath: '/home' }), server({ id: 's2' })])
    expect(await reg.browse('s1')).toMatchObject({ status: 'ok', path: '/home', entries: [{ name: 'a.txt' }] })
    expect(await reg.browse('s2')).toMatchObject({ status: 'ok', path: '/' })
    expect(await reg.browse('s2', '/home')).toMatchObject({ status: 'ok', path: '/home' })
  })

  it('builds the FTP and SFTP settings from the saved server and its secrets', async () => {
    const { reg, ftpConfigs, sftpConfigs } = registry([
      server({ protocol: 'ftps-implicit', port: 990, allowInsecureTls: true, encoding: 'latin1' }),
      server({ id: 's2', protocol: 'sftp', port: 22, auth: 'key', keyFile: '/k/id', hostKey: 'SHA256:x' })
    ])
    await reg.browse('s1')
    await reg.browse('s2')
    expect(ftpConfigs[0]).toEqual({
      host: 'example.com',
      port: 990,
      user: 'me',
      password: 'pw',
      secure: 'implicit',
      allowInsecureTls: true,
      encoding: 'latin1'
    })
    expect(sftpConfigs[0]).toEqual({
      host: 'example.com',
      port: 22,
      user: 'me',
      privateKey: Buffer.from('key at /k/id'),
      passphrase: 'kp',
      hostKey: 'SHA256:x'
    })
  })

  it('asks about an unknown host key instead of failing', async () => {
    const { reg } = registry([server({ protocol: 'sftp' })], {
      sftp: () => Promise.reject(new UnknownHostKeyError('SHA256:new'))
    })
    expect(await reg.browse('s1')).toEqual({ status: 'unknownHostKey', fingerprint: 'SHA256:new' })
  })

  it('reports a changed host key with both fingerprints', async () => {
    const { reg } = registry([server({ protocol: 'sftp', hostKey: 'SHA256:old' })], {
      sftp: () => Promise.reject(new HostKeyMismatchError('SHA256:new', 'SHA256:old'))
    })
    expect(await reg.browse('s1')).toEqual({
      status: 'changedHostKey',
      fingerprint: 'SHA256:new',
      expected: 'SHA256:old'
    })
  })

  it('starts over with a new pool after invalidate', async () => {
    const { reg, remote } = registry([server()])
    await reg.browse('s1')
    const before = reg.pool('s1')
    reg.invalidate('s1')
    expect(reg.pool('s1')).not.toBe(before)
    await new Promise((r) => setTimeout(r, 0))
    expect(remote.closed).toBe(1)
  })

  it('refuses a pool for a server that no longer exists', () => {
    const { reg } = registry([])
    expect(() => reg.pool('gone')).toThrow('The server connection used by this job no longer exists')
  })

  it('tells listeners which server changed', async () => {
    const { reg } = registry([server()])
    const changed = vi.fn()
    reg.onChange(changed)
    reg.setBrowsing('s1', true)
    expect(changed).toHaveBeenCalledWith('s1')
  })

  it('tests unsaved settings on a connection of their own', async () => {
    const { reg, ftpConfigs, remote } = registry([])
    const result = await reg.test({
      name: 'New',
      protocol: 'ftp',
      host: 'h',
      port: 0,
      username: 'u',
      auth: 'password',
      password: 'secret'
    })
    expect(result).toEqual({ status: 'ok', message: 'Connected — 2 entries in /' })
    expect(ftpConfigs[0]).toMatchObject({ host: 'h', port: 21, password: 'secret' })
    expect(remote.closed).toBe(1)
  })

  it('tests a saved server with its stored password when the field is left empty', async () => {
    const { reg, ftpConfigs } = registry([server()])
    await reg.test({ id: 's1', name: 'Web', protocol: 'ftp', host: 'example.com', port: 21, username: 'me', auth: 'password' })
    expect(ftpConfigs[0].password).toBe('pw')
  })

  it('keeps a stored password for the same server when the port is left at the default', async () => {
    const { reg, ftpConfigs } = registry([server()])
    await reg.test({ id: 's1', name: 'Web', protocol: 'ftp', host: 'example.com', port: 0, username: 'me', auth: 'password' })
    expect(ftpConfigs[0].password).toBe('pw')
  })

  it.each([
    ['host', { host: 'elsewhere.example' }],
    ['port', { port: 2121 }],
    ['user', { username: 'someone' }],
    ['protocol', { protocol: 'ftps' as const }]
  ])('never sends a stored password to a server with another %s', async (_, change) => {
    const { reg, ftpConfigs } = registry([server()])
    const base = { id: 's1', name: 'Web', protocol: 'ftp' as const, host: 'example.com', port: 21, username: 'me' }
    await reg.test({ ...base, auth: 'password', ...change })
    expect(ftpConfigs[0].password).not.toBe('pw')
  })

  it('never sends a stored password over a connection whose certificate is no longer checked', async () => {
    const { reg, ftpConfigs } = registry([server({ protocol: 'ftps' })])
    const base = { id: 's1', name: 'Web', protocol: 'ftps' as const, host: 'example.com', port: 21, username: 'me' }
    await reg.test({ ...base, auth: 'password', allowInsecureTls: true })
    expect(ftpConfigs[0].password).not.toBe('pw')
  })

  it('keeps a stored key passphrase only for the same key file', async () => {
    const saved = server({ protocol: 'sftp', port: 22, auth: 'key', keyFile: '/k/id_ed25519', hasPassphrase: true })
    const base = { id: 's1', name: 'Web', protocol: 'sftp' as const, host: 'example.com', port: 22, username: 'me' }
    const same = registry([saved])
    await same.reg.test({ ...base, auth: 'key', keyFile: '/k/id_ed25519' })
    expect(same.sftpConfigs[0].passphrase).toBe('kp')
    const other = registry([saved])
    await other.reg.test({ ...base, auth: 'key', keyFile: '/k/other' })
    expect(other.sftpConfigs[0].passphrase).toBeUndefined()
  })
})
