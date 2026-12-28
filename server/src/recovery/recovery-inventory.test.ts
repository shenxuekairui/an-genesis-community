import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { prepareInventory, type Inventory } from './recovery-inventory.ts'

const time = '2026-12-25T00:12:11.123456Z'
const sourceId = randomUUID()
const authorId = randomUUID()
const original = {
  heads: [{ sourceId, version: 1, createdAt: time }],
  versions: [{
    authorId, detail: {
      sourceId, version: 1, parentVersion: null, files: [], createdAt: time, note: null,
      source: { kind: 'text' as const, text: '原文保留 ' + authorId },
    },
  }],
  files: [],
}
const inventory = (): Inventory => ({
  sources: structuredClone(original), records: { heads: [], revisions: [] }, folders: [], workflows: [],
})

test('a second restore maps history again without inventing credentials or rewriting text', () => {
  const input = inventory()
  const first = prepareInventory(input, new Map())
  const next = prepareInventory(first.mapped, new Map())
  const a = first.mapped.sources.versions[0]!
  const b = next.mapped.sources.versions[0]!
  expect(new Set([sourceId, a.detail.sourceId, b.detail.sourceId]).size).toBe(3)
  expect(new Set([authorId, a.authorId, b.authorId]).size).toBe(3)
  expect(b.detail.source).toEqual(original.versions[0]!.detail.source)
  expect(b.detail.createdAt).toBe(time)
  expect(next.external).toEqual([])
  expect(input).toEqual(inventory())
})

const corruptions: [string, (input: Inventory) => void][] = [
  ['invalid head date', input => { input.sources.heads[0]!.createdAt = '2025-02-29T00:00:00.000000Z' }],
  ['partial stamp', input => { input.sources.versions[0]!.detail.createdAt = '2026-12-23' }],
  ['unknown historical actor', input => { input.sources.versions[0]!.authorId = '' }],
  ['runtime matching data', input => { input.sources.versions[0]!.detail.duplicates = [] }],
  ['missing historical source', input => { input.sources.heads[0]!.version++ }],
  ['duplicate head', input => { input.sources.heads.push({ ...input.sources.heads[0]! }) }],
  ['unclaimed file', input => {
    input.sources.files.push({ fileId: randomUUID(), bytes: 0, sha256: 'a'.repeat(64), verifiedAt: time })
  }],
  ['authorization material', input => { Object.assign(input, { session: 'synthetic-secret' }) }],
]

test.each(corruptions)('refuses %s without modifying the candidate', (_, corrupt) => {
  const input = inventory()
  corrupt(input)
  const before = structuredClone(input)
  expect(() => prepareInventory(input, new Map())).toThrow(/^INVALID_RECOVERY_INVENTORY$/)
  expect(input).toEqual(before)
})
