import { describe, expect, it } from 'vitest'
import { hostKeyArg, serverInput } from './remoteArgs'

const keyFile = process.platform === 'win32' ? 'C:\\keys\\id_ed25519' : '/keys/id_ed25519'
const fp = `SHA256:${'A'.repeat(43)}`

const valid = {
  id: 'a1b2-c3',
  name: 'Web',
  protocol: 'sftp',
  host: 'example.com',
  port: 22,
  username: 'me',
  auth: 'key',
  keyFile,
  startPath: '/var/www',
  keyPassphrase: 'kp',
  hostKey: fp
}

describe('serverInput', () => {
  it('rebuilds a well-formed input field by field', () => {
    expect(serverInput({ ...valid, extra: 'dropped' })).toEqual(valid)
  })

  it('accepts null as "reset the host key"', () => {
    expect(serverInput({ ...valid, hostKey: null }).hostKey).toBeNull()
  })

  it.each([
    ['an unknown protocol', { protocol: 'smb' }],
    ['a port above 65535', { port: 70000 }],
    ['a fractional port', { port: 21.5 }],
    ['an empty host', { host: ' ' }],
    ['key login over FTP', { protocol: 'ftp', auth: 'key' }],
    ['a relative key file', { keyFile: 'id_rsa' }],
    ['a network share key file', { keyFile: '//fileserver/share/id_rsa' }],
    ['a Windows network share key file', { keyFile: '\\\\fileserver\\share\\id_rsa' }],
    ['a Windows device path key file', { keyFile: '\\\\?\\C:\\id_rsa' }],
    ['a relative start folder', { startPath: 'www' }],
    ['an unknown encoding', { encoding: 'cp1252' }],
    ['a malformed host key', { hostKey: 'MD5:aa:bb' }],
    ['a malformed id', { id: '../x' }]
  ])('rejects %s', (_label, change) => {
    expect(() => serverInput({ ...valid, ...change })).toThrow('Invalid server settings')
  })
})

describe('hostKeyArg', () => {
  it('accepts an OpenSSH SHA256 fingerprint and nothing else', () => {
    expect(hostKeyArg(fp)).toBe(fp)
    expect(() => hostKeyArg('SHA256:short')).toThrow()
    expect(() => hostKeyArg(42)).toThrow()
  })
})
