import { createHash } from 'node:crypto'
import { expect, test } from 'vitest'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { SourceDetail } from '../../../contracts/sources.ts'
import { reconcileRestoreEvidence } from '../../../tests/inspect/restore/index.ts'
import { prepareInventory, type Inventory } from './recovery-inventory.ts'
import { buildRestoreEvidence } from './restore-evidence.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const stamp = (n: number) => '2026-12-25T00:00:0' + n + '.123456Z'
const millis = (n: number) => stamp(n).slice(0, 23) + 'Z'
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const verified = (data: Inventory) => new Map(data.sources.files.map(file => [file.fileId, file]))

function fixture() {
  const authorId = id(1)
  const files = [2, 3].map(n => ({
    fileId: id(n), bytes: 3, sha256: hash('ab' + n), verifiedAt: stamp(1),
  }))
  function managed(version: number, order: number[]): SourceDetail {
    return {
      sourceId: id(4), version, parentVersion: version === 1 ? null : 1, createdAt: stamp(version), note: null,
      files: order.map(n => ({ fileId: id(n), localFileId: id(n + 10), state: 'verified' })),
      source: { kind: 'managed', files: order.map(n => ({
        localFileId: id(n + 10), name: 'PRIVATE_SAME.bin', mediaType: 'application/octet-stream',
        bytes: 3, sha256: hash('ab' + n),
      })) },
    }
  }
  const details: SourceDetail[] = [
    managed(1, [2, 3]), managed(2, [3, 2]),
    { sourceId: id(5), version: 1, parentVersion: null, files: [], createdAt: stamp(1), note: null,
      source: { kind: 'external', locator: 'PRIVATE_LOCATION', device: 'PRIVATE_DEVICE' } },
    { sourceId: id(6), version: 1, parentVersion: null, files: [], createdAt: stamp(1), note: null,
      source: { kind: 'text', text: '甲🧪乙 PRIVATE_ORIGINAL' } },
    { sourceId: id(6), version: 2, parentVersion: 1, files: [], createdAt: stamp(2), note: null,
      source: { kind: 'text', text: 'PRIVATE_DERIVED' } },
  ]
  const earlier: RecordDetail = {
    recordId: id(7), revisionId: id(8), version: 1, body: 'PRIVATE_HISTORY', sections: {}, kind: 'note',
    execution: 'draft', filing: 'unfiled', occurred: { precision: 'unknown', localDate: null },
    createdAt: millis(3), modifiedAt: millis(3),
    events: [], relatedIds: [], mergedInto: null, mergedIds: [], sourceRefs: [{ sourceId: id(4), version: 1 }],
  }
  const latest: RecordDetail = {
    ...earlier, revisionId: id(9), version: 2, body: 'PRIVATE_BODY ' + id(7), modifiedAt: millis(4),
    sourceRefs: [
      { sourceId: id(4), version: 2, locator: { kind: 'page', page: 1 } },
      { sourceId: id(4), version: 2, locator: { kind: 'page', page: 2 } },
      { sourceId: id(6), version: 1, locator: { kind: 'text', start: 0, end: 2 } },
      { sourceId: id(5), version: 1 },
    ],
  }
  const before: Inventory = {
    sources: {
      heads: [4, 5, 6].map(n => ({ sourceId: id(n), version: n === 5 ? 1 : 2, createdAt: stamp(1) })),
      files, versions: details.map(detail => ({ detail, authorId })),
    },
    records: {
      heads: [structuredClone(latest)],
      revisions: [earlier, latest].map((snapshot, i) => ({
        snapshot, operationId: id(20 + i), authorId, createdAt: stamp(3 + i), action: i ? 'edit' : 'create',
        reason: null, undoes: null, restores: null, evidence: [],
      })),
    },
    folders: [], workflows: [],
  }
  const { plan, mapped } = prepareInventory(before, verified(before))
  return { plan, before, after: structuredClone(mapped) }
}

test('independently read rows, reordered JSON keys and remapped private IDs reconcile without exposing content', () => {
  const { plan, before, after } = fixture()
  const readback: Inventory = JSON.parse(JSON.stringify(after), (_, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).reverse()) : value)
  readback.sources.heads.sort((a, b) => a.sourceId.localeCompare(b.sourceId))
  readback.sources.versions.sort(({ detail: a }, { detail: b }) =>
    a.sourceId.localeCompare(b.sourceId) || a.version - b.version)
  readback.sources.files.sort((a, b) => a.fileId.localeCompare(b.fileId))
  const review = [{ sourceId: plan.remap('source', id(5)), version: 1 }]
  const missing = reconcileRestoreEvidence(buildRestoreEvidence(plan, before, readback, []))
  expect(missing.discrepancies.map(item => item.code)).toContain('EXTERNAL_REVIEW_MISSING')
  const pair = buildRestoreEvidence(plan, before, readback, review)
  expect(reconcileRestoreEvidence(pair)).toMatchObject({ status: 'reconciled', ok: true, discrepancies: [] })
  expect(pair.mapping).toEqual(plan.mapping())
  expect(JSON.stringify(pair)).not.toMatch(/PRIVATE_|甲🧪乙|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/i)
  const external = plan.after('source', plan.remap('source', id(5)))
  expect(pair.after.external).toEqual([{ source: { alias: external.alias, version: 1 }, needsReview: true }])
  const managed = plan.before('source', id(4)).alias
  const links = pair.before.links.filter(link => link.relation === 'attachment' && link.from.alias === managed)
  expect(links).toHaveLength(4)
  for (const version of [1, 2]) {
    const ids = version === 1 ? [2, 3] : [3, 2]
    expect(links.filter(link => link.from.version === version).sort((a, b) => a.position - b.position)
      .map(link => link.to.alias)).toEqual(ids.map(n => plan.before('file', id(n)).alias))
  }
  expect(pair.before.links.filter(link => link.relation === 'evidence' &&
    link.to.alias === managed && link.to.version === 2)).toHaveLength(2)
})

