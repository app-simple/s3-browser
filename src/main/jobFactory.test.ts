import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { S3Client } from '@aws-sdk/client-s3'
import { describe, expect, it } from 'vitest'
import { createJobFactory, serverLease } from './jobFactory'
import { JobFailure } from './transferQueue'
import { mkdirSync } from 'node:fs'
import { fakeS3 } from './testing/fakeS3'
import { fakeRemote } from './testing/fakeRemote'
import { createRemoteRegistry } from './remote/registry'
import { HostKeyMismatchError } from './remote/types'

/** for factories that never import from a server */
const noRemote = {
  remote: createRemoteRegistry({
    getServer: () => undefined,
    secrets: () => ({}),
    readKeyFile: () => Buffer.alloc(0),
    openFtp: () => Promise.reject(new Error('unused')),
    openSftp: () => Promise.reject(new Error('unused'))
  }),
  serverName: () => undefined
}

const factory = (accountExists = true) =>
  createJobFactory({
    // an empty bucket: planning an upload now asks S3 whether its targets exist
    getClient: () => fakeS3([]) as unknown as S3Client,
    accountExists: () => accountExists,
    listKeys: async () => [],
    ...noRemote
  })

describe('job factory', () => {
  it('plans an upload of the picked files into the open folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's3b-'))
    writeFileSync(join(dir, 'a.txt'), 'aa')
    writeFileSync(join(dir, 'b.txt'), 'bbb')

    const planned = await factory().plan({
      kind: 'upload',
      accountId: 'acc',
      bucket: 'b',
      prefix: 'p/',
      paths: [join(dir, 'a.txt'), join(dir, 'b.txt')]
    })

    expect(planned.title).toBe('Upload 2 files → b/p/')
    expect(planned.target).toEqual({ type: 's3', accountId: 'acc', bucket: 'b', prefix: 'p/' })
    expect(planned.items?.map((i) => [i.name, i.size])).toEqual([
      ['a.txt', 2],
      ['b.txt', 3]
    ])
  })

  it('refuses to sync a folder onto itself', async () => {
    await expect(
      factory().plan({
        kind: 'sync',
        accountId: 'a',
        bucket: 'b',
        prefix: 'x/',
        target: { accountId: 'a', bucket: 'b', prefix: 'x/' }
      })
    ).rejects.toThrow('Source and destination are identical')
  })

  it('fails a job whose connection was deleted as a whole', async () => {
    const runtime = factory(false).runtime(
      { id: 'j', kind: 'upload', spec: { accountId: 'gone', bucket: 'b' }, conflict: 'overwrite' },
      () => {}
    )

    await expect(
      runtime.run(
        { index: 0, name: 'a', size: 1, data: { file: '/x', key: 'a' } },
        { signal: new AbortController().signal, onProgress: () => {} }
      )
    ).rejects.toBeInstanceOf(JobFailure)
  })

  it('finds upload targets that already exist without listing the folder', async () => {
    const s3 = fakeS3([{ key: 'p/a.txt', size: 2 }])
    const dir = mkdtempSync(join(tmpdir(), 's3b-'))
    writeFileSync(join(dir, 'a.txt'), 'aa')
    writeFileSync(join(dir, 'b.txt'), 'bb')
    const withS3 = createJobFactory({
      getClient: () => s3 as unknown as S3Client,
      accountExists: () => true,
      listKeys: async () => [],
      ...noRemote
    })

    const planned = await withS3.plan({
      kind: 'upload',
      accountId: 'acc',
      bucket: 'b',
      prefix: 'p/',
      paths: [join(dir, 'a.txt'), join(dir, 'b.txt')]
    })

    expect(planned.conflicts).toEqual([0])
    expect(planned.sample).toEqual(['p/a.txt'])
    expect(s3.requests.map((r) => r.command)).toEqual(['head', 'head'])
  })

  it('finds download targets that already exist in the chosen folder', async () => {
    const dest = mkdtempSync(join(tmpdir(), 's3b-'))
    mkdirSync(join(dest, 'k'))
    writeFileSync(join(dest, 'x.jpg'), 'x')

    const planned = await factory().plan({
      kind: 'download',
      accountId: 'acc',
      bucket: 'b',
      entries: [
        { key: 'k/x.jpg', type: 'file', size: 1 },
        { key: 'k/y.jpg', type: 'file', size: 1 }
      ],
      destDir: dest
    })

    expect(planned.conflicts).toEqual([0])
    expect(planned.sample).toEqual(['x.jpg'])
  })

  it('checks a copy of one file into a large bucket with a single HEAD', async () => {
    const big = Array.from({ length: 3000 }, (_, i) => ({ key: `obj-${i}`, size: 1 }))
    const s3 = fakeS3(big)
    const withS3 = createJobFactory({
      getClient: () => s3 as unknown as S3Client,
      accountExists: () => true,
      listKeys: async () => [],
      ...noRemote
    })

    await withS3.plan({
      kind: 'copy',
      accountId: 'acc',
      bucket: 'src',
      entries: [{ key: 'docs/report.pdf', type: 'file', size: 1 }],
      target: { accountId: 'acc', bucket: 'b', prefix: '' }
    })

    expect(s3.requests.map((r) => r.command)).toEqual(['head'])
  })

  it('checks the targets of remaining upload items again', async () => {
    const s3 = fakeS3([{ key: 'p/b.txt', size: 2 }])
    const withS3 = createJobFactory({
      getClient: () => s3 as unknown as S3Client,
      accountExists: () => true,
      listKeys: async () => [],
      ...noRemote
    })

    const exists = await withS3.recheck!('upload', { accountId: 'acc', bucket: 'b', prefix: 'p/' }, [
      { index: 4, name: 'a.txt', size: 2, data: { file: '/a.txt', key: 'p/a.txt' } },
      { index: 5, name: 'b.txt', size: 2, data: { file: '/b.txt', key: 'p/b.txt' } }
    ])

    expect(exists).toEqual([5])
  })

  it('keeps a sync into a folder of the same bucket from copying its own copies', async () => {
    const s3 = fakeS3([
      { key: 'a/x', size: 1 },
      { key: 'backups/a/x', size: 1 }
    ])
    const withS3 = createJobFactory({
      getClient: () => s3 as unknown as S3Client,
      accountExists: () => true,
      listKeys: async () => [],
      ...noRemote
    })
    const runtime = withS3.runtime(
      {
        id: 'j',
        kind: 'sync',
        spec: { accountId: 'acc', bucket: 'b', prefix: '', target: { accountId: 'acc', bucket: 'b', prefix: 'backups/' } },
        conflict: 'overwrite'
      },
      () => {}
    )

    const keys: string[] = []
    for (let guard = 0; guard < 20; guard++) {
      const took = runtime.source!.take()
      if ('item' in took) keys.push((took.item.data as { key: string }).key)
      else if ('exhausted' in took) break
      else await new Promise((r) => setTimeout(r, 0))
    }

    expect(keys).toEqual(['a/x'])
  })
})

