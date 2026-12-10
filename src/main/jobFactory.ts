import { basename } from 'node:path'
import type { S3Client } from '@aws-sdk/client-s3'
import type { ConflictMode, S3Location } from '@shared/types'
import { countPrefix } from './prefixScan'
import { existingLocal, existingTargets, s3Probe, targetChecks } from './conflicts'
import type { JobFactory, JobRuntime, PlannedJob } from './queueService'
import { listingSource, type SyncEntry } from './syncSource'
import {
  buildCopyItems,
  buildDownloadItems,
  buildUploadItems,
  runCopy,
  runDownload,
  runUpload,
  type CopyData,
  type CopyRoute,
  type DownloadData,
  type ListKeys,
  type UploadData
} from './transferItems'
import { JobFailure, type QueueItem } from './transferQueue'
import { buildImportItems, runImport, s3PutStream, type ImportData } from './importJob'
import { SERVER_GONE, type RemoteRegistry } from './remote/registry'
import { HostKeyMismatchError, UnknownHostKeyError } from './remote/types'
import { PoolClosedError, type Lease } from './remote/pool'

interface UploadSpec {
  accountId: string
  bucket: string
  /** target folder; jobs saved before it existed read as the bucket root */
  prefix?: string
}

interface DownloadSpec {
  accountId: string
  bucket: string
  destDir: string
}

interface CopySpec {
  accountId: string
  bucket: string
  target: S3Location
}

interface ImportSpec {
  serverId: string
  accountId: string
  bucket: string
  prefix: string
}

interface SyncSpec {
  accountId: string
  bucket: string
  prefix: string
  target: S3Location
}