const changes: [string, string, (data: Inventory) => void][] = [
  ['past record body', 'OBJECT_VERSION_DIGEST_MISMATCH', data => { data.records.revisions[0]!.snapshot.body += '修订' }],
  ['past source text', 'OBJECT_VERSION_DIGEST_MISMATCH', data => {
    const { source } = data.sources.versions[3]!.detail
    if (source.kind !== 'text') throw new Error('fixture')
    source.text += '修订'
  }],
  ['same-name slot order', 'LINK_MISSING_AFTER', data => {
    const detail = data.sources.versions[1]!.detail
    if (detail.source.kind !== 'managed') throw new Error('fixture')
    detail.source.files.reverse()
    detail.files.reverse()
  }],
  ['same-length original', 'FILE_DIGEST_MISMATCH', data => {
    const first = data.sources.files[0]!
    first.sha256 = hash('xyz')
    for (const { detail } of data.sources.versions) {
      if (detail.source.kind !== 'managed') continue
      const slot = detail.files.find(file => file.fileId === first.fileId)!
      detail.source.files.find(file => file.localFileId === slot.localFileId)!.sha256 = first.sha256
    }
  }],
  ['text range', 'OBJECT_VERSION_DIGEST_MISMATCH', data => {
    for (const row of [data.records.heads[0]!, data.records.revisions[1]!.snapshot]) {
      row.sourceRefs[2]!.locator = { kind: 'text', start: 1, end: 2 }
    }
  }],
  ['external location', 'OBJECT_VERSION_DIGEST_MISMATCH', data => {
    const { source } = data.sources.versions[2]!.detail
    if (source.kind !== 'external') throw new Error('fixture')
    source.locator += '_MOVED'
  }],
]

test.each(changes)('detects independently valid changes to %s', (_, code, change) => {
  const { plan, before, after } = fixture()
  change(after)
  prepareInventory(after, verified(after))
  const review = [{ sourceId: plan.remap('source', id(5)), version: 1 }]
  const report = reconcileRestoreEvidence(buildRestoreEvidence(plan, before, after, review))
  expect(report.status).toBe('discrepancy')
  expect(report.discrepancies.map(item => item.code)).toContain(code)
})

test('normalizes slot lookup order and rejects duplicate inventory heads and private fields', () => {
  const { plan, before, after } = fixture()
  const pending = [{ sourceId: plan.remap('source', id(5)), version: 1 }]
  const evaluate = () => buildRestoreEvidence(plan, before, after, pending)
  after.sources.versions[0]!.detail.files.reverse()
  expect(reconcileRestoreEvidence(evaluate()).ok).toBe(true)
  after.records.heads.push(after.records.heads[0]!)
  expect(evaluate).toThrow(/^INVALID_RESTORE_EVIDENCE$/)
  after.records.heads.pop()
  before.sources.heads.push({ ...before.sources.heads[0]!, sourceId: id(100) })
  expect(evaluate).toThrow(/^INVALID_RESTORE_EVIDENCE$/)
  before.sources.heads.pop()
  before.sources.files[0]!.sha256 = 'PRIVATE_PATH'
  expect(evaluate).toThrow(/^INVALID_RESTORE_EVIDENCE$/)
})

test('the independent digest catches a missing membership or lost microseconds without exposing timestamps', () => {
  const { before } = fixture()
  const deletedAt = '2026-12-25T12:12:12.345678Z'
  before.trash = [{ kind: 'record', objectId: id(7), version: 2, deletedAt }]
  const { plan, mapped } = prepareInventory(before, verified(before))
  const review = [{ sourceId: plan.remap('source', id(5)), version: 1 }]
  const evidence = buildRestoreEvidence(plan, before, mapped, review)
  expect(JSON.stringify(evidence)).not.toContain(deletedAt)
  expect(reconcileRestoreEvidence(evidence).ok).toBe(true)
  for (const trash of [[], [{ ...mapped.trash![0]!, deletedAt: '2026-12-25T12:12:12.345000Z' }]]) {
    const pair = buildRestoreEvidence(plan, before, { ...mapped, trash }, review)
    expect(reconcileRestoreEvidence(pair).discrepancies.map(row => row.code))
      .toContain('OBJECT_VERSION_DIGEST_MISMATCH')
  }
})
