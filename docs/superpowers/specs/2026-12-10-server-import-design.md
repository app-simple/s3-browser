# Server-Import: FTP, FTPS und SFTP neben dem Bucket

Stand: 2026-12-10 · Status: Design zur Freigabe

## Ziel

Neben dem geöffneten Bucket soll sich ein zweiter Bereich öffnen lassen, in dem man mit
einem FTP-, FTPS- oder SFTP-Server verbunden ist, dessen Ordner durchsucht und Dateien oder
ganze Ordner direkt in den Bucket überträgt.

Das Feature wird **regelmäßig** genutzt, nicht nur für einen einmaligen Umzug (so
vorgeschlagen und vom Nutzer mit „passt so" bestätigt). Deshalb werden Server-Verbindungen gespeichert wie die
S3-Verbindungen, und große Ordnerbäume müssen genauso robust laufen wie heute Uploads.

## Entscheidungen

| Frage | Entscheidung |
|---|---|
| Übertragungsweg | Direkt vom Server in den Bucket gestreamt, ohne Zwischendatei (Variante 1, vom Nutzer gewählt) |
| Einbindung | Neue Auftragsart `import` in der bestehenden Warteschlange: Pause, Fortschritt, Konfliktabfrage, Neustart-Wiederaufnahme wie bei Upload |
| Richtung | Nur Server → Bucket |
| Protokolle | FTP, FTPS explizit (AUTH TLS), FTPS implizit, SFTP |
| Verbindungen | Gespeichert, in der Seitenleiste unter „Servers", Geheimnisse verschlüsselt |
| Oberfläche | Plus-Icon in der Kopfzeile teilt das Fenster: links Bucket, rechts Server |
| Übertragen | Button „→ To bucket" und Drag & Drop vom Server-Bereich in den Bucket-Bereich |

### Ausdrücklich nicht in dieser Version

- Bucket → Server (die Gegenrichtung).
- Auf dem Server löschen, umbenennen, Ordner anlegen, hochladen.
- Mehrere Server-Bereiche gleichzeitig, mehrere Buckets nebeneinander.
- SSH-Agent, Jump-Hosts, Proxy, FTP-Aktivmodus.
- Fortsetzen einer abgebrochenen Datei ab Byte-Position (wie heute: Neustart bei 0).

Der Aufbau (eine `RemoteFs`-Schnittstelle, Auftragsart je Richtung) soll die Gegenrichtung
später ohne Umbau erlauben, sie wird aber jetzt nicht vorbereitet.

### Darf nicht passieren

- Passwörter oder Schlüssel-Passphrasen im Renderer, in den Warteschlangen-Dateien oder
  unverschlüsselt auf der Platte, obwohl ein Schlüsselbund verfügbar ist (ohne Schlüsselbund
  siehe „Gespeicherte Server-Verbindungen").
- SFTP ohne Prüfung des Host-Keys; ein geänderter Host-Key wird nie still akzeptiert.
- Temporäre Dateien auf der lokalen Platte.
- Ein langsamer oder hängender Server belegt alle Plätze der Warteschlange, sodass Uploads
  und Kopien anderer Aufträge warten müssen.
- Eine abgebrochene oder unvollständige Datei landet im Bucket und sieht fertig aus.
- Bestehende S3-Funktionen werden langsamer oder ändern ihr Verhalten.

## Bibliotheken

- **`basic-ftp`** (MIT, ohne Abhängigkeiten) für FTP und FTPS. Nur Passivmodus. Ein Client
  überträgt immer nur eine Datei gleichzeitig.
- **`ssh2`** (MIT) direkt für SFTP, ohne den Wrapper `ssh2-sftp-client`: `hostVerifier`
  wird für die Host-Key-Prüfung gebraucht. Die optionalen nativen Module (`cpu-features`)
  werden nicht gebaut (`npmRebuild: false`); `ssh2` fällt dann auf reines JavaScript zurück.
  Über eine SSH-Verbindung laufen mehrere SFTP-Lesevorgänge parallel.

## Aufbau

### Gemeinsame Schnittstelle (Main-Prozess, `src/main/remote/`)

```ts
interface RemoteEntry { name: string; path: string; type: 'file' | 'folder' | 'link'; size: number; modified?: string }

interface RemoteFs {
  list(path: string): Promise<RemoteEntry[]>
  /** liefert die Datei als Stream; signal bricht ab */
  read(path: string, signal: AbortSignal): Promise<Readable>
  close(): Promise<void>
}
```

`ftpFs.ts` und `sftpFs.ts` setzen sie um. Pfade sind immer POSIX-Pfade auf dem Server.
Alles über diese Schnittstelle ist mit einer Fake-Implementierung ohne Netzwerk testbar.

### Verbindungen

Pro Server gibt es **einen** Pool, den Durchsuchen, Planen und Übertragen gemeinsam nutzen.
So zählt jede Verbindung gegen das Verbindungslimit des Servers genau einmal.

- **Durchsuchen:** bekommt bevorzugt eine eigene Verbindung aus dem Pool, damit das
  Navigieren auch während eines großen Imports reagiert.
- **Übertragen und Planen:** nehmen die übrigen Verbindungen.
  - FTP/FTPS: bis zu 4 Verbindungen, eine Datei pro Verbindung. Lehnt der Server eine
    weitere Verbindung ab (z. B. `421 Too many connections`), bleibt der Pool bei der Zahl,
    die funktioniert hat. Eine Verbindung, deren Übertragung abgebrochen wurde, wird
    geschlossen und nicht wiederverwendet.
  - **Server mit Limit 1** (oder Limit erreicht): Durchsuchen und Import teilen sich die
    eine Verbindung. Eine Ordner-Listung wartet dann, bis die laufende Datei fertig ist; der
    Server-Bereich zeigt so lange „Waiting for import…". Schlägt schon die erste Verbindung
    fehl, scheitert der Auftrag mit der Meldung des Servers.
  - SFTP: eine SSH-Verbindung, bis zu 4 parallele Lesevorgänge.
  - Ungenutzte Verbindungen werden nach 60 s geschlossen.
- **Zeitlimits:** Verbindungsaufbau 20 s, Daten-Leerlauf 60 s, danach scheitert die Datei
  mit einer verständlichen Meldung.

### Gespeicherte Server-Verbindungen

Eigene Datei `userData/servers.json` (atomar geschrieben wie `accounts.json`, `0600`),
eigenes Modul `serverStore.ts`. Felder:

```
id · name · protocol: ftp | ftps | ftps-implicit | sftp · host · port · username
auth: password | key   (SFTP; FTP immer password)
password (versiegelt)  ·  keyFile (Pfad)  ·  keyPassphrase (versiegelt, optional)
startPath (optional) · allowInsecureTls (nur FTPS) · hostKey (SFTP, SHA256-Fingerabdruck)
encoding: utf8 | latin1   (nur FTP/FTPS, Standard utf8)
```

- Passwort und Passphrase laufen über dasselbe `secretVault` wie die S3-Secrets und werden
  beim Start mit entschlüsselt. **Ohne Schlüsselbund** (z. B. Linux mit `basic_text`) gilt
  dasselbe wie für S3: gespeichert wird trotzdem, der Dialog warnt deutlich. So bleibt auch
  die Wiederaufnahme nach Neustart möglich. Der Renderer bekommt sie nie zurück; beim Bearbeiten bleibt
  ein leeres Feld „unverändert", wie heute beim S3-Secret.
- Der private Schlüssel selbst wird **nicht** kopiert, nur der Pfad gespeichert und beim
  Verbinden gelesen.
- Standard-Ports: 21 (FTP, FTPS explizit), 990 (FTPS implizit), 22 (SFTP).
- Reines FTP zeigt im Dialog den Hinweis, dass Passwort und Daten unverschlüsselt laufen.
- **Zeichenkodierung (FTP/FTPS):** Ältere Server liefern Namen in Latin-1; als UTF-8 gelesen
  werden Umlaute verfälscht und die Dateien sind nicht mehr lesbar. Der Dialog bietet
  „UTF-8" (Standard) und „Latin-1"; `basic-ftp` kodiert damit Listung und Befehle. Die
  Pfade werden als dekodierte Zeichenketten gespeichert und beim Lesen mit derselben
  Kodierung zurückgewandelt. SFTP nutzt immer UTF-8.

### Host-Key (SFTP)

- Erste Verbindung: Die App zeigt den SHA256-Fingerabdruck und fragt „Trust this server?".
  Erst nach Bestätigung wird er gespeichert und die Verbindung aufgebaut.
- Weicht der Key später ab: Verbindung wird verweigert, mit deutlicher Warnung und beiden
  Fingerabdrücken. Ein neuer Key lässt sich nur bewusst über „Bearbeiten → Host-Key
  zurücksetzen" annehmen.
- Ein laufender Import mit abweichendem Key scheitert als ganzer Auftrag (`JobFailure`).

### FTPS-Zertifikat

Wird standardmäßig geprüft. Für selbstsignierte Zertifikate gibt es wie bei S3 die Option
„Zertifikat nicht prüfen" mit Warnhinweis.

## Auftragsart `import`

### Anfrage aus dem Renderer

```ts
{ kind: 'import'; serverId: string; entries: { path: string; type: 'file' | 'folder' }[];
  accountId: string; bucket: string; prefix: string }
```

Wird wie die anderen Anfragen in `parseJobRequest` Feld für Feld neu aufgebaut. Pfade müssen
absolute POSIX-Pfade ohne NUL sein.

### Planen

- Ausgewählte Ordner werden auf dem Server rekursiv durchlaufen (über eine Pool-Verbindung).
- **Symlinks**, wie beim lokalen Upload: Ein **direkt ausgewählter** Link wird verfolgt (auf
  Datei oder Ordner). Links **innerhalb** eines durchlaufenen Ordners werden übersprungen;
  das verhindert Schleifen und doppelte Dateien. Die Zahl übersprungener Links steht im
  Konfliktdialog bzw. als Hinweis am Auftrag.
- Ein ausgewählter Ordner behält seinen Namen: `/www/img/a.png` mit Auswahl `/www/img`
  und Bucket-Ordner `site/` wird zu `site/img/a.png`.
- Die Konfliktprüfung nutzt `targetChecks` und `s3Probe` wie der Upload.
- Während des Planens zeigt die Oberfläche „Counting files on server…"; das Planen lässt sich
  abbrechen.
- Titel: `Import 1.234 files from <Servername> → bucket/prefix`.

### Ausführen

- Pro Datei: Stream vom Server direkt in `lib-storage` `Upload` (Teilgröße wie bei Kopien:
  mindestens 8 MiB, bei großen Dateien so, dass 10.000 Teile reichen).
- Die Zahl der gelesenen Bytes wird **im Stream** geprüft, bevor der Upload abschließt
  (im `flush` eines Transforms zwischen Server-Stream und `Upload`). Weicht sie von der beim
  Planen gelisteten Größe ab, bricht der Stream mit „File changed during transfer" ab; der
  Multipart-Upload wird verworfen und ein vorhandenes Objekt bleibt auch bei „Überschreiben"
  unberührt. Nach `upload.done()` wäre es dafür zu spät.
- Abbrechen: Stream und Upload werden abgebrochen, die FTP-Verbindung wird verworfen.
- Server-Verbindung gelöscht oder Host-Key abweichend: der Auftrag scheitert als ganzer.
- Gespeichert wird in den Warteschlangen-Dateien nur die Server-ID, nie Zugangsdaten.

### Plätze in der Warteschlange

Die Warteschlange erlaubt heute 4 laufende Dateien insgesamt, verteilt reihum. Neu:

- Ein Auftrag kann einer **Gruppe** mit eigenem Limit angehören. Alle Imports vom selben
  Server bilden eine Gruppe; ihr Limit ist die aktuelle Zahl nutzbarer Pool-Verbindungen.
  Zwei Imports vom selben Server teilen sich also die Verbindungen, statt je 4 zu melden.
- **Alle Imports zusammen belegen höchstens 3 der 4 Plätze.** Ein Platz bleibt immer für
  Uploads, Downloads und Kopien frei, auch wenn ein Server hängt. Laufen keine anderen
  Aufträge, bleibt der vierte Platz ungenutzt; das ist gewollt.
- Ein Import-Item, für das gerade keine Verbindung frei ist, wird gar nicht erst vergeben,
  belegt also keinen Platz.

### Neustart

Wie Upload: Item-Liste beim Anlegen gespeichert, bei `skip` werden Konflikte vor dem
Fortsetzen neu geprüft. Die Verbindung wird aus der gespeicherten Server-Verbindung neu
aufgebaut.

## Oberfläche

### Aufteilung

```
┌──────────┬───────────────────────────────┬───────────────────────────────┐
│ Sidebar  │ bucket / folder        [+]    │ ● ftp.example.com /www    [×] │
│          │ [Upload] [New folder] …       │ [→ To bucket] [Refresh]       │
│ S3       │ ┌───────────────────────────┐ │ ┌───────────────────────────┐ │
│  acc     │ │ name      size  modified  │ │ │ name      size  modified  │ │
│   bucket │ │ …                         │ │ │ …                         │ │
│ Servers  │ └───────────────────────────┘ │ └───────────────────────────┘ │
│  ftp1    │                               │                               │
├──────────┴───────────────────────────────┴───────────────────────────────┤
│ Transfer panel (volle Breite)                                            │
│ Status bar                                                               │
└──────────────────────────────────────────────────────────────────────────┘
```

- **[+]** in der Kopfzeile öffnet den rechten Bereich; ist er offen, wird es ein **[×]** zum
  Schließen (trennt die Durchsuchen-Verbindung; laufende Imports laufen weiter).
- Aufteilung 50/50; ein verschiebbarer Trenner ist dem Umsetzenden freigestellt.
- Transfer-Panel und Statusleiste bleiben über die volle Breite.
- Ist der rechte Bereich offen, aber nicht verbunden: Liste der gespeicherten Server plus
  „New server…".

### Seitenleiste

Neuer Abschnitt „Servers" unter den S3-Verbindungen, mit Plus zum Anlegen und
Kontextmenü (Bearbeiten, Löschen). Ein Klick öffnet den rechten Bereich und verbindet.

### Server-Bereich

- Kopf: Statuspunkt (verbunden / verbindet / Fehler), Servername, aktueller Pfad als
  Brotkrumen.
- Tabelle wie die Objekttabelle (Name, Größe, Geändert; ohne Speicherklasse), mit Filter,
  Sortierung und Mehrfachauswahl. Doppelklick auf Ordner öffnet ihn.
- Symlinks werden mit eigenem Symbol angezeigt. Ein Doppelklick versucht, sie als Ordner zu
  öffnen; klappt das nicht, gelten sie als Datei. Ausgewählt werden sie verfolgt (siehe
  „Planen").
- **„→ To bucket"** ist aktiv, wenn links ein Bucket offen ist und rechts etwas ausgewählt
  ist. Ziel ist der links geöffnete Ordner.
- **Drag & Drop**: Zeilen aus dem Server-Bereich lassen sich in den Bucket-Bereich ziehen.
  Der bestehende Drop-Handler (lokale Dateien) erkennt den internen Drag an einem eigenen
  Datentyp und startet dann einen Import statt eines Uploads.
- Verbindungsfehler erscheinen als Banner im Server-Bereich mit „Retry".

### Dialog „Server-Verbindung"

Name, Protokoll, Host, Port (füllt sich je Protokoll vor), Benutzer, Passwort oder
Schlüsseldatei (Dateiauswahl) plus Passphrase, Startordner, FTPS: „Zertifikat nicht prüfen".
Button „Test connection" verbindet, listet den Startordner und meldet Erfolg oder den Fehler
im Klartext. Der Host-Key-Dialog erscheint auch beim Test.

## Sicherheit

- Alle neuen IPC-Kanäle laufen über das bestehende `wrap` (nur eigene Fenster, Hauptframe).
- Server-IDs, Pfade und Anfragen werden im Main-Prozess geprüft, bevor sie den Server
  erreichen.
- Dateinamen vom Server werden nur als Text dargestellt (React escaped); sie werden zu
  S3-Keys, nie zu lokalen Pfaden.
- Schlüsseldateien werden nur im Main-Prozess gelesen, nie an den Renderer gegeben.

## Tests

- Unit-Tests mit Fake-`RemoteFs`: Planen (Rekursion, Key-Zuordnung, Symlinks), Pool (Limit,
  Schrumpfen bei Ablehnung, Verwerfen nach Abbruch), Ausführen (Größenabweichung, Abbruch,
  gelöschte Verbindung), Anfrage-Prüfung, Parallel-Limit in der Warteschlange,
  `serverStore` über `secretVault`.
- Integrationstest von Hand gegen lokale Server in Docker: FTP, FTPS (selbstsigniert),
  SFTP mit Passwort und mit Schlüssel; großer Ordnerbaum; Abbrechen; Neustart mitten im
  Import; Server mit Verbindungslimit 1.

## Dem Umsetzenden überlassen

- Komponenten- und Dateischnitt im Renderer, ob die Objekttabelle verallgemeinert oder eine
  eigene Server-Tabelle gebaut wird.
- Verschiebbarer Trenner zwischen den Bereichen.
- Genaue Texte der Meldungen (Englisch, wie die übrige Oberfläche).
- Icons.
