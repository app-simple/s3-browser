export type ProviderId =
  | 'aws'
  | 'minio'
  | 'hetzner'
  | 'backblaze'
  | 'wasabi'
  | 'digitalocean'
  | 'cloudflare'
  | 'scaleway'
  | 'stackit'
  | 'ionos'
  | 'storj'
  | 'custom'

export interface ProviderPreset {
  id: ProviderId
  label: string
  /** may contain {region}; empty string means "AWS default endpoint" */
  endpointTemplate: string
  regions: string[]
  defaultRegion: string
  forcePathStyle: boolean
  /** provider needs a free-form endpoint (e.g. account id in host) */
  customEndpoint?: boolean
  hint?: string
}

export interface Account {
  id: string
  name: string
  provider: ProviderId
  /** full endpoint URL, '' = AWS default */
  endpoint: string
  region: string
  accessKeyId: string
  forcePathStyle: boolean
  /** skip TLS verification – only for local MinIO with self-signed certs */
  allowInsecureTls?: boolean
  createdAt: number
}

export interface AccountInput extends Omit<Account, 'id' | 'createdAt'> {
  id?: string
  secretAccessKey?: string
}

export type ServerProtocol = 'ftp' | 'ftps' | 'ftps-implicit' | 'sftp'

/** A saved FTP, FTPS or SFTP server as the renderer sees it: never with its secrets. */
export interface ServerConnection {
  id: string
  name: string
  protocol: ServerProtocol
  host: string
  port: number
  username: string
  /** key: SFTP with a private key file; FTP always uses a password */
  auth: 'password' | 'key'
  keyFile?: string
  startPath?: string
  /** FTPS only: accept self-signed certificates */
  allowInsecureTls?: boolean
  /** FTP and FTPS only: how file names are encoded on the server */
  encoding?: 'utf8' | 'latin1'
  /** SFTP: the trusted host key, "SHA256:<base64>" */
  hostKey?: string
  hasPassword: boolean
  hasPassphrase: boolean
  createdAt: number
}

export interface ServerInput {
  id?: string
  name: string
  protocol: ServerProtocol
  host: string
  /** 0: the protocol's default port */
  port: number
  username: string
  auth: 'password' | 'key'
  keyFile?: string
  startPath?: string
  allowInsecureTls?: boolean
  encoding?: 'utf8' | 'latin1'
  /** empty or missing: keep the stored one */
  password?: string
  keyPassphrase?: string
  /** a fingerprint the user confirmed during a test; null clears it ("Reset host key") */
  hostKey?: string | null
}

/** A file, folder or link on an FTP or SFTP server; paths are absolute POSIX paths. */
export interface RemoteEntry {
  name: string
  path: string
  type: 'file' | 'folder' | 'link'
  size: number
  modified?: string
}

/** A folder listing, or the host key question an SFTP server raised instead. */
export type RemoteListResult =
  | { status: 'ok'; path: string; entries: RemoteEntry[] }
  | { status: 'unknownHostKey'; fingerprint: string }
  | { status: 'changedHostKey'; fingerprint: string; expected: string }

export type ServerTestResult =
  | { status: 'ok'; message: string }
  | { status: 'unknownHostKey'; fingerprint: string }
  | { status: 'changedHostKey'; fingerprint: string; expected: string }

/** What the renderer selects on a server to import. */
export interface RemoteRef {
  path: string
  type: 'file' | 'folder' | 'link'
}

export interface BucketInfo {
  name: string
  creationDate?: string
}

export interface S3Entry {
  type: 'folder' | 'file'
  /** full key for files, full prefix (ending in /) for folders */
  key: string
  /** display name relative to current prefix */
  name: string
  size: number
  lastModified?: string
  storageClass?: string
  etag?: string
}

export interface ListResult {
  entries: S3Entry[]
  nextToken?: string
  truncated: boolean
}

export interface ObjectDetails {
  key: string
  size: number
  lastModified?: string
  contentType?: string
  etag?: string
  storageClass?: string
  versionId?: string
  metadata: Record<string, string>
}



export interface Result<T> {
  ok: boolean
  data?: T
  error?: string
}

/** Running or final totals of a folder count, as reported to the renderer. */
export interface PrefixStats {
  /** chosen by the renderer, so it can drop events from a folder it has left */
  scanId: string
  objects: number
  bytes: number
  done: boolean
  error?: string
}

export type JobKind = 'upload' | 'download' | 'copy' | 'sync' | 'import'
export type ItemStatus = 'queued' | 'running' | 'done' | 'skipped' | 'error' | 'cancelled'
export type ConflictMode = 'skip' | 'overwrite'

/** Where a job writes; the renderer uses it to refresh the open folder when the job ends. */
export type JobTarget =
  | { type: 's3'; accountId: string; bucket: string; prefix: string }
  | { type: 'local'; dir: string }

export interface TransferItemView {
  index: number
  name: string
  size: number
  loaded: number
  status: ItemStatus
  error?: string
}

/** A job as the transfer panel sees it: totals plus the few items worth listing. */
export interface TransferJobView {
  id: string
  kind: JobKind
  title: string
  target: JobTarget
  createdAt: number
  paused: boolean
  finished: boolean
  /** set when the job as a whole gave up, e.g. its connection was deleted */
  error?: string
  items: {
    /** null while a bucket sync is still being counted */
    total: number | null
    /** null while a bucket sync is still listing */
    waiting: number | null
    running: number
    done: number
    skipped: number
    failed: number
    cancelled: number
  }
  bytes: { total: number | null; done: number }
  running: TransferItemView[]
  failed: TransferItemView[]
  upcoming: TransferItemView[]
}

export interface QueueSnapshot {
  paused: boolean
  jobs: TransferJobView[]
  /** unfinished jobs from the previous session, waiting for Resume or Discard */
  restore: { jobs: number; items: number } | null
}

export interface EntryRef {
  key: string
  type: 'file' | 'folder'
  size?: number
}

export interface S3Location {
  accountId: string
  bucket: string
  prefix: string
}

/** What the renderer asks the queue to transfer. */
export type JobRequest =
  | { kind: 'upload'; accountId: string; bucket: string; prefix: string; paths: string[] }
  | { kind: 'download'; accountId: string; bucket: string; entries: EntryRef[]; destDir: string }
  | { kind: 'copy'; accountId: string; bucket: string; entries: EntryRef[]; target: S3Location }
  | { kind: 'sync'; accountId: string; bucket: string; prefix: string; target: S3Location }
  | { kind: 'import'; serverId: string; entries: RemoteRef[]; accountId: string; bucket: string; prefix: string }

export interface PlanSummary {
  planId: string
  /** null for a bucket sync, whose items are listed while it runs */
  total: number | null
  conflicts: number
  sample: string[]
}

export interface JobDoneEvent {
  jobId: string
  kind: JobKind
  target: JobTarget
}
