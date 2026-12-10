import { Transform, pipeline, type Readable } from 'node:stream'
import { Upload } from '@aws-sdk/lib-storage'
import type { S3Client } from '@aws-sdk/client-s3'
import type { RemoteRef } from '@shared/types'
import type { Lease } from './remote/pool'
import { isPlainName, parentRemote, type RemoteFs } from './remote/types'
import type { QueueItem, RunContext } from './transferQueue'
import { controllerFor } from './transferItems'

export interface ImportData {
  /** absolute path on the server */
  path: string
  /** object key in the target bucket */
  key: string
}

/** Uploads a stream of known size; injected so runImport needs no S3. */
export type PutStream = (key: string, body: Readable, size: number, ctx: RunContext) => Promise<void>

/** deeper than any real site; a server reporting a loop as plain folders stops here */
const MAX_DEPTH = 64

const cancelled = (): Error => Object.assign(new Error('Counting was cancelled'), { name: 'AbortError' })

/**
 * Expand a selection on the server into files. A selected folder keeps its own name; a
 * selected link is followed, links met inside a folder are skipped (no loops, no doubles).
 */
export async function buildImportItems(
  fs: RemoteFs,
  refs: RemoteRef[],
  prefix: string,
  signal?: AbortSignal
): Promise<{ items: QueueItem<ImportData>[]; skippedLinks: number }> {
  const items: QueueItem<ImportData>[] = []
  let skippedLinks = 0

  const add = (path: string, base: string, size: number): void => {
    const rel = path.slice(base === '/' ? 1 : base.length + 1)
    items.push({ index: items.length, name: rel, size, data: { path, key: `${prefix}${rel}` } })
  }

  async function walk(dir: string, base: string, depth = 0): Promise<void> {
    if (signal?.aborted) throw cancelled()
    if (depth > MAX_DEPTH) throw new Error(`${dir} is nested deeper than ${MAX_DEPTH} folders`)
    for (const entry of await fs.list(dir)) {
      if (!isPlainName(entry.name)) continue
      if (entry.type === 'link') skippedLinks++
      else if (entry.type === 'folder') await walk(entry.path, base, depth + 1)
      else add(entry.path, base, entry.size)
    }
  }

  for (const ref of refs) {
    if (signal?.aborted) throw cancelled()
    const base = parentRemote(ref.path)
    const resolved = await fs.stat(ref.path)
    if (resolved.type === 'folder') await walk(ref.path, base)
    else add(ref.path, base, resolved.size)
  }
  return { items, skippedLinks }
}

/**
 * Counts what passes and fails the stream, before it ends, when the count is not the size
 * listed while planning: the upload then never completes with a truncated or grown file.
 */
export function sizeGuard(expected: number, onProgress?: (loaded: number) => void): Transform {
  let seen = 0
  const changed = (): Error => new Error('File changed during transfer')
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      seen += chunk.length
      if (seen > expected) return cb(changed())
      onProgress?.(seen)
      cb(null, chunk)
    },
    flush(cb) {
      cb(seen === expected ? undefined : changed())
    }
  })
}

export async function runImport(
  lease: () => Promise<Lease>,
  put: PutStream,
  item: QueueItem<ImportData>,
  ctx: RunContext
): Promise<'done'> {
  const held = await lease()
  let ok = false
  try {
    const source = await held.fs.read(item.data.path, ctx.signal)
    const guard = sizeGuard(item.size, ctx.onProgress)
    // pipeline tears the server stream down when the guard or the upload fails
    pipeline(source, guard, () => undefined)
    await put(item.data.key, guard, item.size, ctx)
    ok = true
    return 'done'
  } finally {
    // a connection whose transfer broke off is in an unknown state: never reuse it
    held.release(!ok)
  }
}

export function s3PutStream(client: S3Client, bucket: string): PutStream {
  return async (key, body, size, ctx) => {
    const upload = new Upload({
      client,
      params: { Bucket: bucket, Key: key, Body: body },
      queueSize: 4,
      // stay under the 10k part limit for very large files
      partSize: Math.max(8 * 1024 * 1024, Math.ceil(size / 9000)),
      leavePartsOnError: false,
      abortController: controllerFor(ctx.signal)
    })
    await upload.done()
  }
}
