import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import type { SourceDetail } from '../../../contracts/sources.ts'
import { planRestoreIds } from './restore-ids.ts'
import { remapSources } from './restore-sources.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const sourceId = id(10)
const pin = { bytes: 3, sha256: createHash('sha256').update('abc').digest('hex') }
const orders = [[1, 2], [2, 1], [3]]

function fixture() {
  const plan = planRestoreIds([
    { kind: 'source', id: sourceId }, ...[1, 2, 3].map(n => ({ kind: 'file' as const, id: id(n) })),
  ])
  const heads = new Map([[sourceId, 3]])
  const verified = new Map([1, 2, 3].map(n => [id(n), { ...pin }]))
  const versions = orders.map((order, i): SourceDetail => ({
    sourceId, version: i + 1, parentVersion: i || null, note: '合成版本 ' + (i + 1),
    createdAt: '2026-12-0' + (i + 1) + 'T00:00:00Z',
    source: { kind: 'managed', files: order.map(n => ({
      localFileId: id(20 + n), name: '同名.bin', mediaType: 'application/octet-stream', ...pin,
    })) },
    files: order.toReversed().map(n => ({ fileId: id(n), localFileId: id(20 + n), state: 'verified' })),
  }))
  versions[0]!.duplicates = [{ fileId: id(1), matches: [id(2)] }]
  const history = [versions[2]!, versions[0]!, versions[1]!]
  return { plan, heads, history, verified, restore: () => remapSources(plan, heads, history, verified) }
}

test('restore in manifest order with stable distinct slots for identical originals and a derived version', () => {
  const { plan, history, restore } = fixture()
  const original = structuredClone(history)
  const result = restore()
  expect(result.external).toEqual([])
  expect(result.sources).toHaveLength(3)
  expect(new Set([1, 2, 3].map(n => plan.slot(id(n)))).size).toBe(3)
  orders.forEach((order, i) => {
    const row = result.sources[i]!
    const slots = order.map(n => plan.slot(id(n)))
    expect(row).toMatchObject({
      sourceId: plan.remap('source', sourceId), version: i + 1, parentVersion: i || null,
      note: '合成版本 ' + (i + 1),
      source: { kind: 'managed', files: slots.map(localFileId => ({ ...pin, localFileId, name: '同名.bin' })) },
    })
    expect(row.files).toEqual(order.map(n => ({
      fileId: plan.remap('file', id(n)), localFileId: plan.slot(id(n)), state: 'verified',
    })))
    expect(row).not.toHaveProperty('duplicates')
  })
  expect(history).toEqual(original)
  expect(restore()).toEqual(result)
  result.sources[0]!.files[0]!.state = 'pending'
  expect(history).toEqual(original)
})

test('a reordered historical slot cannot acquire another relative path', () => {
  const { history, restore } = fixture()
  for (const row of history) {
    if (row.source.kind !== 'managed') throw new Error('fixture')
    for (const file of row.source.files) file.relativePath = file.localFileId.slice(-2) + '/' + file.name
  }
  expect(restore().sources[0]!.source).toMatchObject({ files: [
    { relativePath: '21/同名.bin' }, { relativePath: '22/同名.bin' },
  ] })
  const second = history[2]!.source
  if (second.kind !== 'managed') throw new Error('fixture')
  second.files[0]!.relativePath = '甲/同名.bin'
  expect(restore).toThrow(/^INVALID_RESTORE_SOURCES$/)
  second.files[0]!.relativePath = '../同名.bin'
  expect(restore).toThrow(/^INVALID_RESTORE_SOURCES$/)
})

test.each(['gap', 'duplicate', 'parent', 'head', 'swapped', 'pending', 'missing slot', 'missing file', 'length', 'hash'])(
  'rejects a broken historical inventory before returning any source: %s', fault => {
    const { heads, history, verified, restore } = fixture()
    const second = history[2]!
    switch (fault) {
      case 'gap': history.pop(); break
      case 'duplicate': history.push(structuredClone(second)); break
      case 'parent': history[0]!.parentVersion = 1; break
      case 'head': heads.set(sourceId, 4); break
      case 'swapped': second.files.forEach((slot, i) => { slot.fileId = id(2 - i) }); break
      case 'pending': second.files[0]!.state = 'pending'; break
      case 'missing slot': second.files.pop(); break
      case 'missing file': verified.delete(id(1)); break
      case 'length': verified.get(id(1))!.bytes++; break
      case 'hash': verified.get(id(1))!.sha256 = '0'.repeat(64); break
    }
    const original = structuredClone(history)
    expect(restore).toThrow(/^INVALID_RESTORE_SOURCES$/)
    expect(history).toEqual(original)
  },
)