const count = (n: number, word: string): string => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`
const at = (bucket: string, prefix: string): string => `${bucket}/${prefix}`

export interface FactoryDeps {
  getClient(accountId: string): S3Client
  accountExists(accountId: string): boolean
  listKeys(accountId: string, bucket: string, prefix: string): Promise<{ key: string; size: number }[]>
  remote: RemoteRegistry
  serverName(serverId: string): string | undefined
}

/** wait before the one more try when no connection to the server could be made */
const CONNECT_RETRY_MS = 3_000

const delay = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop)
      resolve()
    }, ms)
    const stop = (): void => {
      clearTimeout(timer)
      reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' }))
    }
    signal.addEventListener('abort', stop, { once: true })
  })

/**
 * A connection for one import item. Problems that doom every item end the job once: a deleted
 * server, a host key that is not trusted, or a server no connection can be made to (after one
 * more try, so a brief network drop does not end a long import). Settings saved while the item
 * waited move it to the new connections.
 */
export async function serverLease(
  remote: Pick<RemoteRegistry, 'pool'>,
  serverId: string,
  signal: AbortSignal,
  retryMs = CONNECT_RETRY_MS
): Promise<Lease> {
  let triedAgain = false
  for (let replaced = 0; ; ) {
    try {
      return await remote.pool(serverId).acquire('transfer', signal)
    } catch (err) {
      if (signal.aborted) throw err
      const message = err instanceof Error ? err.message : String(err)
      if (message === SERVER_GONE || err instanceof HostKeyMismatchError || err instanceof UnknownHostKeyError) {
        throw new JobFailure(message)
      }
      if (err instanceof PoolClosedError && replaced++ < 3) continue
      if (err instanceof PoolClosedError) throw err
      if (!triedAgain) {
        triedAgain = true
        await delay(retryMs, signal)
        continue
      }
      throw new JobFailure(`Could not connect to the server: ${message}`)
    }
  }
}

export function createJobFactory(deps: FactoryDeps): JobFactory {
  const lister =
    (accountId: string, bucket: string): ListKeys =>
    (prefix) =>
      deps.listKeys(accountId, bucket, prefix)

  /** Checked per item, so a deleted connection ends the job once instead of failing every item. */
  function client(accountId: string): S3Client {
    if (!deps.accountExists(accountId)) {
      throw new JobFailure('The connection used by this job no longer exists')
    }
    return deps.getClient(accountId)
  }

  function route(accountId: string, bucket: string, target: S3Location): CopyRoute {
    return {
      source: client(accountId),
      target: client(target.accountId),
      sameAccount: accountId === target.accountId,
      sourceBucket: bucket,
      targetBucket: target.bucket
    }
  }

  function importRuntime(spec: ImportSpec, wake: () => void): JobRuntime {
    deps.remote.onChange((id) => {
      if (id === spec.serverId) wake()
    })
    return {
      group: {
        key: `server:${spec.serverId}`,
        limit: () => {
          try {
            return deps.remote.pool(spec.serverId).transferLimit()
          } catch {
            // the server is gone: one slot is enough to fail the job
            return 1
          }
        }
      },
      run: async (item, ctx) =>
        runImport(
          () => serverLease(deps.remote, spec.serverId, ctx.signal),
          s3PutStream(client(spec.accountId), spec.bucket),
          item as QueueItem<ImportData>,
          ctx
        )
    }
  }

  function syncRuntime(
    spec: SyncSpec,
    conflict: ConflictMode,
    startAfter: string | undefined,
    wake: () => void
  ): JobRuntime {
    // a target folder inside the source must not be listed back as more work
    const targetInsideSource =
      spec.accountId === spec.target.accountId &&
      spec.bucket === spec.target.bucket &&
      spec.target.prefix !== spec.prefix &&
      spec.target.prefix.startsWith(spec.prefix)
    const source = listingSource({
      client: () => client(spec.accountId),
      bucket: spec.bucket,
      prefix: spec.prefix,
      startAfter,
      exclude: targetInsideSource ? spec.target.prefix : undefined,
      wake
    })
    // the whole prefix is counted alongside; until then the job shows no total. A count that
    // includes the target folder would overstate the job, so such a sync shows none at all
    void (async () => {
      if (targetInsideSource) return
      try {
        const totals = await countPrefix(client(spec.accountId), spec.bucket, spec.prefix)
        source.setTotals(totals.objects, totals.bytes)
        wake()
      } catch {
        // the sync still runs, only without a total
      }
    })()
    // one listing of the destination answers "already there with this size?" for every object
    let existing: Promise<Map<string, number>> | undefined
    const existingSizes = (): Promise<Map<string, number>> =>
      (existing ??= deps
        .listKeys(spec.target.accountId, spec.target.bucket, spec.target.prefix)
        .then((list) => new Map(list.map((o) => [o.key, o.size]))))

    return {
      source,
      onSettled: (index, ok) => source.settle(index, ok),
      async run(item, ctx) {
        const entry = item as QueueItem<SyncEntry>
        const targetKey = spec.target.prefix + entry.data.key.slice(spec.prefix.length)
        const sameObject =
          spec.accountId === spec.target.accountId &&
          spec.bucket === spec.target.bucket &&
          entry.data.key === targetKey
        if (sameObject) return 'skipped'
        if (conflict === 'skip' && (await existingSizes()).get(targetKey) === entry.size) {
          return 'skipped'
        }
        return runCopy(
          route(spec.accountId, spec.bucket, spec.target),
          { ...entry, data: { key: entry.data.key, targetKey } },
          ctx
        )
      }
    }
  }

  return {
    async plan(req, signal): Promise<PlannedJob> {
      switch (req.kind) {
        case 'import': {
          const lease = await deps.remote.pool(req.serverId).acquire('transfer', signal)
          let built: Awaited<ReturnType<typeof buildImportItems>>
          try {
            built = await buildImportItems(lease.fs, req.entries, req.prefix, signal)
          } catch (err) {
            lease.release(true)
            throw err
          }
          lease.release()
          const { items, skippedLinks } = built
          const existing = await existingTargets(
            targetChecks(req.prefix, items.map((i) => i.data.key)),
            s3Probe(client(req.accountId), req.bucket)
          )
          const clashing = items.filter((i) => existing.has(i.data.key))
          const spec: ImportSpec = { serverId: req.serverId, accountId: req.accountId, bucket: req.bucket, prefix: req.prefix }
          const from = deps.serverName(req.serverId) ?? 'server'
          const links = skippedLinks > 0 ? ` (${count(skippedLinks, 'link')} skipped)` : ''
          return {
            kind: 'import',
            title: `Import ${count(items.length, 'file')} from ${from} → ${at(req.bucket, req.prefix)}${links}`,
            target: { type: 's3', accountId: req.accountId, bucket: req.bucket, prefix: req.prefix },
            items,
            conflicts: clashing.map((i) => i.index),
            sample: clashing.slice(0, 5).map((i) => i.data.key),
            spec
          }
        }
        case 'upload': {
          const items = buildUploadItems(req.prefix, req.paths)
          const existing = await existingTargets(
            targetChecks(req.prefix, items.map((i) => i.data.key)),
            s3Probe(client(req.accountId), req.bucket)
          )
          const clashing = items.filter((i) => existing.has(i.data.key))
          const spec: UploadSpec = { accountId: req.accountId, bucket: req.bucket, prefix: req.prefix }
          return {
            kind: 'upload',
            title: `Upload ${count(items.length, 'file')} → ${at(req.bucket, req.prefix)}`,
            target: { type: 's3', accountId: req.accountId, bucket: req.bucket, prefix: req.prefix },
            items,
            conflicts: clashing.map((i) => i.index),
            sample: clashing.slice(0, 5).map((i) => i.data.key),
            spec
          }
        }
        case 'download': {
          const items = await buildDownloadItems(lister(req.accountId, req.bucket), req.entries)
          const existing = existingLocal(req.destDir, items.map((i) => i.data.rel))
          const clashing = items.filter((i) => existing.has(i.data.rel))
          const spec: DownloadSpec = { accountId: req.accountId, bucket: req.bucket, destDir: req.destDir }
          return {
            kind: 'download',
            title: `Download ${count(items.length, 'file')} → ${basename(req.destDir)}`,
            target: { type: 'local', dir: req.destDir },
            items,
            conflicts: clashing.map((i) => i.index),
            sample: clashing.slice(0, 5).map((i) => i.data.rel),
            spec
          }
        }
        case 'copy': {
          const items = await buildCopyItems(lister(req.accountId, req.bucket), req.entries, req.target.prefix)
          const existing = await existingTargets(
            targetChecks(req.target.prefix, items.map((i) => i.data.targetKey)),
            s3Probe(client(req.target.accountId), req.target.bucket)
          )
          const clashing = items.filter((i) => existing.has(i.data.targetKey))
          const spec: CopySpec = { accountId: req.accountId, bucket: req.bucket, target: req.target }
          return {
            kind: 'copy',
            title: `Copy ${count(items.length, 'object')} → ${at(req.target.bucket, req.target.prefix)}`,
            target: { type: 's3', ...req.target },
            items,
            conflicts: clashing.map((i) => i.index),
            sample: clashing.slice(0, 5).map((i) => i.data.targetKey),
            spec
          }
        }
        case 'sync': {
          const onto =
            req.accountId === req.target.accountId &&
            req.bucket === req.target.bucket &&
            req.prefix === req.target.prefix
          if (onto) throw new Error('Source and destination are identical')
          const spec: SyncSpec = { accountId: req.accountId, bucket: req.bucket, prefix: req.prefix, target: req.target }
          return {
            kind: 'sync',
            title: `Copy contents ${at(req.bucket, req.prefix)} → ${at(req.target.bucket, req.target.prefix)}`,
            target: { type: 's3', ...req.target },
            items: null,
            conflicts: [],
            sample: [],
            spec
          }
        }
      }
    },

    runtime(job, wake): JobRuntime {
      switch (job.kind) {
        case 'upload': {
          const s = job.spec as UploadSpec
          return {
            run: async (item, ctx) => runUpload(client(s.accountId), s.bucket, item as QueueItem<UploadData>, ctx)
          }
        }
        case 'download': {
          const s = job.spec as DownloadSpec
          return {
            run: async (item, ctx) =>
              runDownload(client(s.accountId), s.bucket, s.destDir, item as QueueItem<DownloadData>, ctx)
          }
        }
        case 'copy': {
          const s = job.spec as CopySpec
          return {
            run: async (item, ctx) =>
              runCopy(route(s.accountId, s.bucket, s.target), item as QueueItem<CopyData>, ctx)
          }
        }
        case 'sync':
          return syncRuntime(job.spec as SyncSpec, job.conflict, job.startAfter, wake)
        case 'import':
          return importRuntime(job.spec as ImportSpec, wake)
      }
    },

    async recheck(kind, spec, items): Promise<number[]> {
      switch (kind) {
        case 'upload': {
          const s = spec as UploadSpec
          const typed = items as QueueItem<UploadData>[]
          const existing = await existingTargets(
            targetChecks(s.prefix ?? '', typed.map((i) => i.data.key)),
            s3Probe(client(s.accountId), s.bucket)
          )
          return typed.filter((i) => existing.has(i.data.key)).map((i) => i.index)
        }
        case 'download': {
          const s = spec as DownloadSpec
          const typed = items as QueueItem<DownloadData>[]
          const existing = existingLocal(s.destDir, typed.map((i) => i.data.rel))
          return typed.filter((i) => existing.has(i.data.rel)).map((i) => i.index)
        }
        case 'copy': {
          const s = spec as CopySpec
          const typed = items as QueueItem<CopyData>[]
          const existing = await existingTargets(
            targetChecks(s.target.prefix, typed.map((i) => i.data.targetKey)),
            s3Probe(client(s.target.accountId), s.target.bucket)
          )
          return typed.filter((i) => existing.has(i.data.targetKey)).map((i) => i.index)
        }
        case 'import': {
          const s = spec as ImportSpec
          const typed = items as QueueItem<ImportData>[]
          const existing = await existingTargets(
            targetChecks(s.prefix, typed.map((i) => i.data.key)),
            s3Probe(client(s.accountId), s.bucket)
          )
          return typed.filter((i) => existing.has(i.data.key)).map((i) => i.index)
        }
        case 'sync':
          // a sync decides per object while it runs
          return []
      }
    }
  }
}