describe('import jobs', () => {
  const servers = [{ id: 's1', name: 'Web', protocol: 'ftp' as const }]

  function importFactory(opts: { existing?: string[]; serverGone?: boolean; openError?: Error } = {}) {
    const remote = fakeRemote({ '/www/a.txt': 'aa', '/www/b.txt': 'bbb' })
    const registry = createRemoteRegistry({
      getServer: (id) =>
        opts.serverGone
          ? undefined
          : servers
              .filter((s) => s.id === id)
              .map((s) => ({ ...s, host: 'h', port: 21, username: 'u', auth: 'password' as const, hasPassword: true, hasPassphrase: false, createdAt: 0 }))[0],
      secrets: () => ({ password: 'pw' }),
      readKeyFile: () => Buffer.alloc(0),
      openFtp: async () => {
        if (opts.openError) throw opts.openError
        return remote.open()
      },
      openSftp: async () => remote.open()
    })
    return createJobFactory({
      getClient: () => fakeS3((opts.existing ?? []).map((key) => ({ key, size: 1 }))) as unknown as S3Client,
      accountExists: () => true,
      listKeys: async () => [],
      remote: registry,
      serverName: (id) => servers.find((s) => s.id === id)?.name
    })
  }

  const request = {
    kind: 'import' as const,
    serverId: 's1',
    entries: [{ path: '/www', type: 'folder' as const }],
    accountId: 'acc',
    bucket: 'b',
    prefix: 'site/'
  }

  it('plans the files on the server with their bucket keys', async () => {
    const planned = await importFactory().plan(request)
    expect(planned.kind).toBe('import')
    expect(planned.title).toBe('Import 2 files from Web → b/site/')
    expect(planned.target).toEqual({ type: 's3', accountId: 'acc', bucket: 'b', prefix: 'site/' })
    expect(planned.items?.map((i) => (i.data as { key: string }).key)).toEqual(['site/www/a.txt', 'site/www/b.txt'])
    expect(planned.spec).toEqual({ serverId: 's1', accountId: 'acc', bucket: 'b', prefix: 'site/' })
  })

  it('finds targets that already exist', async () => {
    const planned = await importFactory({ existing: ['site/www/b.txt'] }).plan(request)
    expect(planned.conflicts).toEqual([1])
    expect(planned.sample).toEqual(['site/www/b.txt'])
  })

  it('checks the targets again before resuming', async () => {
    const f = importFactory({ existing: ['site/www/a.txt'] })
    const planned = await f.plan(request)
    expect(await f.recheck?.('import', planned.spec, planned.items ?? [])).toEqual([0])
  })

  it('belongs to a group per server', () => {
    const runtime = importFactory().runtime(
      { id: 'j', kind: 'import', spec: { serverId: 's1', accountId: 'acc', bucket: 'b', prefix: '' }, conflict: 'overwrite' },
      () => {}
    )
    expect(runtime.group?.key).toBe('server:s1')
    expect(runtime.group?.limit()).toBe(4)
  })

  it('fails the whole job when its server connection was deleted', async () => {
    const runtime = importFactory({ serverGone: true }).runtime(
      { id: 'j', kind: 'import', spec: { serverId: 's1', accountId: 'acc', bucket: 'b', prefix: '' }, conflict: 'overwrite' },
      () => {}
    )
    const run = runtime.run(
      { index: 0, name: 'a.txt', size: 2, data: { path: '/www/a.txt', key: 'a.txt' } },
      { signal: new AbortController().signal, onProgress: () => {} }
    )
    await expect(run).rejects.toBeInstanceOf(JobFailure)
    await expect(run).rejects.toThrow('The server connection used by this job no longer exists')
  })

  describe('server lease', () => {
    const server = { id: 's1', name: 'Web', protocol: 'ftp' as const, host: 'h', port: 21, username: 'u', auth: 'password' as const, hasPassword: true, hasPassphrase: false, createdAt: 0 }
    function registryWith(openFtp: () => Promise<ReturnType<ReturnType<typeof fakeRemote>['open']> extends Promise<infer T> ? T : never>) {
      return createRemoteRegistry({
        getServer: (id) => (id === 's1' ? server : undefined),
        secrets: () => ({ password: 'pw' }),
        readKeyFile: () => Buffer.alloc(0),
        openFtp,
        openSftp: openFtp
      })
    }
    const signal = new AbortController().signal

    it('ends the whole job once when the server refuses the login, after one more try', async () => {
      let tries = 0
      const reg = registryWith(async () => {
        tries++
        throw new Error('530 Login incorrect.')
      })
      const lease = serverLease(reg, 's1', signal, 0)
      await expect(lease).rejects.toBeInstanceOf(JobFailure)
      await expect(lease).rejects.toThrow('530 Login incorrect.')
      expect(tries).toBe(2)
    })

    it('rides out one failed attempt, such as a brief network drop', async () => {
      const remote = fakeRemote({ '/a.txt': 'a' })
      let tries = 0
      const reg = registryWith(async () => {
        if (++tries === 1) throw new Error('connect ETIMEDOUT')
        return remote.open()
      })
      const lease = await serverLease(reg, 's1', signal, 0)
      expect(await lease.fs.list('/')).toHaveLength(1)
      lease.release()
    })

    it('moves to the new connections when the server was edited while it waited', async () => {
      const remote = fakeRemote({ '/a.txt': 'a' })
      let release!: () => void
      let first = true
      const reg = registryWith(async () => {
        if (first) {
          first = false
          await new Promise<void>((r) => (release = r))
        }
        return remote.open()
      })
      const lease = serverLease(reg, 's1', signal, 0)
      await new Promise((r) => setTimeout(r, 0))
      reg.invalidate('s1')
      release()
      const got = await lease
      expect(await got.fs.list('/')).toHaveLength(1)
      got.release()
    })

    it('ends the job with the deleted-server message when the server was deleted while it waited', async () => {
      let gone = false
      let release!: () => void
      const reg = createRemoteRegistry({
        getServer: (id) => (id === 's1' && !gone ? server : undefined),
        secrets: () => ({ password: 'pw' }),
        readKeyFile: () => Buffer.alloc(0),
        openFtp: async () => {
          await new Promise<void>((r) => (release = r))
          return fakeRemote({}).open()
        },
        openSftp: async () => fakeRemote({}).open()
      })
      const lease = serverLease(reg, 's1', signal, 0)
      await new Promise((r) => setTimeout(r, 0))
      gone = true
      reg.invalidate('s1')
      release()
      await expect(lease).rejects.toBeInstanceOf(JobFailure)
      await expect(lease).rejects.toThrow('The server connection used by this job no longer exists')
    })
  })

  it('fails the whole job when the host key changed', async () => {
    const runtime = importFactory({ openError: new HostKeyMismatchError('SHA256:new', 'SHA256:old') }).runtime(
      { id: 'j', kind: 'import', spec: { serverId: 's1', accountId: 'acc', bucket: 'b', prefix: '' }, conflict: 'overwrite' },
      () => {}
    )
    const run = runtime.run(
      { index: 0, name: 'a.txt', size: 2, data: { path: '/www/a.txt', key: 'a.txt' } },
      { signal: new AbortController().signal, onProgress: () => {} }
    )
    await expect(run).rejects.toBeInstanceOf(JobFailure)
  })
})
