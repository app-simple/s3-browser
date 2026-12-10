import { safeStorage } from 'electron'
import type { SecretCipher } from './secretVault'

/** safeStorage behind the SecretCipher seam, shared by the S3 and the server connections. */
export const cipher: SecretCipher = {
  available: () => safeStorage.isAsyncEncryptionAvailable(),
  encrypt: (plain) => safeStorage.encryptStringAsync(plain),
  decrypt: (data) => safeStorage.decryptStringAsync(data),
  // gone in Electron 46; until then it reads anything the async API cannot
  legacyDecrypt:
    typeof safeStorage.decryptString === 'function'
      ? (data) => safeStorage.decryptString(data)
      : undefined
}
