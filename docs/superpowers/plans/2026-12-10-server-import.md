# Server-Import Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Neben dem Bucket lässt sich ein FTP-, FTPS- oder SFTP-Server öffnen, durchsuchen und Dateien oder Ordner direkt (ohne Zwischendatei) über die Warteschlange in den Bucket importieren.

**Architecture:** Im Main-Prozess kapselt eine `RemoteFs`-Schnittstelle FTP (`basic-ftp`) und SFTP (`ssh2`). Ein Pool pro Server verteilt Verbindungen an Durchsuchen und Übertragen; eine Registry hält Pools und Konfiguration. Die neue Auftragsart `import` plant Items auf dem Server und streamt jede Datei durch einen Größenwächter in `lib-storage`. Die Warteschlange lernt Gruppen-Limits, damit Imports höchstens 3 von 4 Plätzen und pro Server nur so viele wie Verbindungen belegen. Im Renderer teilt ein Plus-Icon das Fenster; rechts sitzt der Server-Bereich.

**Tech Stack:** Electron 45, TypeScript, React 19, AWS SDK v3, `basic-ftp` 6, `ssh2` 1.17, Vitest 5.

**Spec:** `docs/superpowers/specs/2026-12-10-server-import-design.md`

## Global Constraints

- Warteschlange: weiterhin `MAX_RUNNING = 4`; neu `MAX_GROUPED_RUNNING = 3` für alle gruppierten Aufträge zusammen.
- Pool: FTP/FTPS bis **4** Verbindungen à 1 Vorgang; SFTP **1** Verbindung à **4** Vorgänge. Leerlauf-Schließen nach **60 s**.
- Zeitlimits: Verbindungsaufbau **20 s**, Daten-Leerlauf **60 s**.
- Standard-Ports: FTP und FTPS explizit **21**, FTPS implizit **990**, SFTP **22**.
- Teilgröße beim Upload: `Math.max(8 MiB, Math.ceil(size / 9000))`, `queueSize: 4`, `leavePartsOnError: false`.
- `servers.json` in `userData`, atomar über `.tmp` + `rename`, Modus `0600`. Passwort und Passphrase nur über `secretVault`; der Renderer bekommt sie nie.
- Queue-Dateien enthalten nur die Server-ID, nie Zugangsdaten oder Schlüsselpfade-Inhalte.
- Host-Key-Fingerabdruck im OpenSSH-Format `SHA256:<base64 ohne =>`.
- Neue Runtime-Abhängigkeiten **nur** `basic-ftp` und `ssh2`. Nach dem Hinzufügen in einer sauberen Kopie mit `npx -y npm@10.9.9 ci` prüfen (CI: Node 22 / npm 10).
- Jeder neue IPC-Kanal läuft durch `wrap()` und prüft seine Argumente im Main-Prozess. Server-Pfade: absolute POSIX-Pfade (`/…`), ohne `\0`, höchstens 4096 Zeichen.
- UI-Texte englisch; Code, Kommentare und Commits englisch; Commits ohne Attribution-Zeilen.
- `npm test` läuft in CI auch auf Windows: keine Annahmen über lokale Pfadtrenner in Tests.

## Review Focus

1. **FTP-Server mit Verbindungslimit 1 bei offenem Server-Bereich** — erwartet: Import läuft trotzdem; eine Ordner-Listung wartet bis zur nächsten freien Verbindung, statt zu scheitern. → Test in Task 4 (`shares the only connection between browse and transfer`).
2. **Datei wächst oder schrumpft während des Imports** (Logdatei auf dem Server) — erwartet: Item scheitert mit „File changed during transfer", Upload wird nicht abgeschlossen. → Test in Task 7 (`fails before the upload completes when fewer bytes arrive`, `… more bytes …`).
3. **Gespeicherte Server-Verbindung gelöscht, während ein Import wartet oder nach Neustart fortgesetzt wird** — erwartet: der ganze Auftrag scheitert einmal mit „The server connection used by this job no longer exists". → Test in Task 8.
4. **Ausgewählter Symlink-Ordner (`www -> public_html`) und Symlink-Schleife darin** — erwartet: der ausgewählte Link wird verfolgt, Links darin übersprungen und gezählt; kein Endlos-Durchlauf. → Test in Task 7.
5. **SFTP-Server mit neuem Host-Key** — erwartet: weder Durchsuchen noch ein laufender Import verbinden; der Renderer bekommt beide Fingerabdrücke. → Tests in Task 6 und Task 8.

## Dateistruktur

