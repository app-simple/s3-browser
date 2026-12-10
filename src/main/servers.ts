import { app } from 'electron'
import { readFileSync } from 'node:fs'
import { cipher } from './electronCipher'
import { createServerStore, type ServerStore } from './serverStore'
import { openFtp } from './remote/ftpFs'
import { openSftp } from './remote/sftpFs'
import { createRemoteRegistry, type RemoteRegistry } from './remote/registry'

let instance: { store: ServerStore; remote: RemoteRegistry } | undefined

/** The saved servers and their connection pools; created on first use, after the app is ready. */
export function servers(): { store: ServerStore; remote: RemoteRegistry } {
  if (!instance) {
    const store = createServerStore(app.getPath('userData'), cipher)
    const remote = createRemoteRegistry({
      getServer: (id) => store.get(id),
      secrets: (id) => store.secrets(id),
      // read on every connection, so a replaced key file is picked up; never sent to the renderer
      readKeyFile: (path) => readFileSync(path),
      openFtp,
      openSftp
    })
    instance = { store, remote }
  }
  return instance
}
