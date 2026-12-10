import { describe, expect, it } from 'vitest'
import { Readable } from 'node:stream'
import { fakeRemote, type FakeTree } from './testing/fakeRemote'
import { createPool } from './remote/pool'
import type { RemoteFs } from './remote/types'
import { buildImportItems, runImport, sizeGuard, type ImportData, type PutStream } from './importJob'
import type { QueueItem, RunContext } from './transferQueue'

async function fsOf(tree: FakeTree): Promise<RemoteFs> {
  return fakeRemote(tree).open()
}

const ctx = (signal = new AbortController().signal, progress: number[] = []): RunContext => ({
  signal,
  onProgress: (n) => progress.push(n)
})

/** reads the body to the end, as an upload does; records whether it got there cleanly */
function fakePut() {
  const seen = { completed: false, bytes: 0, keys: [] as string[] }
  const put: PutStream = async (key, body) => {
    seen.keys.push(key)
    for await (const chunk of body) seen.bytes += (chunk as Buffer).length
    seen.completed = true
  }
  return { put, seen }
}

describe('buildImportItems', () => {
  it("keeps the selected folder's name", async () => {
    const fs = await fsOf({ '/www/img/a.png': 'aa', '/www/img/sub/b.png': 'bbb' })
    const { items } = await buildImportItems(fs, [{ path: '/www/img', type: 'folder' }], 'site/')
    expect(items.map((i) => [i.name, i.data.key, i.data.path, i.size])).toEqual([
      ['img/a.png', 'site/img/a.png', '/www/img/a.png', 2],
      ['img/sub/b.png', 'site/img/sub/b.png', '/www/img/sub/b.png', 3]
    ])
    expect(items.map((i) => i.index)).toEqual([0, 1])
  })

  it('follows a selected link and skips links inside', async () => {
    const fs = await fsOf({
      '/www': { link: '/public_html' },
      '/public_html/index.html': '<html>',
      '/public_html/loop': { link: '/public_html' }
    })
    const out = await buildImportItems(fs, [{ path: '/www', type: 'link' }], 'site/')
    expect(out.items.map((i) => i.data.key)).toEqual(['site/www/index.html'])
    expect(out.skippedLinks).toBe(1)
  })

  it('uses a selected file as is', async () => {
    const fs = await fsOf({ '/data/report.pdf': 'pdf' })
    const { items } = await buildImportItems(fs, [{ path: '/data/report.pdf', type: 'file' }], '')
    expect(items).toEqual([{ index: 0, name: 'report.pdf', size: 3, data: { path: '/data/report.pdf', key: 'report.pdf' } }])
  })

  /** a server that answers whatever it likes */
  const rogue = (list: RemoteFs['list']): RemoteFs => ({
    list,
    stat: async () => ({ type: 'folder', size: 0 }),
    read: async () => Readable.from([]),
    alive: () => true,
    close: async () => undefined
  })
  const entry = (dir: string, name: string, type: 'file' | 'folder' = 'file') => ({
    name,
    path: `${dir}/${name}`,
    type,
    size: 1
  })

  it('skips names a server should never send, so no key leaves the chosen folder', async () => {
    const fs = rogue(async (dir) =>
      dir === '/www' ? ['ok.txt', '..', '.', '', '../../escape.txt', 'a/b.txt', 'nul\0.txt'].map((n) => entry(dir, n)) : []
    )
    const { items } = await buildImportItems(fs, [{ path: '/www', type: 'folder' }], 'site/')
    expect(items.map((i) => i.data.key)).toEqual(['site/www/ok.txt'])
  })

  it('refuses folders nested without end instead of walking forever', async () => {
    const fs = rogue(async (dir) => [entry(dir, 'd', 'folder')])
    await expect(buildImportItems(fs, [{ path: '/www', type: 'folder' }], '')).rejects.toThrow('nested deeper than')
  })

  it('stops planning when the signal aborts', async () => {
    const fs = await fsOf({ '/a/b.txt': 'b' })
    const controller = new AbortController()
    controller.abort()
    await expect(buildImportItems(fs, [{ path: '/a', type: 'folder' }], '', controller.signal)).rejects.toThrow(
      'Counting was cancelled'
    )
  })
})

describe('sizeGuard', () => {
  it('passes exactly the expected bytes', async () => {
    const chunks: Buffer[] = []
    for await (const c of Readable.from([Buffer.from('abc'), Buffer.from('de')]).pipe(sizeGuard(5))) chunks.push(c)
    expect(Buffer.concat(chunks).toString()).toBe('abcde')
  })
})

describe('runImport', () => {
  const item = (size: number): QueueItem<ImportData> => ({
    index: 0,
    name: 'a.txt',
    size,
    data: { path: '/a.txt', key: 'in/a.txt' }
  })

  async function setup(content: string) {
    const server = fakeRemote({ '/a.txt': content })
    const pool = createPool({ open: server.open, maxConnections: 1, perConnection: 1, idleMs: 60_000 })
    return { server, lease: () => pool.acquire('transfer') }
  }

  it('streams the file into the bucket and reports progress', async () => {
    const { lease } = await setup('hello')
    const { put, seen } = fakePut()
    const progress: number[] = []
    await expect(runImport(lease, put, item(5), ctx(undefined, progress))).resolves.toBe('done')
    expect(seen).toMatchObject({ completed: true, bytes: 5, keys: ['in/a.txt'] })
    expect(progress.at(-1)).toBe(5)
  })

  it('fails before the upload completes when fewer bytes arrive', async () => {
    const { lease } = await setup('hel')
    const { put, seen } = fakePut()
    await expect(runImport(lease, put, item(5), ctx())).rejects.toThrow('File changed during transfer')
    expect(seen.completed).toBe(false)
  })

  it('fails before the upload completes when more bytes arrive', async () => {
    const { lease } = await setup('hello world')
    const { put, seen } = fakePut()
    await expect(runImport(lease, put, item(5), ctx())).rejects.toThrow('File changed during transfer')
    expect(seen.completed).toBe(false)
  })

  it('releases the lease intact after success', async () => {
    const { lease, server } = await setup('hello')
    await runImport(lease, fakePut().put, item(5), ctx())
    await runImport(lease, fakePut().put, item(5), ctx())
    expect(server.opened).toBe(1)
  })

  it('releases the lease as broken when the transfer fails', async () => {
    const { lease, server } = await setup('hel')
    await expect(runImport(lease, fakePut().put, item(5), ctx())).rejects.toThrow()
    await new Promise((r) => setTimeout(r, 0))
    expect(server.closed).toBe(1)
  })

  it('releases the lease as broken when the transfer is aborted', async () => {
    const { lease, server } = await setup('hello')
    const controller = new AbortController()
    const put: PutStream = async () => {
      controller.abort()
      throw new Error('aborted')
    }
    await expect(runImport(lease, put, item(5), ctx(controller.signal))).rejects.toThrow()
    await new Promise((r) => setTimeout(r, 0))
    expect(server.closed).toBe(1)
  })
})