| Datei | Verantwortung |
|---|---|
| `src/shared/types.ts` | + `ServerProtocol`, `ServerConnection`, `ServerInput`, `RemoteEntry`, `RemoteRef`, `RemoteListResult`, `ServerTestResult`; `JobKind` + `'import'`; `JobRequest` + Import-Variante |
| `src/main/transferQueue.ts` | + Gruppen-Limits bei der Vergabe |
| `src/main/queueService.ts` | reicht `JobRuntime.group` an die Warteschlange durch |
| `src/main/electronCipher.ts` (neu) | das `SecretCipher` über `safeStorage`, aus `store.ts` herausgelöst |
| `src/main/serverStore.ts` (neu) | `servers.json`: Laden, Speichern, Löschen, Host-Key, Secrets entsperren |
| `src/main/remote/types.ts` (neu) | `RemoteFs`, Fehlerklassen, Pfad-Helfer |
| `src/main/remote/pool.ts` (neu) | Verbindungs-Pool mit Browse-Vorrang und Schrumpfen bei Limit |
| `src/main/remote/ftpFs.ts` (neu) | `RemoteFs` über `basic-ftp` |
| `src/main/remote/sftpFs.ts` (neu) | `RemoteFs` über `ssh2`, Host-Key-Prüfung |
| `src/main/remote/registry.ts` (neu) | ein Pool pro Server, Öffnen aus gespeicherter Konfiguration, Durchsuchen |
| `src/main/importJob.ts` (neu) | Planen (`buildImportItems`), Größenwächter, `runImport` |
| `src/main/jobRequest.ts`, `src/main/jobFactory.ts` | Auftragsart `import` |
| `src/main/ipc.ts`, `src/main/index.ts`, `src/preload/index.ts` | Kanäle `servers:*`, `remote:*`; Entsperren beim Start |
| `src/renderer/src/components/ServerDialog.tsx` (neu) | Anlegen/Bearbeiten/Testen einer Server-Verbindung |
| `src/renderer/src/components/ServerPane.tsx` (neu) | rechter Bereich: Auswahl, Verbindung, Brotkrumen, Tabelle, „→ To bucket" |
| `src/renderer/src/components/RemoteTable.tsx` (neu) | Tabelle für `RemoteEntry` (Name, Größe, Geändert), Sortierung, Auswahl, Drag-Quelle |
| `src/renderer/src/components/Sidebar.tsx`, `App.tsx`, `styles.css`, `Icons.tsx` | Abschnitt „Servers", Aufteilung, Drop-Ziel für Imports |

---

### Task 1: Gruppen-Limits in der Warteschlange

**Files:**
- Modify: `src/main/transferQueue.ts` (`JobInit`, `pickNext`, `start`/`settle`-Zähler)
- Test: `src/main/transferQueue.test.ts`

**Interfaces:**
- Produces:
  - `export const MAX_GROUPED_RUNNING = 3`
  - `export interface JobGroup { key: string; limit(): number }`
  - `JobInit.group?: JobGroup`
  - unverändert: `queue.wake()` — ruft der Aufrufer, wenn sich ein `limit()` erhöht hat.

- [ ] **Step 1: Failing tests** in `describe('groups')`:
  - `caps a group at its limit`: zwei Aufträge derselben Gruppe `{ key: 's1', limit: () => 1 }` mit je 3 Items, Runner hängen → `view()` zeigt insgesamt genau 1 laufendes Item.
  - `shares the group limit between jobs of the same key`: Limit 2, zwei Aufträge → zusammen 2 laufend.
  - `keeps one slot free from grouped jobs`: drei Gruppen `a`, `b`, `c` mit Limit 4 und je 4 Items, danach ein ungruppierter Auftrag mit 4 Items → 3 gruppierte + 1 ungruppiertes laufen.
  - `does not take an item it cannot start`: bei erreichtem Limit bleibt `source.waiting()` des Auftrags unverändert (Item wurde nicht entnommen).
  - `starts more after wake when the limit rises`: Limit über Variable 1 → 2, `wake()` → 2 laufend.
- [ ] **Step 2:** `npx vitest run src/main/transferQueue.test.ts` → die neuen Tests schlagen fehl.
- [ ] **Step 3:** In `pickNext` vor `source.take()` prüfen: hat der Auftrag eine Gruppe, dann überspringen, wenn laufende Items dieser Gruppe `>= group.limit()` oder alle gruppierten laufenden Items `>= MAX_GROUPED_RUNNING`. Zähler pro Gruppen-Key und gesamt in `start`/`settle` pflegen.
- [ ] **Step 4:** Tests → alle grün (auch die bestehenden).
- [ ] **Step 5:** Commit `Let queue jobs share a running limit per group`.

### Task 2: Gruppen durch den Queue-Service reichen

**Files:**
- Modify: `src/main/queueService.ts` (`JobRuntime`, `enqueue`, `resume`)
- Test: `src/main/queueService.test.ts`

**Interfaces:**
- Consumes: `JobGroup` aus Task 1.
- Produces: `JobRuntime.group?: JobGroup` — `enqueue` und `resume` geben sie an `queue.add` weiter.

