import { readFileSync, statSync } from 'node:fs'

/** Private keys are a few kilobytes; anything far larger is the wrong file. */
const MAX_KEY_BYTES = 64 * 1024

/** Read a private key file for an SFTP login, refusing folders, devices and oversized files. */
export function readPrivateKey(path: string): Buffer {
  let stat
  try {
    stat = statSync(path)
  } catch {
    throw new Error(`The private key file ${path} cannot be read`)
  }
  if (!stat.isFile() || stat.size > MAX_KEY_BYTES) throw new Error(`${path} is not a private key file`)
  return readFileSync(path)
}
