import { describe, expect, it } from 'vitest'
import { FileInfo, FileType } from 'basic-ftp'
import { entriesFromFtp, isConnectionLimit } from './ftpFs'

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