- [ ] **Step 1: Failing test** `passes the runtime's group to the queue`: Fake-Factory, deren Runtime `group: { key: 'g', limit: () => 1 }` liefert; Plan mit 3 Items, `enqueue`, hängende Runner → Snapshot zeigt 1 laufend. Zweiter Test `keeps the group after a restart`: dasselbe über `init` + `restore('resume')`.
- [ ] **Step 2:** Test läuft rot.
- [ ] **Step 3:** `group: runtime.group` in beiden `queue.add`-Aufrufen.
- [ ] **Step 4:** Tests grün.
- [ ] **Step 5:** Commit `Pass a job runtime's group on to the queue`.

### Task 3: Server-Verbindungen speichern

**Files:**
- Create: `src/main/electronCipher.ts`, `src/main/serverStore.ts`, `src/main/serverStore.test.ts`
- Modify: `src/main/store.ts` (nutzt `cipher` aus `electronCipher.ts`), `src/shared/types.ts`

**Interfaces:**
- Consumes: `SecretCipher`, `SealedSecret`, `sealSecret`, `unlockSecrets` aus `secretVault.ts`.
- Produces (in `src/shared/types.ts`):
  ```ts
  export type ServerProtocol = 'ftp' | 'ftps' | 'ftps-implicit' | 'sftp'
  export interface ServerConnection {
    id: string; name: string; protocol: ServerProtocol; host: string; port: number
    username: string; auth: 'password' | 'key'; keyFile?: string; startPath?: string
    allowInsecureTls?: boolean; encoding?: 'utf8' | 'latin1'; hostKey?: string
    hasPassword: boolean; hasPassphrase: boolean; createdAt: number
  }
  export interface ServerInput {
    id?: string; name: string; protocol: ServerProtocol; host: string; port: number
    username: string; auth: 'password' | 'key'; keyFile?: string; startPath?: string
    allowInsecureTls?: boolean; encoding?: 'utf8' | 'latin1'
    /** empty or missing: keep the stored one */
    password?: string; keyPassphrase?: string
    /** set from a confirmed test; null clears it ("Reset host key") */
    hostKey?: string | null
  }
  ```
- Produces (in `src/main/serverStore.ts`):
  ```ts
  export function createServerStore(dir: string, cipher: SecretCipher): {
    unlock(): Promise<void>
    list(): ServerConnection[]
    get(id: string): ServerConnection | undefined
    secrets(id: string): { password?: string; keyPassphrase?: string }
    save(input: ServerInput): Promise<ServerConnection>
    remove(id: string): void
    setHostKey(id: string, fingerprint: string): void
  }
  ```
- Produces (in `src/main/electronCipher.ts`): `export const cipher: SecretCipher` (der bisherige Inhalt aus `store.ts`).

- [ ] **Step 1: Failing tests** mit Temp-Verzeichnis (`mkdtempSync(join(tmpdir(), 'servers-'))`) und Fake-Cipher wie in `secretVault.test.ts`:
  - `saves a server and never writes the password in plain text when encryption is available`: Dateiinhalt enthält das Passwort nicht; `secrets(id).password === 'pw'`.
  - `keeps the stored password when an edit leaves it empty`.
  - `reads secrets back after unlock` (neue Store-Instanz auf demselben Verzeichnis, `unlock()`).
  - `clears the host key when the input asks for it` (`hostKey: null`) und `sets it from a confirmed test` (`hostKey: 'SHA256:abc'`).
  - `fills the default port per protocol when 0 is given`: ftp 21, ftps 21, ftps-implicit 990, sftp 22.
  - `writes the file with mode 0600` (`it.skipIf(process.platform === 'win32')`).
  - `does not hand out secrets through list or get`: keine Felder `password`/`keyPassphrase` im Ergebnis.
- [ ] **Step 2:** Tests rot.
- [ ] **Step 3:** `electronCipher.ts` aus `store.ts` herauslösen, `store.ts` importiert es. `serverStore.ts` nach dem Muster von `store.ts` (atomar schreiben, `0600`); gespeicherte Form pro Server `password: SealedSecret | null`, `keyPassphrase: SealedSecret | null`; `unlock` ruft `unlockSecrets` mit IDs `<id>:password` / `<id>:passphrase` und schreibt `rewritten` zurück.
- [ ] **Step 4:** `npm test` und `npm run typecheck` grün.
- [ ] **Step 5:** Commit `Store FTP and SFTP server connections with sealed secrets`.

### Task 4: RemoteFs-Schnittstelle und Pool

**Files:**
- Create: `src/main/remote/types.ts`, `src/main/remote/pool.ts`, `src/main/remote/pool.test.ts`, `src/main/remote/fakeRemote.ts` (Test-Helfer, wie `testing/fakeS3.ts`)

**Interfaces:**
- Produces (in `src/shared/types.ts`):
  ```ts
  export interface RemoteEntry { name: string; path: string; type: 'file' | 'folder' | 'link'; size: number; modified?: string }
  export interface RemoteRef { path: string; type: 'file' | 'folder' | 'link' }
  ```
