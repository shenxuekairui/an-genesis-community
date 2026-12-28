import { expect, test } from 'vitest'
import { preflightArchive } from './archive-preflight.ts'

const limits = { maxPackedBytes: 4096, maxExpandedBytes: 8192, maxEntries: 32 }
const file = (path: string) => ({ path, kind: 'file', bytes: 128 })
const directory = (path: string) => ({ path, kind: 'directory', bytes: 0 })
const inspect = (...entries: ReturnType<typeof file>[]) =>
  preflightArchive('eln-backup/1', 512, entries, limits)

test('accepts relative Chinese paths, shared directories and equal basenames in distinct folders', () => {
  expect(inspect(
    file('manifest.json'), directory('原件'), directory('原件/第1批'), directory('原件/第2批'),
    file('原件/第1批/实验记录.png'), file('原件/第2批/实验记录.png'),
    file('原件/第1批次.csv'), file('原件/console.log'),
  )).toEqual({ ok: true, expandedBytes: 640 })
})

test.each([
  '', '.', '..', './meta.json', '../meta.json', 'files/./a', 'files/../a', 'files/..', 'files/.',
  '/absolute', '//host/share/a', 'files//a', 'files/', 'files\\a', 'files/..\\a', '\\\\host\\share\\a',
  'C:/data/a', 'c:data', 'files/C:/data', 'files/data:stream', 'files/data::$DATA',
  'files/a\x00b', 'files/a\nb', 'files/a\ud800b', 'files/a\udfffb',
  'files/a.', 'files/a ', 'files/a./b', 'files/a /b',
  'files/a<b', 'files/a>b', 'files/a|b', 'files/a"b', 'files/a?b', 'files/a*b',
])('rejects an unsafe or ambiguous archive path %j', path => {
  expect(inspect(file(path)).ok).toBe(false)
})

test.each([
  'CON', 'prn.txt', 'aux.csv', 'Nul.tar.gz', 'CoM1.log', 'LPT9', 'COM¹', 'LPT².txt', 'nul .txt',
])('rejects Windows device %s in both leaf and directory components', name => {
  expect(inspect(file('files/' + name)).ok).toBe(false)
  expect(inspect(file('files/' + name + '/raw.bin')).ok).toBe(false)
})

test('rejects collisions and files used as directories regardless of archive order', () => {
  const conflicts = [
    [file('raw/a'), file('raw/a')],
    [directory('raw'), directory('raw')],
    [directory('raw'), file('raw')],
    [file('Raw/Scan.JPG'), file('raw/scan.jpg')],
    [file('raw/café.txt'), file('raw/cafe\u0301.txt')],
    [file('raw'), file('raw/sub/scan.jpg')],
    [file('raw/p1'), directory('raw/p1/sub')],
    [file('raw/P1'), file('RAW/p1/image.png')],
    [file('raw/café'), file('raw/cafe\u0301/image.png')],
  ]
  for (const pair of conflicts) {
    for (const entries of [pair, [...pair].reverse()]) {
      expect(inspect(...entries).ok, JSON.stringify(entries)).toBe(false)
    }
  }
})

test('directories have an explicit kind, no trailing slash and no bytes', () => {
  expect(inspect(directory('原件/')).ok).toBe(false)
  expect(inspect({ ...directory('原件'), bytes: 1 }).ok).toBe(false)
})

test.each(['symlink', 'hardlink', 'junction', 'fifo', 'socket', 'device'])(
  'rejects a %s even with a valid name and zero bytes',
  kind => {
    expect(inspect(file('manifest.json'), { path: 'files/entry', kind, bytes: 0 }).ok).toBe(false)
  },
)
