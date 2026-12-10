import { describe, expect, it } from 'vitest'
import { sealSecret, unlockSecrets, type SecretCipher, type SealedSecret } from './secretVault'

/** "enc:" + text stands for data the current API wrote, "old:" + text for the legacy one. */
function fakeCipher(opts: { available?: boolean; reEncrypt?: string[]; legacy?: boolean } = {}): SecretCipher {
  return {
    available: async () => opts.available ?? true,
    encrypt: async (plain) => Buffer.from(`enc:${plain}`),
    decrypt: async (data) => {
      const text = data.toString()
      if (!text.startsWith('enc:')) throw new Error('Error while decrypting the ciphertext')
      const result = text.slice(4)
      return { result, shouldReEncrypt: (opts.reEncrypt ?? []).includes(result) }
    },
    legacyDecrypt:
      opts.legacy === false
        ? undefined
        : (data) => {
            const text = data.toString()
            if (!text.startsWith('old:')) throw new Error('Error while decrypting the ciphertext')
            return text.slice(4)
          }
  }
}

const sealed = (id: string, raw: string): SealedSecret & { id: string } => ({
  id,
  secret: Buffer.from(raw).toString('base64'),
  encrypted: true
})
const b64 = (raw: string): string => Buffer.from(raw).toString('base64')

describe('unlockSecrets', () => {
  it('reads secrets the current API wrote and leaves them as they are', async () => {
    const out = await unlockSecrets([sealed('a', 'enc:s3cret')], fakeCipher())
    expect(out.secrets.get('a')).toBe('s3cret')
    expect(out.rewritten.size).toBe(0)
  })

  it('passes plain-text secrets through untouched', async () => {
    const out = await unlockSecrets([{ id: 'a', secret: 'plain', encrypted: false }], fakeCipher())
    expect(out.secrets.get('a')).toBe('plain')
    expect(out.rewritten.size).toBe(0)
  })

  it('falls back to the legacy API and re-seals what only it can read', async () => {
    const out = await unlockSecrets([sealed('a', 'old:s3cret')], fakeCipher())
    expect(out.secrets.get('a')).toBe('s3cret')
    expect(out.rewritten.get('a')).toEqual({ secret: b64('enc:s3cret'), encrypted: true })
  })

  it('re-seals a secret when the API asks for it after a key rotation', async () => {
    const out = await unlockSecrets([sealed('a', 'enc:rotated')], fakeCipher({ reEncrypt: ['rotated'] }))
    expect(out.secrets.get('a')).toBe('rotated')
    expect(out.rewritten.get('a')).toEqual({ secret: b64('enc:rotated'), encrypted: true })
  })

  it('never rewrites a secret it cannot read, so a later run can still try', async () => {
    const out = await unlockSecrets([sealed('a', 'garbage'), sealed('b', 'enc:ok')], fakeCipher())
    expect(out.secrets.has('a')).toBe(false)
    expect(out.secrets.get('b')).toBe('ok')
    expect(out.rewritten.size).toBe(0)
    expect(out.unreadable).toEqual(['a'])
  })

  it('reports a legacy secret as unreadable once the legacy API is gone', async () => {
    const out = await unlockSecrets([sealed('a', 'old:s3cret')], fakeCipher({ legacy: false }))
    expect(out.secrets.has('a')).toBe(false)
    expect(out.unreadable).toEqual(['a'])
  })

  it('keeps a readable legacy secret even when re-sealing it fails', async () => {
    const cipher = fakeCipher()
    cipher.encrypt = async () => {
      throw new Error('Keychain locked')
    }
    const out = await unlockSecrets([sealed('a', 'old:s3cret')], cipher)
    expect(out.secrets.get('a')).toBe('s3cret')
    expect(out.rewritten.size).toBe(0)
  })
})

describe('sealSecret', () => {
  it('encrypts when encryption is available', async () => {
    expect(await sealSecret('s3cret', fakeCipher())).toEqual({ secret: b64('enc:s3cret'), encrypted: true })
  })

  it('stores plain text when it is not', async () => {
    expect(await sealSecret('s3cret', fakeCipher({ available: false }))).toEqual({
      secret: 's3cret',
      encrypted: false
    })
  })
})