- Produces (`types.ts`):
  ```ts
  export interface RemoteFs {
    list(path: string): Promise<RemoteEntry[]>
    /** follows links; throws when the path does not exist */
    stat(path: string): Promise<{ type: 'file' | 'folder'; size: number }>
    read(path: string, signal: AbortSignal): Promise<Readable>
    close(): Promise<void>
  }
  export class ConnectionLimitError extends Error {}   // server refused another connection
  export class UnknownHostKeyError extends Error { constructor(readonly fingerprint: string) }
  export class HostKeyMismatchError extends Error { constructor(readonly fingerprint: string, readonly expected: string) }
  export function joinRemote(dir: string, name: string): string   // POSIX
  export function parentRemote(path: string): string
  ```
- Produces (`pool.ts`):
  ```ts
  export interface Lease { fs: RemoteFs; release(broken?: boolean): void }
  export interface Pool {
    acquire(purpose: 'browse' | 'transfer', signal?: AbortSignal): Promise<Lease>
    /** how many transfers may run at once right now */
    transferLimit(): number
    setBrowsing(active: boolean): void
    onChange(listener: () => void): () => void
    close(): Promise<void>
  }
  export function createPool(opts: {
    open(): Promise<RemoteFs>
    maxConnections: number      // FTP 4, SFTP 1
    perConnection: number       // FTP 1, SFTP 4
    idleMs: number              // 60_000
  }): Pool
  ```
- Produces (`fakeRemote.ts`): `fakeRemote(tree: Record<string, string | { link: string }>, opts?: { maxConnections?: number; readDelayMs?: number })` → `{ open(): Promise<RemoteFs>; opened: number; closed: number }`; Pfade mit `/` als Schlüssel, Ordner implizit, Inhalt als String.

- [ ] **Step 1: Failing tests:**
  - `opens connections up to the maximum and reuses released ones`.
  - `gives a waiting browse request the next free slot before transfers`.
  - `keeps one slot for browsing while it is active and the server allows two`: `maxConnections: 4`, `setBrowsing(true)` → `transferLimit() === 3`; nach `false` → 4.
  - `shares the only connection between browse and transfer` (Review Focus 1): Fake mit `maxConnections: 1`; Transfer hält die Lease, `acquire('browse')` löst erst nach `release()` auf; `transferLimit() === 1`.
  - `shrinks to what worked when the server refuses more`: Fake erlaubt 2, Pool max 4 → drittes Öffnen wirft `ConnectionLimitError`, Wartender bekommt die nächste freigegebene Lease, `transferLimit()` danach 2 (bzw. 1 bei aktivem Browsing), `onChange` wurde aufgerufen.
  - `fails when not even the first connection opens`: Öffnen wirft → `acquire` verwirft mit dem Fehler.
  - `closes a broken connection instead of reusing it`: `release(true)` → `closed` +1, nächstes `acquire` öffnet neu.
  - `closes idle connections after idleMs` (Fake-Timer `vi.useFakeTimers()`).
  - `rejects a waiting acquire when its signal aborts`.
  - `serves several operations over one SFTP-style connection`: `maxConnections: 1, perConnection: 4` → 4 gleichzeitige Leases, `opened === 1`.
- [ ] **Step 2:** Tests rot.
- [ ] **Step 3:** Pool implementieren; Warteliste FIFO, Browse-Anfragen vor Transfer-Anfragen.
- [ ] **Step 4:** Tests grün.
- [ ] **Step 5:** Commit `Add a connection pool for FTP and SFTP servers`.

### Task 5: FTP und FTPS über basic-ftp

**Files:**
- Modify: `package.json`, `package-lock.json` (`npm install basic-ftp@^6.2.6`)
- Create: `src/main/remote/ftpFs.ts`, `src/main/remote/ftpFs.test.ts`

**Interfaces:**
- Consumes: `RemoteFs`, `ConnectionLimitError`, `joinRemote` aus Task 4.
- Produces:
  ```ts
  export interface FtpConfig {
    host: string; port: number; user: string; password: string
    secure: false | true | 'implicit'; allowInsecureTls: boolean; encoding: 'utf8' | 'latin1'
  }
  export function openFtp(cfg: FtpConfig): Promise<RemoteFs>
  export function entriesFromFtp(dir: string, list: FileInfo[]): RemoteEntry[]   // pure
  export function isConnectionLimit(err: unknown): boolean                        // pure
  ```

- [ ] **Step 1: Failing tests** (nur die reinen Funktionen; die Verbindung selbst prüft Task 12):
  - `entriesFromFtp` ordnet Datei, Ordner, Link zu, setzt `path` über `joinRemote`, lässt `.` und `..` weg, übernimmt `modifiedAt` als ISO-String.
  - `isConnectionLimit` ist `true` für einen Fehler mit `code: 421` und für Meldungen mit „too many connections" / „too many users" (Groß/Klein egal), sonst `false`.
