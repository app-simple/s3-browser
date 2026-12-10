import { useEffect, useState } from 'react'
import type { ServerConnection, ServerInput, ServerProtocol, ServerTestResult } from '@shared/types'
import { DEFAULT_PORTS, reusableSecrets } from '@shared/servers'

interface Props {
  server: ServerConnection | null
  onClose: () => void
  onSaved: (server: ServerConnection) => void
}

const PROTOCOLS: { id: ServerProtocol; label: string }[] = [
  { id: 'sftp', label: 'SFTP (SSH)' },
  { id: 'ftps', label: 'FTPS (explicit TLS)' },
  { id: 'ftps-implicit', label: 'FTPS (implicit TLS)' },
  { id: 'ftp', label: 'FTP (unencrypted)' }
]

const isFtps = (p: ServerProtocol): boolean => p === 'ftps' || p === 'ftps-implicit'

export default function ServerDialog({ server, onClose, onSaved }: Props) {
  const isEdit = !!server
  const [name, setName] = useState(server?.name ?? '')
  const [protocol, setProtocol] = useState<ServerProtocol>(server?.protocol ?? 'sftp')
  const [host, setHost] = useState(server?.host ?? '')
  const [port, setPort] = useState(String(server?.port ?? DEFAULT_PORTS.sftp))
  // a port the user typed stays when the protocol changes; a default one follows it
  const [portTouched, setPortTouched] = useState(!!server && server.port !== DEFAULT_PORTS[server.protocol])
  const [username, setUsername] = useState(server?.username ?? '')
  const [auth, setAuth] = useState<'password' | 'key'>(server?.auth ?? 'password')
  const [password, setPassword] = useState('')
  const [keyFile, setKeyFile] = useState(server?.keyFile ?? '')
  const [keyPassphrase, setKeyPassphrase] = useState('')
  const [startPath, setStartPath] = useState(server?.startPath ?? '')
  const [insecure, setInsecure] = useState(server?.allowInsecureTls ?? false)
  const [encoding, setEncoding] = useState<'utf8' | 'latin1'>(server?.encoding ?? 'utf8')
  // undefined: keep the stored key; null: forget it; a fingerprint: trusted during a test
  const [hostKey, setHostKey] = useState<string | null | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<string | null>(null)
  const [keychain, setKeychain] = useState<boolean | null>(null)

  useEffect(() => {
    window.api.accounts
      .encryptionAvailable()
      .then(setKeychain)
      .catch(() => setKeychain(false))
  }, [])

  function changeProtocol(next: ServerProtocol): void {
    setProtocol(next)
    if (!portTouched) setPort(String(DEFAULT_PORTS[next]))
    if (next !== 'sftp') setAuth('password')
  }

  const portNumber = port.trim() === '' ? 0 : Number(port)
  const portValid = Number.isInteger(portNumber) && portNumber >= 0 && portNumber <= 65535
  const hostValid = host.trim().length > 0 && !/\s/.test(host.trim())
  const startValid = startPath.trim() === '' || startPath.trim().startsWith('/')
  const canSave = hostValid && portValid && startValid && (auth === 'password' || keyFile.length > 0)

  const current = {
    protocol,
    host,
    port: portNumber,
    username,
    keyFile: auth === 'key' ? keyFile : undefined,
    allowInsecureTls: isFtps(protocol) && insecure
  }
  const reuse = server ? reusableSecrets(server, current) : { password: false, keyPassphrase: false }
  const keepsPassword = !!server?.hasPassword && reuse.password
  const keepsPassphrase = !!server?.hasPassphrase && reuse.keyPassphrase
  const trustedKey = hostKey === undefined ? server?.hostKey : (hostKey ?? undefined)

  function buildInput(key: string | null | undefined = hostKey): ServerInput {
    const sftp = protocol === 'sftp'
    return {
      id: server?.id,
      name: name.trim() || host.trim(),
      protocol,
      host: host.trim(),
      port: portNumber,
      username: username.trim(),
      auth: sftp ? auth : 'password',
      ...(sftp && auth === 'key' ? { keyFile } : {}),
      ...(startPath.trim() ? { startPath: startPath.trim() } : {}),
      ...(isFtps(protocol) && insecure ? { allowInsecureTls: true } : {}),
      ...(!sftp ? { encoding } : {}),
      ...(password ? { password } : {}),
      ...(sftp && auth === 'key' && keyPassphrase ? { keyPassphrase } : {}),
      ...(sftp && key !== undefined ? { hostKey: key } : {})
    }
  }

  async function pickKey(): Promise<void> {
    const path = await window.api.servers.pickKeyFile()
    if (path) setKeyFile(path)
  }

  /** Ask about a host key the test ran into; the answer is the key to trust, or null for no. */
  async function askHostKey(result: Exclude<ServerTestResult, { status: 'ok' }>): Promise<string | null> {
    const ok =
      result.status === 'unknownHostKey'
        ? await window.api.dialog.confirm(
            'Trust this server?',
            `${host.trim()} identifies itself with this host key:\n\n${result.fingerprint}\n\n` +
              'Compare it with the fingerprint from the server’s administrator or hosting panel. ' +
              'Once trusted, the app refuses to connect if the key ever changes.',
            'Trust'
          )
        : await window.api.dialog.confirm(
            "The server's host key has changed",
            `Trusted key:\n${result.expected}\n\nKey the server presents now:\n${result.fingerprint}\n\n` +
              'This happens when the server was reinstalled, but it can also mean someone is ' +
              'intercepting the connection. Only trust the new key if you know why it changed.',
            'Trust new key'
          )
    return ok ? result.fingerprint : null
  }

  async function handleTest(): Promise<void> {
    setTestResult(null)
    setError(null)
    setBusy(true)
    try {
      let key = hostKey
      // at most one question per test: a key just trusted is either accepted or the test fails
      for (let asked = false; ; asked = true) {
        const result = await window.api.servers.test(buildInput(key))
        if (result.status === 'ok') {
          setTestResult(result.message)
          return
        }
        const trusted = asked ? null : await askHostKey(result)
        if (!trusted) {
          setError(
            result.status === 'changedHostKey'
              ? 'Not connected: the host key does not match the trusted one.'
              : 'Not connected: the host key was not trusted.'
          )
          return
        }
        key = trusted
        setHostKey(trusted)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleSave(): Promise<void> {
    setError(null)
    setBusy(true)
    try {
      onSaved(await window.api.servers.save(buildInput()))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const secretHint =
    keychain === false ? (
      <div className="hint warn">
        No OS keychain protection is available on this system — the password would be saved in the
        app's config file without strong encryption. On Linux, unlock or install a keyring (GNOME
        Keyring / KWallet) and restart the app.
      </div>
    ) : (
      <div className="hint">Stored encrypted in your OS keychain and never leaves this machine.</div>
    )

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="modal-head">{isEdit ? 'Edit server' : 'New server'}</div>
        <div className="modal-body">
          <div className="field">
            <label>Protocol</label>
            <select value={protocol} onChange={(e) => changeProtocol(e.target.value as ServerProtocol)}>
              {PROTOCOLS.map((p) => (
                <option key={p.id} value={p.id}>{p.label}</option>
              ))}
            </select>
            {protocol === 'ftp' && (
              <div className="hint warn">Password and files travel unencrypted.</div>
            )}
          </div>

          <div className="field">
            <label>Display name</label>
            <input value={name} placeholder={host.trim() || 'Server'} onChange={(e) => setName(e.target.value)} />
          </div>

          <div className="field field-row">
            <div style={{ flex: 3 }}>
              <label>Host</label>
              <input
                value={host}
                spellCheck={false}
                placeholder="ftp.example.com"
                onChange={(e) => setHost(e.target.value)}
              />
            </div>
            <div style={{ flex: 1 }}>
              <label>Port</label>
              <input
                value={port}
                inputMode="numeric"
                onChange={(e) => {
                  setPort(e.target.value)
                  setPortTouched(true)
                }}
              />
            </div>
          </div>
          {!portValid && <div className="hint warn">The port is a number from 1 to 65535.</div>}

          <div className="field">
            <label>User</label>
            <input
              value={username}
              spellCheck={false}
              autoComplete="off"
              placeholder={protocol === 'sftp' ? '' : 'anonymous'}
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>

          {protocol === 'sftp' && (
            <div className="field">
              <label>Sign in with</label>
              <select value={auth} onChange={(e) => setAuth(e.target.value as 'password' | 'key')}>
                <option value="password">Password</option>
                <option value="key">Private key file</option>
              </select>
            </div>
          )}

          {auth === 'password' ? (
            <div className="field">
              <label>Password</label>
              <input
                type="password"
                value={password}
                autoComplete="off"
                placeholder={keepsPassword ? 'unchanged — type to replace' : ''}
                onChange={(e) => setPassword(e.target.value)}
              />
              {server?.hasPassword && !reuse.password && !password && (
                <div className="hint warn">
                  The saved password is only sent to the server and user it was saved for, with
                  the same certificate check — enter it again for these settings.
                </div>
              )}
              {secretHint}
            </div>
          ) : (
            <>
              <div className="field">
                <label>Private key file</label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input value={keyFile} readOnly placeholder="No file chosen" title={keyFile} />
                  <button onClick={() => void pickKey()}>Choose…</button>
                </div>
                <div className="hint">Only the path is saved; the key is read from it when connecting.</div>
              </div>
              <div className="field">
                <label>Key passphrase</label>
                <input
                  type="password"
                  value={keyPassphrase}
                  autoComplete="off"
                  placeholder={keepsPassphrase ? 'unchanged — type to replace' : 'none'}
                  onChange={(e) => setKeyPassphrase(e.target.value)}
                />
                {secretHint}
              </div>
            </>
          )}

          <div className="field">
            <label>Start folder</label>
            <input
              value={startPath}
              spellCheck={false}
              placeholder="/"
              onChange={(e) => setStartPath(e.target.value)}
            />
            {!startValid && <div className="hint warn">The start folder begins with “/”.</div>}
          </div>

          {protocol !== 'sftp' && (
            <div className="field">
              <label>File name encoding</label>
              <select value={encoding} onChange={(e) => setEncoding(e.target.value as 'utf8' | 'latin1')}>
                <option value="utf8">UTF-8</option>
                <option value="latin1">Latin-1 (older servers)</option>
              </select>
              <div className="hint">Pick Latin-1 if names with umlauts or accents look garbled.</div>
            </div>
          )}

          {isFtps(protocol) && (
            <div className="field">
              <label className="checkbox">
                <input type="checkbox" checked={insecure} onChange={(e) => setInsecure(e.target.checked)} />
                Don't verify certificate
              </label>
              {insecure && (
                <div className="hint warn">
                  Disables all certificate checks for this server, not just self-signed ones —
                  anyone on the network path could impersonate it and read the password.
                </div>
              )}
            </div>
          )}

          {protocol === 'sftp' && isEdit && (server?.hostKey || hostKey !== undefined) && (
            <div className="field">
              <label>Host key</label>
              {trustedKey ? (
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <code className="fingerprint" title={trustedKey}>{trustedKey}</code>
                  <button onClick={() => setHostKey(null)} disabled={busy}>Reset host key</button>
                </div>
              ) : (
                <div className="hint">Forgotten on save — the next connection asks about the key again.</div>
              )}
            </div>
          )}

          {error && <div className="banner error" style={{ margin: '0 0 12px' }}>{error}</div>}
          {testResult && <div className="banner info" style={{ margin: '0 0 12px' }}>{testResult}</div>}
        </div>

        <div className="modal-foot">
          <button onClick={onClose} disabled={busy}>Cancel</button>
          <button onClick={() => void handleTest()} disabled={busy || !canSave}>
            {busy ? <span className="spinner" /> : null} Test connection
          </button>
          <button className="primary" onClick={() => void handleSave()} disabled={busy || !canSave}>
            Save
          </button>
        </div>
      </div>
    </div>
  )
}
