import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { checkHostKey, fingerprint, idleGuard } from './sftpFs'
import { HostKeyMismatchError, UnknownHostKeyError } from './types'

describe('fingerprint', () => {
  it('is the OpenSSH SHA256 form: base64 without padding', () => {
    const key = Buffer.from('ssh-ed25519 test key blob')
    const expected = createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
    expect(fingerprint(key)).toBe(`SHA256:${expected}`)
    expect(fingerprint(key)).not.toContain('=')
  })
})

describe('checkHostKey', () => {
  it('asks for trust on first contact', () => {
    const err = checkHostKey(undefined, 'SHA256:new')
    expect(err).toBeInstanceOf(UnknownHostKeyError)
    expect((err as UnknownHostKeyError).fingerprint).toBe('SHA256:new')
  })

  it('refuses a changed key and names both', () => {
    const err = checkHostKey('SHA256:old', 'SHA256:new')
    expect(err).toBeInstanceOf(HostKeyMismatchError)
    expect(err).toMatchObject({ fingerprint: 'SHA256:new', expected: 'SHA256:old' })
  })

  it('accepts the trusted key', () => {
    expect(checkHostKey('SHA256:same', 'SHA256:same')).toBeUndefined()
  })
})

describe('idleGuard', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('fails when the server sends nothing for a minute', async () => {
    vi.useFakeTimers()
    let idle = false
    idleGuard(() => (idle = true))
    await vi.advanceTimersByTimeAsync(61_000)
    expect(idle).toBe(true)
  })

  it('keeps waiting while the upload is the one not reading', async () => {
    vi.useFakeTimers()
    let idle = false
    const guard = idleGuard(() => (idle = true))
    // far more than the guard buffers, and nobody reads: the server is fine, S3 is slow
    for (let i = 0; i < 64; i++) guard.write(Buffer.alloc(64 * 1024))
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(idle).toBe(false)
    guard.destroy()
  })
})