- [ ] **Step 2:** Tests rot.
- [ ] **Step 3:** `openFtp`: `new Client(20_000)`, `client.ftp.encoding = cfg.encoding`, `access({ … secure, secureOptions: { rejectUnauthorized: !cfg.allowInsecureTls } })`; Fehler beim Zugang durch `isConnectionLimit` in `ConnectionLimitError` übersetzen. `read`: `PassThrough`, `client.downloadTo(pass, path)` im Hintergrund, Fehler per `pass.destroy(err)`, `signal` → `client.close()` und `pass.destroy()`. `stat`: zuerst `client.cd(path)` (dann Ordner, danach zurück ins vorige Verzeichnis), sonst `client.size(path)`. Daten-Leerlauf 60 s über `client.ftp.socket.setTimeout`/`timeout`-Option.
- [ ] **Step 4:** Tests und Typecheck grün; `npx -y npm@10.9.9 ci` in einer sauberen Kopie (`git worktree add` im Scratchpad) läuft durch.
- [ ] **Step 5:** Commit `Read FTP and FTPS servers through basic-ftp`.

### Task 6: SFTP über ssh2 mit Host-Key-Prüfung

**Files:**
- Modify: `package.json`, `package-lock.json` (`npm install ssh2@^1.17.0`, `npm install -D @types/ssh2`), `electron-builder.yml` (`files`: `!node_modules/cpu-features/**`, `!node_modules/nan/**`)
- Create: `src/main/remote/sftpFs.ts`, `src/main/remote/sftpFs.test.ts`

**Interfaces:**
- Consumes: `RemoteFs`, `UnknownHostKeyError`, `HostKeyMismatchError`, `joinRemote` aus Task 4.
- Produces:
  ```ts
  export interface SftpConfig {
    host: string; port: number; user: string
    password?: string; privateKey?: Buffer; passphrase?: string
    /** the trusted fingerprint; undefined on first contact */
    hostKey?: string
  }
  export function openSftp(cfg: SftpConfig): Promise<RemoteFs>
  export function fingerprint(key: Buffer): string                        // pure, "SHA256:…"
  export function checkHostKey(trusted: string | undefined, seen: string): Error | undefined  // pure
  ```

- [ ] **Step 1: Failing tests:**
  - `fingerprint` liefert für einen festen Schlüssel-Buffer `SHA256:` + Base64 ohne `=` (Erwartungswert im Test mit `createHash('sha256')` berechnet).
  - `checkHostKey(undefined, fp)` → `UnknownHostKeyError` mit `fingerprint === fp`; `checkHostKey('SHA256:a', 'SHA256:b')` → `HostKeyMismatchError` mit beiden Werten; gleich → `undefined`.
- [ ] **Step 2:** Tests rot.
- [ ] **Step 3:** `openSftp`: `new Client().connect({ readyTimeout: 20_000, keepaliveInterval: 15_000, hostVerifier: (key) => !(err = checkHostKey(cfg.hostKey, fingerprint(key))) })`; schlägt der Verifier fehl, mit `err` verwerfen statt der generischen ssh2-Meldung. `list` über `sftp.readdir` (`attrs.isSymbolicLink()` → `'link'`), `stat` über `sftp.stat` (folgt Links), `read` über `sftp.createReadStream(path)`, `signal` → `stream.destroy()`. Daten-Leerlauf: kommt 60 s kein Chunk, wird der Stream mit `Server stopped sending data` zerstört.
- [ ] **Step 4:** Tests und Typecheck grün; `npx -y npm@10.9.9 ci` in sauberer Kopie läuft durch.
- [ ] **Step 5:** Commit `Read SFTP servers through ssh2 and check their host key`.

### Task 7: Import planen und ausführen

**Files:**
- Create: `src/main/importJob.ts`, `src/main/importJob.test.ts`

**Interfaces:**
- Consumes: `RemoteFs`, `Lease` (Task 4), `QueueItem`, `RunContext` (`transferQueue.ts`), `fakeRemote` (Task 4).
- Produces:
  ```ts
  export interface ImportData { path: string; key: string }
  export function buildImportItems(fs: RemoteFs, refs: RemoteRef[], prefix: string, signal?: AbortSignal):
    Promise<{ items: QueueItem<ImportData>[]; skippedLinks: number }>
  export function sizeGuard(expected: number): Transform
  export type PutStream = (key: string, body: Readable, size: number, ctx: RunContext) => Promise<void>
  export function runImport(lease: () => Promise<Lease>, put: PutStream, item: QueueItem<ImportData>, ctx: RunContext): Promise<'done'>
  export function s3PutStream(client: S3Client, bucket: string): PutStream   // lib-storage Upload, Teilgröße laut Global Constraints
  ```

