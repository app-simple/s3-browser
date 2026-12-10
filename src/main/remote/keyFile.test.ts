import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPrivateKey } from './keyFile'

const dir = (): string => mkdtempSync(join(tmpdir(), 'keyfile-'))

describe('readPrivateKey', () => {
  it('reads a key file', () => {
    const path = join(dir(), 'id_ed25519')
    writeFileSync(path, '-----BEGIN OPENSSH PRIVATE KEY-----')
    expect(readPrivateKey(path).toString()).toContain('OPENSSH')
  })

  it('refuses a folder', () => {
    expect(() => readPrivateKey(dir())).toThrow('is not a private key file')
  })

  it('refuses a file far larger than any key', () => {
    const path = join(dir(), 'big')
    writeFileSync(path, Buffer.alloc(65 * 1024))
    expect(() => readPrivateKey(path)).toThrow('is not a private key file')
  })

  it('names a missing file plainly', () => {
    expect(() => readPrivateKey(join(dir(), 'gone'))).toThrow('cannot be read')
  })
})
