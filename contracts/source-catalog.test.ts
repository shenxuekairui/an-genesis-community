import { expect, test } from 'vitest'
import { exampleSources, partialReceipt } from './examples.ts'
import { isPinnedSource, isSourcePage, type SourceCatalogPort } from './source-catalog.ts'

const id = (n: number) => '00000000-0000-4000-b000-' + String(n).padStart(12, '0')
const shared = { createdAt: '2026-12-21T03:04:05.000Z', note: null, version: 1, files: [] }
const text = { ...shared, sourceId: id(1), source: exampleSources.find(s => s.kind === 'text')! }
const external = { ...shared, sourceId: id(2), source: exampleSources.find(s => s.kind === 'external')! }
const photo = {
  ...exampleSources.find(s => s.kind === 'managed')!.files[0]!, name: '同名.jpg', mediaType: 'image/jpeg',
}
const file = partialReceipt.files[0]!
const managed = {
  ...shared, ...partialReceipt,
  source: { kind: 'managed' as const, files: [photo, { ...photo, localFileId: id(3) }] },
  files: [file, { localFileId: id(3), fileId: id(4), state: 'verified' as const }],
}
const detail = { ...managed, parentVersion: null }
const key = { sourceId: managed.sourceId, version: managed.version }

test('scoped example keeps external locations separate from pending and verified same-name slots', async () => {
  const port: SourceCatalogPort = {
    async list(query, signal) {
      signal?.throwIfAborted()
      if (query.after === 'synthetic-next') return { items: [managed], nextCursor: null }
      if (query.after !== undefined) throw new Error('INVALID_INPUT')
      return { items: [text, external], nextCursor: 'synthetic-next' }
    },
    async read(request) {
      return isPinnedSource(detail, request) ? detail : null
    },
  }
  const first = await port.list({ limit: 2 })
  expect(isSourcePage(first, { limit: 2 })).toBe(true)
  expect(first.items.map(row => row.source.kind)).toEqual(['text', 'external'])
  const query = { after: first.nextCursor!, limit: 2 }
  const last = await port.list(query)
  expect(isSourcePage(last, query)).toBe(true)
  expect(last.items[0]?.files.map(slot => slot.state)).toEqual(['pending', 'verified'])
  expect(await port.read(key)).toEqual(detail)
  expect(await port.read({ ...key, version: 2 })).toBeNull()
  await expect(port.list({ after: 'wrong-space' })).rejects.toThrow('INVALID_INPUT')
  await expect(port.list({}, AbortSignal.abort())).rejects.toThrow()
})

test('closed queries and results refuse caller-selected spaces, stale cursors, oversize pages and extra data', () => {
  const page = { items: [text, external], nextCursor: 'more' }
  expect(isSourcePage({ items: [], nextCursor: null }, {})).toBe(true)
  for (const query of [{ limit: 0 }, { limit: 1 }, { limit: 101 }, { limit: 1.5 }, { after: 'more' },
    { after: '' }, { after: 'cursor', spaceId: id(5) }]) expect(isSourcePage(page, query)).toBe(false)
  for (const invalid of [
    { ...page, items: [] }, { ...page, items: [text, { ...text, version: 2 }] },
    { ...page, items: [{ ...external, path: 'synthetic' }] }, { ...page, token: 'synthetic' },
    { ...page, items: [{ ...text, createdAt: '2026-02-30T00:00:00.000Z' }] },
  ]) expect(isSourcePage(invalid, {})).toBe(false)
})

test('mismatched, missing and duplicated slots fail for pages and pinned detail', () => {
  for (const row of [
    { ...text, files: [file] }, { ...managed, files: [file] },
    { ...managed, files: [...managed.files].reverse() },
    { ...managed, files: [file, { ...managed.files[1], fileId: file.fileId }] },
    { ...managed, source: { kind: 'managed', files: [photo, photo] }, files: [file, { ...file, fileId: id(6) }] },
    { ...managed, version: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    expect(isSourcePage({ items: [row], nextCursor: null }, {})).toBe(false)
    expect(isPinnedSource({ ...row, parentVersion: null }, { sourceId: row.sourceId, version: row.version })).toBe(false)
  }
  expect(isPinnedSource(detail, { ...key, sourceId: id(8) })).toBe(false)
  expect(isPinnedSource({ ...detail, parentVersion: 1 }, key)).toBe(false)
  const newer = { ...detail, version: 3, parentVersion: 2 }
  expect(isPinnedSource(newer, { ...key, version: 3 })).toBe(true)
  expect(isPinnedSource({ ...newer, parentVersion: 1 }, { ...key, version: 3 })).toBe(false)
  expect(isPinnedSource({ ...detail, version: 2, parentVersion: 1 }, key)).toBe(false)
})