- [ ] **Step 1: Failing tests:**
  - `keeps the selected folder's name`: Auswahl `/www/img` mit `/www/img/a.png`, `/www/img/sub/b.png`, Prefix `site/` → Keys `site/img/a.png`, `site/img/sub/b.png`, `name` = relativer Pfad `img/a.png`.
  - `follows a selected link and skips links inside` (Review Focus 4): `/www -> /public_html`, darin `/public_html/loop -> /public_html` und `/public_html/index.html`; Auswahl `{ path: '/www', type: 'link' }` → genau ein Item `site/www/index.html`, `skippedLinks === 1`.
  - `uses a selected file as is`: Key `prefix + basename`.
  - `stops planning when the signal aborts`.
  - `sizeGuard passes exactly the expected bytes`.
  - `fails before the upload completes when fewer bytes arrive` / `… when more bytes arrive` (Review Focus 2): Fake-`PutStream` liest den Body bis zum Ende; `runImport` verwirft mit `File changed during transfer`, und der Fake hat das Ende des Streams nie als Erfolg gesehen.
  - `releases the lease as broken when the transfer fails or is aborted`, `releases it intact after success`.
  - `reports progress while streaming` (`ctx.onProgress` mit steigenden Werten).
- [ ] **Step 2:** Tests rot.
- [ ] **Step 3:** Implementieren. `buildImportItems`: für `'link'` per `stat` auflösen; Ordner rekursiv mit `list`, `'link'`-Einträge innerhalb zählen und überspringen; Basis für den relativen Namen ist der Elternordner der Auswahl. `runImport`: `lease()`, `fs.read(path, ctx.signal)` → `sizeGuard(item.size)` → `put(...)`; `finally` `release(failed)`.
- [ ] **Step 4:** Tests grün.
- [ ] **Step 5:** Commit `Plan and run imports from a server into a bucket`.

### Task 8: Registry, Auftragsart `import` und Anfrage-Prüfung

**Files:**
- Create: `src/main/remote/registry.ts`, `src/main/remote/registry.test.ts`
- Modify: `src/shared/types.ts` (`JobKind`, `JobRequest`), `src/main/jobRequest.ts`, `src/main/jobRequest.test.ts`, `src/main/jobFactory.ts`, `src/main/jobFactory.test.ts`

**Interfaces:**
- Consumes: `createPool` (4), `openFtp` (5), `openSftp` (6), `buildImportItems`, `runImport`, `s3PutStream` (7), Server-Store-API (3), `JobGroup` (1).
- Produces (`registry.ts`):
  ```ts
  export interface RemoteRegistry {
    pool(serverId: string): Pool                  // throws JobFailure-compatible Error when the server is gone
    browse(serverId: string, path?: string): Promise<RemoteListResult>
    setBrowsing(serverId: string, active: boolean): void
    /** drop the pool after an edit or delete; open leases finish */
    invalidate(serverId: string): void
    test(input: ServerInput): Promise<ServerTestResult>
    closeAll(): Promise<void>
  }
  export function createRemoteRegistry(deps: {
    getServer(id: string): ServerConnection | undefined
    secrets(id: string): { password?: string; keyPassphrase?: string }
    readKeyFile(path: string): Buffer
    openFtp: typeof openFtp; openSftp: typeof openSftp
  }): RemoteRegistry
  ```
  In `src/shared/types.ts`:
  ```ts
  export type RemoteListResult =
    | { status: 'ok'; path: string; entries: RemoteEntry[] }
    | { status: 'unknownHostKey'; fingerprint: string }
    | { status: 'changedHostKey'; fingerprint: string; expected: string }
  export type ServerTestResult =
    | { status: 'ok'; message: string }
    | { status: 'unknownHostKey'; fingerprint: string }
    | { status: 'changedHostKey'; fingerprint: string; expected: string }
  export type JobRequest = … | { kind: 'import'; serverId: string; entries: RemoteRef[]; accountId: string; bucket: string; prefix: string }
  ```
- Produces (`queueService.ts`/`jobFactory.ts`): `JobFactory.plan(req, signal?: AbortSignal)`; `queueService.plan` legt pro Aufruf einen `AbortController` an und bietet `cancelPlan(): void`, das den laufenden abbricht (der Renderer bekommt dann `Counting was cancelled`).
- Produces (`jobFactory.ts`): `FactoryDeps` + `remote: RemoteRegistry` und `serverName(id): string | undefined`. Import-Runtime meldet `group: { key: 'server:' + serverId, limit: () => pool.transferLimit() }` und ruft bei `pool.onChange` das `wake` der Runtime auf.

- [ ] **Step 1: Failing tests:**
  - Registry: `browse` ohne Pfad nutzt `startPath` bzw. `/`; `UnknownHostKeyError` → `{ status: 'unknownHostKey' }`; `HostKeyMismatchError` → `changedHostKey` mit beiden Werten (Review Focus 5); `invalidate` schließt den alten Pool; `pool()` für unbekannte ID wirft `The server connection used by this job no longer exists`.
  - `jobRequest`: gültige Import-Anfrage wird Feld für Feld übernommen; relativer Pfad, Pfad mit `\0`, Pfad über 4096 Zeichen und unbekannter `type` werden abgelehnt.
  - `queueService`: `cancelPlan` während eines hängenden `plan` → `plan` verwirft mit `Counting was cancelled`, es gibt keinen offenen Plan.
  - `jobFactory`: `plan` für `import` liefert Titel `Import 2 files from <name> → bucket/prefix`, Target `{ type: 's3', … }`, Konflikte über `targetChecks`/`s3Probe` (Fake-S3 mit vorhandenem Key); `recheck('import', …)` wie beim Upload; Runtime eines Imports mit gelöschtem Server wirft beim Lauf `JobFailure` (Review Focus 3); Host-Key-Abweichung beim Lauf ebenfalls `JobFailure`.
