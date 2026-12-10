import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeRemote } from '../testing/fakeRemote'
import { createPool, PoolClosedError, type Lease } from './pool'

const tree = { '/a.txt': 'hello' }
const flush = () => new Promise((r) => setTimeout(r, 0))

/** resolves to the lease, or to "pending" if it is still waiting after a tick */
async function state(p: Promise<Lease>): Promise<Lease | 'pending'> {
  return Promise.race([p, flush().then(() => 'pending' as const)])
}

afterEach(() => {
  vi.useRealTimers()
})

describe('pool', () => {
  it('opens connections up to the maximum and reuses released ones', async () => {
    const server = fakeRemote(tree)
    const pool = createPool({ open: server.open, maxConnections: 2, perConnection: 1, idleMs: 60_000 })
    const a = await pool.acquire('transfer')
    const b = await pool.acquire('transfer')
    const c = pool.acquire('transfer')
    expect(await state(c)).toBe('pending')
    a.release()
    expect(await c).toBeDefined()
    expect(server.opened).toBe(2)
    b.release()
  })

  it('opens a new connection instead of handing out one the server dropped while idle', async () => {
    const server = fakeRemote(tree)
    const pool = createPool({ open: server.open, maxConnections: 1, perConnection: 4, idleMs: 60_000 })
    ;(await pool.acquire('browse')).release()
    server.dropConnections()
    const lease = await pool.acquire('browse')
    const listed = await Promise.race([lease.fs.list('/'), flush().then(() => 'no answer')])
    expect(listed).not.toBe('no answer')
    expect(server.opened).toBe(2)
    lease.release()
  })

  it('keeps an SFTP connection that other leases still use when one of them breaks', async () => {
    const server = fakeRemote(tree)
    const pool = createPool({ open: server.open, maxConnections: 1, perConnection: 4, idleMs: 60_000 })
    const a = await pool.acquire('transfer')
    const b = await pool.acquire('transfer')
    a.release(true)
    expect(server.closed).toBe(0)
    expect(await b.fs.list('/')).toHaveLength(1)
    b.release()
  })

  it('still closes a broken FTP connection, which runs one operation at a time', async () => {
    const server = fakeRemote(tree)
    const pool = createPool({ open: server.open, maxConnections: 2, perConnection: 1, idleMs: 60_000 })
    ;(await pool.acquire('transfer')).release(true)
    expect(server.closed).toBe(1)
  })

  it('waits for a free connection when the server is full before anything opened', async () => {
    vi.useFakeTimers()
    const server = fakeRemote(tree, { maxConnections: 1 })
    // another pool, e.g. the one replaced after the server was edited, holds the only connection
    const old = createPool({ open: server.open, maxConnections: 1, perConnection: 1, idleMs: 60_000 })
    const held = await old.acquire('transfer')
    const pool = createPool({ open: server.open, maxConnections: 4, perConnection: 1, idleMs: 60_000 })
    let outcome = 'pending'
    const waiting = pool.acquire('transfer').then(
      (l) => ((outcome = 'leased'), l),
      (e: Error) => ((outcome = e.message), undefined)
    )
    await vi.advanceTimersByTimeAsync(10)
    expect(outcome).toBe('pending')
    held.release()
    old.retire()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(outcome).toBe('leased')
    ;(await waiting)?.release()
  })

  it('stops opening more connections once the server refused one while others work', async () => {
    const server = fakeRemote(tree, { refuseBeyond: 1 })
    const pool = createPool({ open: server.open, maxConnections: 4, perConnection: 1, idleMs: 60_000 })
    const a = await pool.acquire('transfer')
    const b = pool.acquire('transfer')
    await flush()
    expect(pool.transferLimit()).toBe(1)
    a.release()
    ;(await b).release()
    const c = await pool.acquire('transfer')
    c.release()
    expect(server.attempts).toBe(2)
  })

  it('tells waiting requests the pool was replaced, so they can move to the new one', async () => {
    const pool = createPool({ open: fakeRemote(tree).open, maxConnections: 1, perConnection: 1, idleMs: 60_000 })
    const held = await pool.acquire('transfer')
    const waiting = pool.acquire('transfer')
    pool.retire()
    await expect(waiting).rejects.toBeInstanceOf(PoolClosedError)
    held.release()
  })

  it('gives a waiting browse request the next free slot before transfers', async () => {
    const pool = createPool({ open: fakeRemote(tree).open, maxConnections: 1, perConnection: 1, idleMs: 60_000 })
    const held = await pool.acquire('transfer')
    const order: string[] = []
    const transfer = pool.acquire('transfer').then((l) => (order.push('transfer'), l))
    const browse = pool.acquire('browse').then((l) => (order.push('browse'), l))
    held.release()
    ;(await browse).release()
    await transfer
    expect(order).toEqual(['browse', 'transfer'])
  })

  it('keeps one slot for browsing while it is active and the server allows two', () => {
    const pool = createPool({ open: fakeRemote(tree).open, maxConnections: 4, perConnection: 1, idleMs: 60_000 })
    expect(pool.transferLimit()).toBe(4)
    pool.setBrowsing(true)
    expect(pool.transferLimit()).toBe(3)
    pool.setBrowsing(false)
    expect(pool.transferLimit()).toBe(4)
  })

  it('shares the only connection between browse and transfer', async () => {
    const server = fakeRemote(tree, { maxConnections: 1 })
    const pool = createPool({ open: server.open, maxConnections: 4, perConnection: 1, idleMs: 60_000 })
    pool.setBrowsing(true)
    const transfer = await pool.acquire('transfer')
    const browse = pool.acquire('browse')
    expect(await state(browse)).toBe('pending')
    expect(pool.transferLimit()).toBe(1)
    transfer.release()
    expect(await browse).toBeDefined()
    expect(server.opened).toBe(1)
  })

  it('shrinks to what worked when the server refuses more', async () => {
    const server = fakeRemote(tree, { maxConnections: 2 })
    const pool = createPool({ open: server.open, maxConnections: 4, perConnection: 1, idleMs: 60_000 })
    const changed = vi.fn()
    pool.onChange(changed)
    const a = await pool.acquire('transfer')
    await pool.acquire('transfer')
    const c = pool.acquire('transfer')
    expect(await state(c)).toBe('pending')
    expect(pool.transferLimit()).toBe(2)
    expect(changed).toHaveBeenCalled()
    a.release()
    expect(await c).toBeDefined()
    pool.setBrowsing(true)
    expect(pool.transferLimit()).toBe(1)
  })

  it('fails when not even the first connection opens', async () => {
    const pool = createPool({
      open: fakeRemote(tree, { failOpen: new Error('530 Login incorrect') }).open,
      maxConnections: 4,
      perConnection: 1,
      idleMs: 60_000
    })
    await expect(pool.acquire('transfer')).rejects.toThrow('530 Login incorrect')
  })

  it('closes a broken connection instead of reusing it', async () => {
    const server = fakeRemote(tree)
    const pool = createPool({ open: server.open, maxConnections: 1, perConnection: 1, idleMs: 60_000 })
    ;(await pool.acquire('transfer')).release(true)
    await flush()
    expect(server.closed).toBe(1)
    await pool.acquire('transfer')
    expect(server.opened).toBe(2)
  })

  it('closes idle connections after idleMs', async () => {
    vi.useFakeTimers()
    const server = fakeRemote(tree)
    const pool = createPool({ open: server.open, maxConnections: 1, perConnection: 1, idleMs: 60_000 })
    ;(await pool.acquire('transfer')).release()
    await vi.advanceTimersByTimeAsync(59_000)
    expect(server.closed).toBe(0)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(server.closed).toBe(1)
  })

  it('rejects a waiting acquire when its signal aborts', async () => {
    const pool = createPool({ open: fakeRemote(tree).open, maxConnections: 1, perConnection: 1, idleMs: 60_000 })
    await pool.acquire('transfer')
    const controller = new AbortController()
    const waiting = pool.acquire('transfer', controller.signal)
    controller.abort()
    await expect(waiting).rejects.toThrow(/abort/i)
  })

  it('serves several operations over one SFTP-style connection', async () => {
    const server = fakeRemote(tree)
    const pool = createPool({ open: server.open, maxConnections: 1, perConnection: 4, idleMs: 60_000 })
    const leases = await Promise.all([1, 2, 3, 4].map(() => pool.acquire('transfer')))
    expect(leases).toHaveLength(4)
    expect(server.opened).toBe(1)
    expect(await state(pool.acquire('transfer'))).toBe('pending')
  })

  it('rejects waiting requests and closes every connection on close', async () => {
    const server = fakeRemote(tree)
    const pool = createPool({ open: server.open, maxConnections: 1, perConnection: 1, idleMs: 60_000 })
    await pool.acquire('transfer')
    const waiting = pool.acquire('transfer')
    await pool.close()
    await expect(waiting).rejects.toThrow('closed')
    expect(server.closed).toBe(1)
  })

  it('lets running transfers finish when retired, then closes their connections', async () => {
    const server = fakeRemote(tree)
    const pool = createPool({ open: server.open, maxConnections: 2, perConnection: 1, idleMs: 60_000 })
    const busy = await pool.acquire('transfer')
    ;(await pool.acquire('transfer')).release()
    pool.retire()
    await flush()
    expect(server.closed).toBe(1)
    await expect(pool.acquire('transfer')).rejects.toThrow('closed')
    busy.release()
    await flush()
    expect(server.closed).toBe(2)
  })
})
