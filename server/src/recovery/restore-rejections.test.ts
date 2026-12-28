import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { expect, test, vi } from 'vitest'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { SourceDetail } from '../../../contracts/sources.ts'
import type { Inventory } from './recovery-inventory.ts'
import { planRestoreIds } from './restore-ids.ts'
import {
  backupRejection, publishRejections, readBackupRejections, remapRejections, type BackupRejection,
} from './restore-rejections.ts'

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const createdAt = '2026-12-25T09:10:11.123455Z'
const committedAt = '2026-12-25T09:10:11.123456Z'
const later = '2026-12-25T09:10:11.123457Z'
const invalid = 'INVALID_REJECTION_HISTORY'

function example() {
  const authorId = uuid(1), sourceId = uuid(3), image = uuid(4), recordId = uuid(5)
  const text: SourceDetail = { sourceId, version: 1, parentVersion: null, createdAt, note: null,
    files: [], source: { kind: 'text', text: '甲🧪乙' } }
  const edited: SourceDetail = { ...text, version: 2, parentVersion: 1, createdAt: later,
    source: { kind: 'text', text: '改' } }
  const file = { fileId: uuid(6), bytes: 8, sha256: 'a'.repeat(64), verifiedAt: createdAt }
  const photo: SourceDetail = { ...text, sourceId: image,
    files: [{ fileId: file.fileId, localFileId: uuid(7), state: 'verified' }],
    source: { kind: 'managed', files: [{ localFileId: uuid(7), name: '原图.png', mediaType: 'image/png',
      bytes: file.bytes, sha256: file.sha256 }] } }
  const stamp = new Date(createdAt).toISOString()
  const first: RecordDetail = { recordId, revisionId: uuid(8), version: 1, body: '无关联的原记录', kind: 'note',
    createdAt: stamp, modifiedAt: stamp, execution: 'draft', filing: 'unfiled', sections: {}, relatedIds: [],
    occurred: { precision: 'unknown', localDate: null }, events: [], mergedInto: null, mergedIds: [], sourceRefs: [] }
  const head = { ...first, revisionId: uuid(9), version: 2, body: '新版' }
  const input: Pick<Inventory, 'sources' | 'records'> = {
    sources: { heads: [{ sourceId, version: 2, createdAt }, { sourceId: image, version: 1, createdAt }],
      versions: [text, edited, photo].map(detail => ({ authorId, detail })), files: [file] },
    records: { heads: [head], revisions: [first, head].map((snapshot, i) => ({
      snapshot, authorId, operationId: uuid(10 + i), action: i ? 'edit' : 'create', createdAt: i ? later : createdAt,
      reason: i ? '更新' : null, evidence: [], restores: null, undoes: null,
    })) },
  }
  const row: BackupRejection = {
    rejectionId: uuid(12), authorId, operationId: uuid(13), committedAt, reason: '人工核对 ' + recordId,
    basis: { targetRef: { recordId, version: 1 }, sourceRefs: [
      { sourceId: image, version: 1, locator: { kind: 'region', page: 1, x: 0.25, y: 0, w: 0.5, h: 1 } },
      { sourceId, version: 1, locator: { kind: 'text', start: 1, end: 3 } },
      { sourceId: image, version: 1, locator: { kind: 'page', page: 1 } },
    ] },
    reversal: { authorId: uuid(2), operationId: uuid(14), committedAt: later, reason: '重新复核' },
  }
  const other: BackupRejection = { ...row, rejectionId: uuid(15), operationId: uuid(16),
    basis: { targetRef: null, sourceRefs: [row.basis.sourceRefs[1]!] }, reversal: null }
  let n = 100
  const plan = planRestoreIds([
    { kind: 'actor', id: authorId }, { kind: 'actor', id: uuid(2) }, { kind: 'record', id: recordId },
    { kind: 'source', id: sourceId }, { kind: 'source', id: image },
  ], () => uuid(n++), { eventIds: [row.rejectionId, other.rejectionId], operationIds: [uuid(13), uuid(14), uuid(16)] })
  const restore = () => remapRejections(plan, [row, other], input)
  return { input, row, other, plan, restore }
}

function database(rows: unknown[]) {
  const query = vi.fn(async (_sql: string, _args?: unknown[]) => ({ rows }))
  return { db: { query } as unknown as PoolClient, query }
}

test('保留历史版本、原定位顺序和人工理由，分别重映射拒绝与撤销的私有标识', () => {
  const { plan, input, row, other, restore } = example()
  const original = structuredClone([row, other])
  const mapped = restore()
  expect(mapped[0]).toStrictEqual({
    rejectionId: plan.privateId('event', row.rejectionId), authorId: plan.remap('actor', row.authorId),
    operationId: plan.privateId('operation', row.operationId), reason: row.reason, committedAt,
    basis: { targetRef: { recordId: plan.remap('record', uuid(5)), version: 1 },
      sourceRefs: row.basis.sourceRefs.map(ref => ({ ...ref, sourceId: plan.remap('source', ref.sourceId) })) },
    reversal: { authorId: plan.remap('actor', uuid(2)), operationId: plan.privateId('operation', uuid(14)),
      committedAt: later, reason: '重新复核' },
  })
  expect(mapped[1]).toMatchObject({ rejectionId: plan.privateId('event', other.rejectionId),
    basis: { targetRef: null }, reversal: null })
  expect(JSON.stringify(mapped)).not.toMatch(/原记录|原图|甲🧪乙|新版/)
  mapped[0]!.basis.sourceRefs.reverse()
  expect([row, other]).toStrictEqual(original)
  expect(remapRejections(plan, [], input)).toEqual([])
})