- [ ] **Step 2:** Tests rot.
- [ ] **Step 3:** Implementieren. Registry baut die Konfiguration aus Store + Secrets (`readKeyFile` nur bei `auth: 'key'`), wählt Pool-Größen laut Global Constraints. `plan` hält die Lease für das Planen nur während `buildImportItems`; `skippedLinks > 0` wird im Titel als ` (N links skipped)` angehängt.
- [ ] **Step 4:** `npm test`, `npm run typecheck` grün.
- [ ] **Step 5:** Commit `Add import jobs from FTP and SFTP servers to the queue`.

### Task 9: IPC, Preload und Start

**Files:**
- Modify: `src/main/ipc.ts`, `src/main/index.ts`, `src/preload/index.ts`, `src/renderer/src/env.d.ts` (falls dort die API typisiert ist)

**Interfaces:**
- Consumes: Store (3), Registry (8).
- Produces (Renderer-API `window.api`):
  ```ts
  servers: {
    list(): Promise<ServerConnection[]>
    save(input: ServerInput): Promise<ServerConnection>
    remove(id: string): Promise<void>
    test(input: ServerInput): Promise<ServerTestResult>
    trustHostKey(id: string, fingerprint: string): Promise<void>
    pickKeyFile(): Promise<string | null>
  }
  remote: {
    list(serverId: string, path?: string): Promise<RemoteListResult>
    setBrowsing(serverId: string, active: boolean): Promise<void>
  }
  ```
  Zusätzlich `queue.cancelPlan(): Promise<void>`.
  Kanäle: `servers:list|save|delete|test|trustHostKey|pickKeyFile`, `remote:list|setBrowsing`, `queue:cancelPlan`. `servers:save` und `servers:delete` rufen `registry.invalidate`. `index.ts` entsperrt nach den S3-Secrets auch die Server-Secrets (gleiches `try/catch`), `window-all-closed` ruft `registry.closeAll()`.

- [ ] **Step 1:** Argument-Prüfung als reine Funktionen in `src/main/remoteArgs.ts` mit Tests (`remoteArgs.test.ts`): `serverId` wie `jobId`, `remotePath` laut Global Constraints, `serverInput` baut `ServerInput` Feld für Feld neu (Protokoll aus der Liste, Port Ganzzahl 0–65535, `keyFile` absolut, `encoding` nur `utf8`/`latin1`). Tests rot → implementieren → grün.
- [ ] **Step 2:** Kanäle registrieren, Preload ergänzen, Start und Beenden verdrahten.
- [ ] **Step 3:** `npm run build` (inkl. Typecheck) und `npm test` grün.
- [ ] **Step 4:** Commit `Expose servers and server browsing over IPC`.

### Task 10: Seitenleiste und Server-Dialog

**Files:**
- Create: `src/renderer/src/components/ServerDialog.tsx`
- Modify: `src/renderer/src/components/Sidebar.tsx`, `src/renderer/src/App.tsx`, `src/renderer/src/components/Icons.tsx`, `src/renderer/src/styles.css`

**Interfaces:**
- Consumes: `window.api.servers` (9).
- Produces: `Sidebar`-Props `servers: ServerConnection[]`, `activeServerId: string | null`, `onSelectServer(id)`, `onAddServer()`, `onEditServer(server)`, `onRemoveServer(server)`; `ServerDialog`-Props `{ server: ServerConnection | null; onClose(); onSaved(server: ServerConnection) }`.

- [ ] **Step 1:** Abschnitt „Servers" unter den S3-Verbindungen, Plus zum Anlegen, Kontextmenü Edit/Delete (Löschen mit `dialog.confirm`).
- [ ] **Step 2:** Dialog laut Spec: Protokollwahl setzt den Standard-Port, solange der Nutzer ihn nicht geändert hat; Passwort/Schlüssel je `auth` (nur SFTP bietet `key`); Schlüsseldatei über `pickKeyFile`; Startordner; FTPS „Don't verify certificate" mit Warnung; FTP/FTPS Encoding UTF-8/Latin-1; reines FTP zeigt „Password and files travel unencrypted."; ohne Schlüsselbund dieselbe Warnung wie im S3-Dialog; Edit zeigt „Reset host key" (setzt `hostKey: null`).
- [ ] **Step 3:** „Test connection": bei `unknownHostKey`/`changedHostKey` per `dialog.confirm` den Fingerabdruck zeigen (bei Änderung beide, Titel „The server's host key has changed"); bei Bestätigung den Fingerabdruck als `hostKey` in die Eingabe übernehmen und erneut testen.
- [ ] **Step 4:** `npm run build` grün; App starten (`npm run dev`), Server anlegen, bearbeiten, löschen per Hand prüfen.
- [ ] **Step 5:** Commit `Add saved servers to the sidebar with a connection dialog`.

