import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { validCaptureTime, validDirectory } from './directory.ts'
import { isPinnedSource } from './source-catalog.ts'

const file = (relativePath: string, name = 'fid') => ({ localFileId: randomUUID(), name, relativePath,
  mediaType: 'application/octet-stream', sha256: '0'.repeat(64), bytes: 1 })

test('acquisition times preserve offsets and never invent a date from an invalid clock', () => {
  for (const input of ['2024-02-29T23:55:01.000000001+08:00', '2026-12-25T00:00:01Z']) {
    expect(validCaptureTime(input)).toBe(true)
  }
  for (const input of ['2026-02-29T12:00:00Z', '2024-02-29T24:00:00Z', '2026-02-01T12:00:00',
    '2026-02-01T12:00:00+24:00', '2026-02-01T12:00:00Z\n', '0']) {
    expect(validCaptureTime(input)).toBe(false)
    expect(validDirectory([{ ...file('a/fid'), capturedAt: input }])).toBe(false)
  }
})

test('the hierarchy is explicit, bounded and safe on Windows without rewriting names', () => {
  const left = file('甲/fid'), right = file('乙/fid')
  expect(validDirectory([left, right])).toBe(true)
  for (const path of ['../fid', 'x/../fid', 'x//fid', './fid', 'x/fid.', 'C:/fid', '\\\\s\\fid',
    'A\\fid', '/fid', 'x./fid', 'x /fid', '\u200b/fid', 'x\u202efid/fid', 'aux.log/fid',
    'COM1/fid', 'Lpt¹/fid', 'x'.repeat(256) + '/fid', 'x/'.repeat(128) + 'fid', 'x/other']) {
    expect(validDirectory([file(path)]), path).toBe(false)
  }
  for (const pair of [[file('A/fid'), file('a/fid')], [file('é/fid'), file('e\u0301/fid')],
    [file('甲/fid'), file('甲/fid/child', 'child')]]) {
    expect(validDirectory(pair)).toBe(false)
    expect(validDirectory(pair.toReversed())).toBe(false)
  }
  const key = { sourceId: randomUUID(), version: 1 }
  const source = { kind: 'managed', files: [left, right] }
  const detail = { ...key, source, note: null, parentVersion: null, createdAt: '2026-12-24T00:00:00.000Z',
    files: source.files.map(f => ({ fileId: randomUUID(), localFileId: f.localFileId, state: 'verified' })) }
  expect(isPinnedSource(detail, key)).toBe(true)
  right.relativePath = left.relativePath
  expect(isPinnedSource(detail, key)).toBe(false)
})
