/**
 * Encrypting and decrypting the stored secret keys, kept apart from Electron so it can be tested.
 *
 * Electron 45 deprecates the synchronous safeStorage calls (removed in 46). Its async API reads
 * what the old one wrote; should that fail for an entry, the legacy call still reads it while it
 * exists, and the entry is sealed again with the async API so it survives the removal.
 */

/** A secret as accounts.json holds it: base64 ciphertext, or plain text without encryption. */
export interface SealedSecret {
  secret: string
  encrypted: boolean
}

export interface SecretCipher {
  available(): Promise<boolean>
  encrypt(plain: string): Promise<Buffer>
  decrypt(data: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>
  /** the deprecated synchronous decrypt, while Electron still has it */
  legacyDecrypt?: (data: Buffer) => string
}

export interface Unlocked {
  /** plain secrets by account id */
  secrets: Map<string, string>
  /** entries to write back, sealed with the current API */
  rewritten: Map<string, SealedSecret>
  /** ids whose secret could not be read; their stored ciphertext is left alone */
  unreadable: string[]
}

export async function sealSecret(plain: string, cipher: SecretCipher): Promise<SealedSecret> {
  if (!(await cipher.available())) return { secret: plain, encrypted: false }
  return { secret: (await cipher.encrypt(plain)).toString('base64'), encrypted: true }
}

async function open(
  data: Buffer,
  cipher: SecretCipher
): Promise<{ plain: string; reseal: boolean } | undefined> {
  try {
    const { result, shouldReEncrypt } = await cipher.decrypt(data)
    return { plain: result, reseal: shouldReEncrypt }
  } catch {
    if (!cipher.legacyDecrypt) return undefined
    try {
      return { plain: cipher.legacyDecrypt(data), reseal: true }
    } catch {
      return undefined
    }
  }
}

export async function unlockSecrets(
  records: (SealedSecret & { id: string })[],
  cipher: SecretCipher
): Promise<Unlocked> {
  const out: Unlocked = { secrets: new Map(), rewritten: new Map(), unreadable: [] }
  for (const r of records) {
    if (!r.encrypted) {
      out.secrets.set(r.id, r.secret)
      continue
    }
    const opened = await open(Buffer.from(r.secret, 'base64'), cipher)
    if (!opened) {
      out.unreadable.push(r.id)
      continue
    }
    out.secrets.set(r.id, opened.plain)
    if (!opened.reseal) continue
    try {
      out.rewritten.set(r.id, {
        secret: (await cipher.encrypt(opened.plain)).toString('base64'),
        encrypted: true
      })
    } catch {
      // still readable the old way; the next start tries again
    }
  }
  return out
}
