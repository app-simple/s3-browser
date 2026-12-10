import type { ServerInput, ServerProtocol } from './types'

export const DEFAULT_PORTS: Record<ServerProtocol, number> = {
  ftp: 21,
  ftps: 21,
  'ftps-implicit': 990,
  sftp: 22
}

type Endpoint = Pick<ServerInput, 'protocol' | 'host' | 'port' | 'username' | 'keyFile' | 'allowInsecureTls'>

/**
 * Which stored secrets may go with changed settings. A password belongs to one account on one
 * server, so it is only reused while protocol, host, port and user stay the same and the
 * certificate check is not newly switched off; a passphrase belongs to one key file.
 */
export function reusableSecrets(before: Endpoint, after: Endpoint): { password: boolean; keyPassphrase: boolean } {
  const port = (e: Endpoint): number => (e.port > 0 ? e.port : DEFAULT_PORTS[e.protocol])
  const password =
    before.protocol === after.protocol &&
    before.host.trim() === after.host.trim() &&
    port(before) === port(after) &&
    before.username.trim() === after.username.trim() &&
    (!after.allowInsecureTls || !!before.allowInsecureTls)
  return { password, keyPassphrase: (before.keyFile ?? '') === (after.keyFile ?? '') }
}
