import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { SourceDetail } from '../../../contracts/sources.ts'
import { planRestoreIds } from './restore-ids.ts'
import { remapSources } from './restore-sources.ts'

const createdAt = '2026-12-23T10:00:00.123456Z'
const checkedAt = '2024-02-29T01:23:45+08:00'
const issue = /^INVALID_RESTORE_SOURCES$/

function notes() {
  const sourceId = randomUUID()
  const plan = planRestoreIds([{ kind: 'source', id: sourceId }])
  const base = { sourceId, files: [], note: null, createdAt }
  const text: SourceDetail = {
    ...base, version: 1, parentVersion: null, source: { kind: 'text', text: '合成原文 🧪\n' + sourceId },
  }
  const link: SourceDetail = {
    ...base, version: 2, parentVersion: 1,
    source: { kind: 'external', locator: 'PRIVATE_LOCATION', details: { checkedAt, device: 'PRIVATE_DEVICE' } },
  }
  const next = { ...structuredClone(link), note: '复核', version: 3, parentVersion: 2 }
  const run = () => remapSources(plan, new Map([[sourceId, 3]]), [next, text, link], new Map())
  return { text, link, next, plan, run }
}

test('preserves text literally and marks every external revision for review without disclosing its location', () => {
  const { text, link, next, plan, run } = notes()
  const sourceId = plan.remap('source', text.sourceId)
  const result = run()
  expect(result.sources).toEqual([text, link, next].map(row => ({ ...row, sourceId })))
  expect(result.external).toEqual([2, 3].map(version => ({
    source: { alias: plan.after('source', sourceId).alias, version }, needsReview: true,
  })))
  if (link.source.kind !== 'external') throw new Error('expected external')
  link.source.details!.device = 'changed'
  expect(result.sources[1]!.source).toMatchObject({ details: { checkedAt, device: 'PRIVATE_DEVICE' } })
})

test('invalid or private metadata fails before returning a partial history', () => {
  for (const patch of [
    { note: '\u0000' }, { createdAt: '2025-02-29T00:00:00Z' }, { token: 'SECRET' },
    { source: { kind: 'text', text: ' ' } }, { source: { kind: 'text', text: '\ud800' } },
    { source: { kind: 'external', locator: '  ' } },
    { source: { kind: 'external', locator: 'p', details: { checkedAt: '2025-02-29T01:23:45+08:00' } } },
    { source: { kind: 'external', locator: 'p', device: 'a', details: { device: 'b' } } },
  ]) {
    const { next, run } = notes()
    Object.assign(next, patch)
    expect(run).toThrow(issue)
  }
})

test.each([
  { pages: [[0, 1], [0]] },
  { pages: [[0, 1], [0, 2]] },
  { pages: [[0], [1], [0]] },
])('rejects a partial reorder or revival of a historical file: $pages', ({ pages }) => {
  const sourceId = randomUUID()
  const pin = { bytes: 3, sha256: 'a'.repeat(64) }
  const slots = Array.from(new Set(pages.flat()), () => ({
    localFileId: randomUUID(), fileId: randomUUID(), state: 'verified' as const,
  }))
  const rows = pages.map((order, i): SourceDetail => ({
    sourceId, version: i + 1, parentVersion: i || null, note: null, createdAt,
    source: { kind: 'managed', files: order.map(n => ({
      localFileId: slots[n]!.localFileId, name: 'p', mediaType: 'image/jpeg', ...pin,
    })) },
    files: order.map(n => slots[n]!),
  }))
  const plan = planRestoreIds([
    { kind: 'source', id: sourceId }, ...slots.map(s => ({ kind: 'file' as const, id: s.fileId })),
  ])
  const verified = new Map(slots.map(s => [s.fileId, pin]))
  expect(() => remapSources(plan, new Map([[sourceId, rows.length]]), rows, verified)).toThrow(issue)
})

test('the same local slot ID can belong to separate sources but their server files must be distinct', () => {
  const pin = { bytes: 1, sha256: '0'.repeat(64) }
  const localFileId = randomUUID()
  const rows = [0, 1].map((): SourceDetail => ({
    sourceId: randomUUID(), version: 1, parentVersion: null, note: null, createdAt,
    source: { kind: 'managed', files: [{ localFileId, name: 'x', mediaType: 'image/jpeg', ...pin }] },
    files: [{ fileId: randomUUID(), state: 'verified', localFileId }],
  }))
  const heads = new Map(rows.map(row => [row.sourceId, 1]))
  const measured = new Map(rows.map(row => [row.files[0]!.fileId, pin]))
  const inventory = rows.flatMap(row => [
    { kind: 'source' as const, id: row.sourceId }, { kind: 'file' as const, id: row.files[0]!.fileId },
  ])
  const plan = planRestoreIds(inventory)
  const restored = remapSources(plan, heads, rows.toReversed(), measured)
  const ids = restored.sources.map(row => row.files[0]!.localFileId)
  expect(new Set(ids).size).toBe(2)
  expect(ids).not.toContain(localFileId)
  const extra = planRestoreIds([...inventory, { kind: 'source', id: randomUUID() }])
  expect(() => remapSources(extra, heads, rows, measured)).toThrow(issue)
  let i = 0
  const collision = planRestoreIds(inventory, () => ++i === 3 ? localFileId : randomUUID())
  expect(() => remapSources(collision, heads, rows, measured)).toThrow(issue)
  rows[1]!.files[0]!.fileId = rows[0]!.files[0]!.fileId
  const shared = planRestoreIds(inventory.slice(0, 3))
  expect(() => remapSources(shared, heads, rows, new Map([[rows[0]!.files[0]!.fileId, pin]]))).toThrow(issue)
})
