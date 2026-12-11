import type { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { FileInfo, FileType } from 'basic-ftp'
import { downloadStream, entriesFromFtp, isConnectionLimit } from './ftpFs'

function info(name: string, type: FileType, size = 0, modifiedAt?: Date): FileInfo {
  const f = new FileInfo(name)
  f.type = type
  f.size = size
  f.modifiedAt = modifiedAt
  return f
}

describe('entriesFromFtp', () => {
  it('maps files, folders and links below the listed folder', () => {
    const when = new Date('2026-05-01T10:00:00Z')
    const out = entriesFromFtp('/www', [
      info('index.html', FileType.File, 120, when),
      info('img', FileType.Directory),
      info('current', FileType.SymbolicLink)
    ])
    expect(out).toEqual([
      { name: 'index.html', path: '/www/index.html', type: 'file', size: 120, modified: when.toISOString() },
      { name: 'img', path: '/www/img', type: 'folder', size: 0 },
      { name: 'current', path: '/www/current', type: 'link', size: 0 }
    ])
  })

  it('drops the . and .. entries some servers list', () => {
    expect(entriesFromFtp('/', [info('.', FileType.Directory), info('..', FileType.Directory), info('a', FileType.File, 1)]))
      .toEqual([{ name: 'a', path: '/a', type: 'file', size: 1 }])
  })

  it('treats entries of unknown type as files', () => {
    expect(entriesFromFtp('/', [info('odd', FileType.Unknown, 3)])[0].type).toBe('file')
  })
})

describe('isConnectionLimit', () => {
  it('recognises a 421 reply and the usual wordings', () => {
    expect(isConnectionLimit(Object.assign(new Error('421 Service not available'), { code: 421 }))).toBe(true)
    expect(isConnectionLimit(new Error('530 Too many connections (2) from this IP'))).toBe(true)
    expect(isConnectionLimit(new Error('421 Too Many Users - try again later'))).toBe(true)
  })

  it('recognises ProFTPD saying it has reached its maximum', () => {
    expect(isConnectionLimit(new Error('530 Sorry, the maximum number of clients (2) from your host are already connected.'))).toBe(true)
    expect(isConnectionLimit(new Error('530 Sorry, the maximum number of allowed clients (10) are already connected.'))).toBe(true)
    expect(isConnectionLimit(new Error('530 Sorry, the maximum number of connections (3) for your host are already connected.'))).toBe(true)
    expect(isConnectionLimit(new Error('530 Login incorrect.'))).toBe(false)
  })

  it('leaves other failures alone', () => {
    expect(isConnectionLimit(Object.assign(new Error('530 Login incorrect.'), { code: 530 }))).toBe(false)
    expect(isConnectionLimit(new Error('connect ECONNREFUSED'))).toBe(false)
    expect(isConnectionLimit('nope')).toBe(false)
  })
})

describe('downloadStream', () => {
  async function collect(stream: Readable): Promise<string> {
    let text = ''
    for await (const chunk of stream) text += String(chunk)
    return text
  }

  it('ends only once the server has confirmed the transfer, so the connection is free again', async () => {
    let confirm!: () => void
    const confirmed = new Promise<void>((resolve) => (confirm = resolve))
    const out = downloadStream(async (dest) => {
      dest.end('hello')
      // the data connection is done; the server's "226 Transfer complete" is still on its way
      await confirmed
    })
    let ended = false
    const text = collect(out).then((t) => {
      ended = true
      return t
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(ended).toBe(false)
    confirm()
    expect(await text).toBe('hello')
  })

  it('passes a failed transfer on to the reader', async () => {
    const out = downloadStream(async (dest) => {
      dest.write('part')
      throw new Error('550 Failed to open file')
    })
    await expect(collect(out)).rejects.toThrow('550 Failed to open file')
  })

  it('stops the transfer when the reader gives up', async () => {
    let seen: Error | undefined
    const out = downloadStream(
      (dest) =>
        new Promise((_, reject) => {
          dest.write('part')
          dest.on('error', reject).on('close', () => reject(new Error('destination closed')))
        }).catch((err: Error) => {
          seen = err
          throw err
        })
    )
    out.on('error', () => undefined)
    out.destroy(new Error('upload failed'))
    await new Promise((r) => setTimeout(r, 20))
    expect(seen).toBeDefined()
  })
})