test('缺失或晚于裁决的原版、超出码点或页数的定位、重复依据均拒绝', () => {
  type Fixture = ReturnType<typeof example>
  const corrupt: ((fixture: Fixture) => void)[] = [
    ({ input }) => input.sources.versions.shift(),
    ({ input }) => input.records.revisions.shift(),
    ({ input }) => { input.sources.versions[0]!.detail.createdAt = later },
    ({ input }) => { input.records.revisions[0]!.createdAt = later },
    ({ row }) => { row.basis.targetRef!.version = 3 },
    ({ row }) => { row.basis.sourceRefs[0]!.version = 2 },
    ({ row }) => { row.basis.sourceRefs[1]!.locator = { kind: 'text', start: 0, end: 4 } },
    ({ row }) => { row.basis.sourceRefs[2]!.locator = { kind: 'page', page: 2 } },
    ({ row }) => { row.basis.sourceRefs[1]!.locator = { kind: 'page', page: 1 } },
    ({ row }) => { row.basis.sourceRefs.push(row.basis.sourceRefs[0]!) },
  ]
  for (const damage of corrupt) {
    const fixture = example()
    damage(fixture)
    expect(fixture.restore).toThrow(invalid)
  }
})

test('只读本空间的人工历史，拒绝混入模型任务、值、上下文或重复操作', async () => {
  const { row, other } = example()
  const { db, query } = database([row, other])
  await expect(readBackupRejections(db)).resolves.toStrictEqual([row, other])
  const sql = query.mock.calls[0]![0]
  expect(sql).toContain('r.space_id=current_space()')
  expect(sql).toContain('(u.space_id,u.rejection_id)=(r.space_id,r.id)')
  expect(sql.match(/SS\.US/g)).toHaveLength(2)
  expect(sql).not.toMatch(/job_id|suggestion_id|payload|transcript|is_trashed/)
  for (const extra of [
    { jobId: uuid(50) }, { origin: null }, { context: '不应导入' }, { value: '10' },
    { basis: { ...row.basis, text: '不应导入' } }, { reversal: { ...row.reversal, suggestionId: uuid(51) } },
  ]) {
    expect(Check(backupRejection, { ...row, ...extra })).toBe(false)
    await expect(readBackupRejections(database([{ ...row, ...extra }]).db)).rejects.toThrow(invalid)
  }
  for (const duplicate of [{ rejectionId: row.rejectionId }, { operationId: row.reversal!.operationId }]) {
    await expect(readBackupRejections(database([row, { ...other, ...duplicate }]).db)).rejects.toThrow(invalid)
  }
})

test('两次决定都校验理由、六位 UTC 和微秒先后，同一时刻允许撤销', () => {
  const { plan, row, input } = example()
  for (const change of [
    { reason: ' \t' }, { reason: '\u0000' }, { reason: '\ud800' }, { reason: '字'.repeat(2001) },
    { committedAt: '2026-12-25T09:10:11.123Z' }, { committedAt: '2026-02-30T09:10:11.123456Z' },
    { committedAt: '0000-12-25T09:10:11.123456Z' },
  ]) {
    expect(() => remapRejections(plan, [{ ...row, ...change }], input)).toThrow(invalid)
    const reversal = { ...row.reversal!, ...change }
    expect(() => remapRejections(plan, [{ ...row, reversal }], input)).toThrow(invalid)
  }
  row.reversal!.committedAt = committedAt
  expect(remapRejections(plan, [row], input)[0]!.reversal!.committedAt).toBe(committedAt)
  row.reversal!.committedAt = createdAt
  expect(() => remapRejections(plan, [row], input)).toThrow(invalid)
  row.reversal!.committedAt = later
  row.reversal!.operationId = row.operationId
  expect(() => remapRejections(plan, [row], input)).toThrow(invalid)
})

test('发布先写拒绝，再写唯一撤销，原任务和建议均置空，取消或数据库失败交由宿主回滚', async () => {
  const rows = example().restore()
  const row = rows[0]!, undo = row.reversal!
  const { db, query } = database([])
  const life = new AbortController()
  await publishRejections(db, rows, life.signal)
  expect(query.mock.calls).toHaveLength(3)
  expect(query.mock.calls[0]).toEqual([expect.stringContaining('VALUES(current_space(),$1,NULL,NULL,'),
    [row.rejectionId, row.basis, row.authorId, row.operationId, row.reason, row.committedAt]])
  expect(query.mock.calls[1]).toEqual([expect.stringContaining('INSERT INTO review_rejection_undos'),
    [row.rejectionId, undo.authorId, undo.operationId, undo.reason, undo.committedAt]])
  expect(query.mock.calls[2]![1]![0]).toBe(rows[1]!.rejectionId)
  query.mockClear().mockRejectedValueOnce(new Error('写入中断'))
  await expect(publishRejections(db, rows, life.signal)).rejects.toThrow('写入中断')
  expect(query).toHaveBeenCalledOnce()
  query.mockClear().mockImplementationOnce(async () => { life.abort(); return { rows: [] } })
  await expect(publishRejections(db, rows, life.signal)).rejects.toMatchObject({ name: 'AbortError' })
  await expect(publishRejections(db, rows, life.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(query).toHaveBeenCalledOnce()
})