### Task 11: Geteiltes Fenster, Server-Bereich und Import auslösen

**Files:**
- Create: `src/renderer/src/components/ServerPane.tsx`, `src/renderer/src/components/RemoteTable.tsx`
- Modify: `src/renderer/src/App.tsx`, `src/renderer/src/styles.css`

**Interfaces:**
- Consumes: `window.api.remote`, `window.api.servers.trustHostKey`, `filterEntries`-Muster aus `src/shared/listing.ts`, `startJob` in `App.tsx`.
- Produces: `ServerPane`-Props `{ servers; serverId: string | null; onPickServer(id); onClose(); canImport: boolean; onImport(serverId: string, refs: RemoteRef[]); onAddServer() }`. Drag-Datentyp `application/x-s3b-remote` mit JSON `{ serverId, refs: RemoteRef[] }`.

- [ ] **Step 1:** Layout: Kopfzeile, Toolbar und Inhalt des Buckets kommen in einen linken Bereich, `ServerPane` rechts (50/50); Transfer-Panel und Statusleiste bleiben darunter in voller Breite. Plus-Icon in der Kopfzeile öffnet, `×` im Server-Bereich schließt (ruft `remote.setBrowsing(id, false)`).
- [ ] **Step 2:** `ServerPane`: ohne Server die Liste der gespeicherten plus „New server…"; mit Server `remote.list`, Statuspunkt, Brotkrumen, Filter, „Waiting for import…" solange eine Listung länger als 1 s auf eine Verbindung wartet; Host-Key-Antworten wie im Dialog bestätigen (`trustHostKey`, dann neu listen); Fehler als Banner mit „Retry". Doppelklick: Ordner öffnen, Link als Ordner versuchen.
- [ ] **Step 3:** „→ To bucket" (aktiv, wenn `canImport` und Auswahl) und Drag & Drop: `onImport` baut `{ kind: 'import', serverId, entries, accountId, bucket, prefix }` und ruft `startJob` mit Ziel-Label `bucket/prefix`. Der bestehende Drop-Handler prüft zuerst `e.dataTransfer.types.includes('application/x-s3b-remote')`, sonst wie bisher lokale Dateien. Während des Planens zeigt der Button „Counting files on server…" mit „Cancel" daneben (`queue.cancelPlan()`).
- [ ] **Step 4:** `npm run build` grün.
- [ ] **Step 5:** Commit `Split the window to browse a server beside the bucket and import from it`.

### Task 12: Ende-zu-Ende gegen echte Server

**Files:**
- Keine Produktdateien; Hilfsskripte nur im Session-Scratchpad.

- [ ] **Step 1:** Testserver starten:
  - SFTP: `docker run -d --name s3b-sftp -p 2222:22 atmoz/sftp demo:demo:::upload` (plus Schlüssel-Login: öffentlichen Schlüssel nach `/home/demo/.ssh/keys/` mounten).
  - FTP/FTPS mit Limit 1: `docker run -d --name s3b-ftp -p 2121:21 -p 30000-30009:30000-30009 -e PUBLICHOST=localhost -e FTP_USER_NAME=demo -e FTP_USER_PASS=demo -e FTP_USER_HOME=/home/demo -e "ADDED_FLAGS=--tls=1 -c 5 -C 1" stilliard/pure-ftpd` (TLS-Zertifikat laut Image-Doku erzeugen).
  - S3-Ziel: lokaler MinIO `docker run -d --name s3b-minio -p 9000:9000 minio/minio server /data`.
  Testdaten: Ordnerbaum mit ~2 000 Dateien, Umlaut-Namen, eine 200-MB-Datei, ein Symlink-Ordner.
- [ ] **Step 2:** In der App (`npm run dev`) prüfen, je Protokoll: Verbinden, Host-Key bestätigen (SFTP), Navigieren, Ordner per Button und per Drag & Drop importieren, Konfliktdialog beim zweiten Import, Abbrechen mitten in der großen Datei (kein Objekt im Bucket), App beenden mitten im Import und fortsetzen, FTP-Server mit `-C 1` bei offenem Bereich (Import läuft, Navigieren wartet), Host-Key ändern (Container neu erzeugen) → Warnung.
- [ ] **Step 3:** Paket bauen (`CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac zip --arm64 -c.directories.output=<scratchpad> -c.mac.identity=null --publish never`), App starten, eine SFTP- und eine FTP-Verbindung aufbauen (prüft, dass `ssh2` ohne native Module im ASAR läuft).
- [ ] **Step 4:** Container entfernen. Gefundene Fehler je als eigener Commit mit Test im passenden Modul beheben.
