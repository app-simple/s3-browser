import { describe, expect, it } from 'vitest'
import { parseJobRequest } from './jobRequest'

const absFile = process.platform === 'win32' ? 'C:\\data\\a.txt' : '/data/a.txt'
const absDir = process.platform === 'win32' ? 'C:\\dl' : '/dl'

describe('parseJobRequest', () => {
  it('accepts a well-formed upload', () => {
    const req = { kind: 'upload', accountId: 'acc', bucket: 'b', prefix: 'p/', paths: [absFile] }

    expect(parseJobRequest(req)).toEqual(req)
  })

  it.each([
    ['an unknown kind', { kind: 'delete', accountId: 'a', bucket: 'b' }],
    ['a relative upload path', { kind: 'upload', accountId: 'a', bucket: 'b', prefix: '', paths: ['a.txt'] }],
    ['a relative download folder', { kind: 'download', accountId: 'a', bucket: 'b', entries: [], destDir: 'dl' }],
    [
      'an entry of unknown type',
      { kind: 'download', accountId: 'a', bucket: 'b', entries: [{ key: 'k', type: 'link' }], destDir: absDir }
    ],
    ['a copy without a target', { kind: 'copy', accountId: 'a', bucket: 'b', entries: [] }],
    ['something that is not an object', 'upload']
  ])('rejects %s', (_label, input) => {
    expect(() => parseJobRequest(input)).toThrow()
  })

  it('drops fields it does not know', () => {
    const parsed = parseJobRequest({
      kind: 'sync',
      accountId: 'a',
      bucket: 'b',
      prefix: '',
      target: { accountId: 'a', bucket: 'c', prefix: '', extra: 1 },
      evil: true
    })

    expect(parsed).toEqual({
      kind: 'sync',
      accountId: 'a',
      bucket: 'b',
      prefix: '',
      target: { accountId: 'a', bucket: 'c', prefix: '' }
    })
  })

  describe('import', () => {
    const valid = {
      kind: 'import',
      serverId: 'a1b2-c3',
      entries: [
        { path: '/www/img', type: 'folder' },
        { path: '/www/index.html', type: 'file' },
        { path: '/current', type: 'link' }
      ],
      accountId: 'acc',
      bucket: 'b',
      prefix: 'site/'
    }

    it('accepts a well-formed import', () => {
      expect(parseJobRequest(valid)).toEqual(valid)
    })

    it.each([
      ['a relative path', [{ path: 'www', type: 'file' }]],
      ['a path with a NUL byte', [{ path: '/a\0b', type: 'file' }]],
      ['a path over 4096 characters', [{ path: '/' + 'a'.repeat(4096), type: 'file' }]],
      ['an unknown entry type', [{ path: '/a', type: 'device' }]]
    ])('rejects %s', (_label, entries) => {
      expect(() => parseJobRequest({ ...valid, entries })).toThrow('Invalid transfer request')
    })

    it('rejects a malformed server id', () => {
      expect(() => parseJobRequest({ ...valid, serverId: '../servers' })).toThrow('Invalid transfer request')
    })
  })
})
