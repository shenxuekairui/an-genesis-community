import { isDeepStrictEqual as same } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { beforeEach, expect, test, vi } from 'vitest'
import type { CreateSource } from '../../../contracts/core.ts'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import { confirmedQuantity, type FieldValue } from '../../../contracts/field-value.ts'
import type { RecordBindings } from '../../../contracts/record-bindings.ts'
import type { RecordDetail, SourceRef } from '../../../contracts/records.ts'
import { inverseBindings } from '../fields/bindings.ts'
import type { Context } from '../records/store.ts'
import { prepareInventory, type Inventory } from '../recovery/recovery-inventory.ts'
import type { BackupRevision } from '../recovery/restore-records.ts'
import { disputeField, upholdField, upholdInput, type UpholdInput } from './uphold.ts'

const present = vi.hoisted(() => vi.fn<() => Promise<boolean>>())
vi.mock('../storage/originals.ts', () => ({ originals: () => ({ present }) }))
beforeEach(() => { present.mockReset().mockResolvedValue(true) })

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const stamp = (n: number) => '2026-12-28T00:00:0' + n + '.000'
const actor = { id: id(10), spaceId: id(11) }
const target = { recordId: id(1), revisionId: id(2), version: 2, runId: id(3) }
const file = { name: 'S5.png', mediaType: 'image/png', bytes: 120, localFileId: id(78), sha256: 'a'.repeat(64) }
const fieldVersionId = id(20)
type Operation = { route: string, payload: object, result: object }

function pages(start: number, ...digests: string[]): CreateSource {
  return { kind: 'managed', files: digests.map((digest, i) => ({
    ...file, localFileId: id(start + i), name: (start + i) + '.png', sha256: digest.repeat(64),
  })) }
}

// Only pg rows and the file store are synthetic. The K2 detail/reconcile,
// K3 command/patch, binding reader, human decision and K7 remapper are real.
// Isolation, locking and rollback are left for the database integration run.
function fixture() {
  const sources = new Map<string, { version: number, source: CreateSource }>()
  function text(n: number, value: string): SourceRef {
    sources.set(id(n), { version: 1, source: { kind: 'text', text: '🧪' + value + ' ' } })
    return { sourceId: id(n), version: 1, locator: { kind: 'text', start: 1, end: 1 + Array.from(value).length } }
  }
  const s2 = text(52, 'B 组 −1.40 V，Ag/AgCl')
  const s4 = text(54, 'B 组 −1.50 V，下次改变搅拌条件')
  const s5 = text(55, '核对日志，B 组维持 −1.40 V')
  const definitions: FieldVersion[] = [
    { fieldId: id(61), fieldVersionId: id(21), version: 1, definition: {
      label: '搅拌', meaning: '下次搅拌条件', role: 'planned', subject: 'B 组', method: '讨论', input: { kind: 'text' },
    } },
    { fieldId: id(60), fieldVersionId, version: 1, definition: {
      label: '电位', meaning: '实际电位', role: 'actual', subject: 'B 组', method: '日志核对',
      input: { kind: 'quantity', unit: 'V' }, reference: 'Ag/AgCl',
    } },
  ]
  const disputed: FieldValue = {
    fieldVersionId, role: 'actual', status: 'confirmed', disputed: true, runId: target.runId, reference: 'Ag/AgCl',
    value: { kind: 'quantity', raw: '−1.40', unit: 'V' }, evidence: [s2, s4],
  }
  const bindings: RecordBindings = { fields: [
    { fieldVersionId: id(21), entry: { fieldVersionId: id(21), role: 'planned', status: 'confirmed', disputed: false,
      value: { kind: 'text', raw: '下次改变搅拌条件' }, evidence: [structuredClone(s4)] } },
    { fieldVersionId, entry: disputed },
  ] }
  const before: RecordDetail = {
    ...target, kind: 'experiment', execution: 'ended', body: '合成记录', filing: 'partial', sections: {},
    sourceRefs: [s2, s4, s5], relatedIds: [], mergedIds: [], mergedInto: null, events: [],
    occurred: { localDate: null, precision: 'unknown' }, createdAt: stamp(1) + 'Z', modifiedAt: stamp(2) + 'Z',
  }
  const input: UpholdInput = { target: { ...target }, fieldVersionId, evidence: [s5], reason: '已核对 S5 日志' }
  const operations = new Map<string, Operation>()
  const fileIds = new Map([[file.localFileId, id(79)]])
  const revisions: BackupRevision[] = []
  const state = { head: before, hidden: false, verified: true }
  const db = { async query(sql: string, args: unknown[] = []) {
    const key = String(args[0])
    if (sql.startsWith('SELECT 1 WHERE current_space()')) return { rowCount: Number(key === actor.spaceId) }
    if (sql.startsWith('SELECT route=')) {
      const prior = operations.get(key)
      return { rows: prior ? [{ same: prior.route === args[1] && same(prior.payload, args[2]), result: prior.result }] : [] }
    }
    if (sql.startsWith('INSERT INTO operations')) {
      expect(operations.has(key)).toBe(false)
      operations.set(key, { route: String(args[1]), payload: args[2] as object, result: args[3] as object })
      return { rowCount: 1 }
    }
    if (sql.includes('to_regclass')) return { rows: [{ legacy: false }] }
    if (sql.startsWith('SELECT snapshot FROM')) {
      const snapshot = args[1] === undefined ? state.head : revisions.find(r => r.snapshot.version === args[1])?.snapshot
      return { rows: !state.hidden && snapshot?.recordId === key ? [{ snapshot }] : [] }
    }
    if (sql.includes('field_bindings AS data')) {
      const data = key === target.revisionId ? bindings : revisions.find(r => r.snapshot.revisionId === key)?.bindings
      return { rows: data ? [{ data }] : [] }
    }
    if (sql.includes('FROM field_versions')) return { rows: definitions.toReversed() }
    if (sql.includes('FROM sources s JOIN source_versions')) {
      const row = sources.get(key)
      return { rows: row && (args[1] === undefined || args[1] === row.version) ?
        [{ ...row, parent_version: null, note: null, created_at: new Date(stamp(0) + 'Z') }] : [] }
    }
    if (sql.includes('FROM source_files sf')) {
      const source = sources.get(key)?.source
      return { rows: source?.kind === 'managed' ? source.files.map((item, position) => {
        if (!fileIds.has(item.localFileId)) fileIds.set(item.localFileId, id(300 + fileIds.size))
        return {
          position, local_file_id: item.localFileId, verified: state.verified,
          id: fileIds.get(item.localFileId), bytes: item.bytes, sha256: item.sha256,
          relative_path: null, captured_at: null, name: item.name, media_type: item.mediaType,
        }
      }) : [] }
    }
    if (sql.includes('array_agg(other.id')) return { rows: [] }
    if (sql.includes('statement_timestamp()')) return { rows: [{ stamp: new Date(stamp(3) + 'Z') }] }
    if (sql.startsWith('UPDATE records')) {
      if (key !== state.head.recordId || args[3] !== state.head.version) return { rowCount: 0 }
      state.head = args[2] as RecordDetail
      return { rowCount: 1 }
    }
    if (sql.startsWith('UPDATE runs')) return { rowCount: 1 }
    if (sql.startsWith('INSERT INTO revisions')) {
      revisions.push({
        operationId: String(args[3]), action: String(args[4]), authorId: String(args[5]), reason: String(args[6]),
        undoes: null, restores: null, snapshot: args[8] as RecordDetail, createdAt: stamp(3) + '001Z',
        bindings: args[10] as RecordBindings, evidence: [],
      })
      return { rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO record_sources')) {
      expect(args[1]).toBe('record')
      return { rowCount: 1 }
    }
    if (sql.includes('FROM revisions r JOIN operations o')) {
      const child = operations.get(String(args[1]))
      const revision = revisions.find(r => r.snapshot.revisionId === key && r.operationId === args[1])
      return { rowCount: Number(!!revision && !!child && child.route === args[2] && same(child.result, args[3]) &&
        revision.reason === args[4] && 'bindings' in child.payload && same(revision.bindings, child.payload.bindings)) }
    }
    throw new Error('Unexpected query: ' + sql)
  } } as unknown as PoolClient
  const ctx: Context = { db, actor, operation: id(12),
    storage: { root: 'synthetic', quotaBytes: 10000, maxFileBytes: 1000, freeReserveBytes: 1 } }
  return { ctx, input, before, disputed, bindings, s2, s4, s5, definitions, sources, state, revisions, operations }
}

function confirmedFixture() {
  const { disputed: original, ...rest } = fixture()
  original.disputed = false
  original.evidence = []
  const mark = { ...rest.input, evidence: [rest.s2, rest.s4], reason: 'S4 讨论电位与 S2 纸本不符' }
  return { ...rest, original, mark }
}

test('AC23 从无依据的已确认数值手工标争议，再由 S5 核准，只改变争议标记和依据', async () => {
  const { ctx, original, mark, input, bindings, s2, s4, s5, definitions, revisions, operations } = confirmedFixture()
  const prior = structuredClone(bindings)
  const potential = definitions[1]!
  expect(confirmedQuantity(potential, original)).toEqual({ raw: '−1.40', unit: 'V' })
  const flagged = await disputeField(ctx, mark)
  expect(flagged).toEqual({ ...target, version: 3, revisionId: expect.any(String) })
  expect(operations.get(ctx.operation)?.route).toBe('POST /api/v1/review/dispute')
  expect(operations.get(revisions[0]!.operationId)?.route).toBe('PATCH /api/v1/records/' + target.recordId)
  expect(revisions[0]).toMatchObject({ action: 'edit', reason: mark.reason, authorId: actor.id, evidence: [] })
  const flag = { ...original, disputed: true, evidence: [s2, s4] }
  expect(revisions[0]!.bindings!.fields).toStrictEqual([prior.fields[0], { fieldVersionId, entry: flag }])
  expect(confirmedQuantity(potential, revisions[0]!.bindings!.fields[1]!.entry)).toBeNull()
  await expect(upholdField(ctx, mark)).rejects.toThrow('OPERATION_REUSED')
  await expect(disputeField(ctx, { ...mark, reason: '更改理由' })).rejects.toThrow('OPERATION_REUSED')
  const next = { ...ctx, operation: id(96) }
  await expect(disputeField(next, { ...mark, target: flagged })).rejects.toThrow('STALE_PREVIEW')
  const saved = await upholdField(next, { ...input, target: flagged })
  expect(saved).toMatchObject({ recordId: target.recordId, runId: target.runId, version: 4 })
  expect(revisions[1]!.bindings!.fields).toStrictEqual([prior.fields[0], { fieldVersionId,
    entry: { ...original, disputed: false, evidence: [s2, s4, s5] } }])
  expect(confirmedQuantity(potential, revisions[1]!.bindings!.fields[1]!.entry)).toEqual({ raw: '−1.40', unit: 'V' })
  await expect(disputeField(ctx, mark)).resolves.toStrictEqual(flagged)
  expect(bindings).toStrictEqual(prior)
  expect(revisions[0]!.bindings!.fields[1]!.entry).toStrictEqual(flag)
  expect(revisions).toHaveLength(2)
  expect(operations.size).toBe(4)
})

test('原有 S2 时可只补 S4，不能用同源新选区、过期版次或失配参比', async () => {
  const { ctx, original, mark, before, s2, s4, sources, revisions, operations } = confirmedFixture()
  original.evidence = [s2]
  const cropped: SourceRef = { ...s2, locator: { kind: 'text', start: 1, end: 4 } }
  before.sourceRefs.push(cropped)
  await expect(disputeField(ctx, { ...mark, evidence: [cropped] })).rejects.toThrow('INVALID_INPUT')
  await expect(disputeField(ctx, { ...mark, target: { ...target, revisionId: id(86) } })).rejects.toThrow('STALE_PREVIEW')
  sources.get(s4.sourceId)!.version++
  await expect(disputeField(ctx, mark)).rejects.toThrow('STALE_PREVIEW')
  sources.get(s4.sourceId)!.version--
  original.reference = 'SCE'
  await expect(disputeField(ctx, mark)).rejects.toThrow('INVALID_INPUT')
  original.reference = 'Ag/AgCl'
  expect(operations.size).toBe(0)
  await disputeField(ctx, { ...mark, evidence: [s4] })
  expect(revisions[0]!.bindings!.fields[1]!.entry).toStrictEqual({ ...original, disputed: true, evidence: [s2, s4] })
})

test('仅精确关联的两处独立证据可标记，不以整份、同源两段或空白代替', async () => {
  const { ctx, original, mark, before, s2, s4, sources, revisions, operations } = confirmedFixture()
  const cropped: SourceRef = { ...s2, locator: { kind: 'text', start: 1, end: 4 } }
  const whole = { sourceId: s2.sourceId, version: s2.version }
  before.sourceRefs.push(cropped, whole)
  for (const evidence of [[s2], [s2, cropped], [whole, s4]]) {
    await expect(disputeField(ctx, { ...mark, evidence })).rejects.toThrow('INVALID_INPUT')
  }
  const copy = { ...s2, sourceId: id(56) }
  sources.set(copy.sourceId, structuredClone(sources.get(s2.sourceId)!))
  before.sourceRefs.push(copy)
  await expect(disputeField(ctx, { ...mark, evidence: [s2, copy] })).rejects.toThrow('INVALID_INPUT')
  original.evidence = [whole]
  await expect(disputeField(ctx, { ...mark, evidence: [s4] })).rejects.toThrow('INVALID_INPUT')
  before.sourceRefs.shift()
  await expect(disputeField(ctx, mark)).rejects.toThrow('REVIEW_LINK_REQUIRED')
  before.sourceRefs.push(s2)
  original.evidence = [s2]
  sources.get(s2.sourceId)!.source = { kind: 'text', text: ' '.repeat(48) }
  await expect(disputeField(ctx, { ...mark, evidence: [s4] })).rejects.toThrow('INVALID_INPUT')
  expect(revisions).toHaveLength(0)
  expect(operations.size).toBe(0)
})

test('标争议时同一原件的页和重复登记的选区只能算一次，独立页可作依据', async () => {
  const { ctx, mark, original, s2, s5, before, sources, revisions, operations } = confirmedFixture()
  sources.get(s2.sourceId)!.source = pages(100, 'a')
  sources.get(s5.sourceId)!.source = pages(200, 'a', 'b')
  s2.locator = { kind: 'page', page: 1 }
  s5.locator = { kind: 'region', page: 1, x: 0, y: 0, w: 0.5, h: 1 }
  await expect(disputeField(ctx, { ...mark, evidence: [s2, s5] })).rejects.toThrow('INVALID_INPUT')
  original.evidence = [s2]
  await expect(disputeField(ctx, { ...mark, evidence: [s5] })).rejects.toThrow('INVALID_INPUT')
  expect(operations.size).toBe(0)
  const independent: SourceRef = { ...s5, locator: { kind: 'page', page: 2 } }
  before.sourceRefs.push(independent)
  await disputeField(ctx, { ...mark, evidence: [independent] })
  expect(revisions[0]!.bindings!.fields[1]!.entry).toStrictEqual({ ...original, disputed: true, evidence: [s2, independent] })
})

test('拒绝跨号、无理由、传替代值或标记计划、未确认、无定量值的字段', async () => {
  const { ctx, mark, original, operations, revisions } = confirmedFixture()
  await expect(disputeField({ ...ctx, actor: { ...actor, spaceId: id(88) } }, mark)).rejects.toThrow('NOT_FOUND')
  for (const edit of [{ reason: ' ' }, { reason: '坏\0值' }, { value: '−1.50' }, { reference: 'SCE' }, { disputed: true }]) {
    await expect(disputeField(ctx, { ...mark, ...edit })).rejects.toThrow('INVALID_INPUT')
  }
  await expect(disputeField(ctx, { ...mark, fieldVersionId: id(21) })).rejects.toThrow('STALE_PREVIEW')
  original.status = 'pending'
  await expect(disputeField(ctx, mark)).rejects.toThrow('STALE_PREVIEW')
  original.status = 'confirmed'
  original.detection = 'below_loq'
  original.value = null
  await expect(disputeField(ctx, mark)).rejects.toThrow('STALE_PREVIEW')
  expect(operations.size).toBe(0)
  expect(revisions).toHaveLength(0)
})

test('AC23 人工维持 B 组原值，仅在正常子编辑中补 S5，三处证据与计划通过 K7 重映射', async () => {
  const { ctx, input, before, disputed, bindings, s2, s4, s5, definitions, sources, revisions, operations } = fixture()
  const prior = structuredClone(bindings)
  expect(confirmedQuantity(definitions[1]!, disputed)).toBeNull()
  const saved = await upholdField(ctx, input)
  expect(saved).toEqual({ ...target, version: 3, revisionId: expect.any(String) })
  expect(saved.revisionId).not.toBe(target.revisionId)
  expect(bindings).toStrictEqual(prior)
  expect(revisions).toHaveLength(1)
  const revision = revisions[0]!
  const updated = revision.bindings!
  expect(revision).toMatchObject({ action: 'edit', reason: input.reason, authorId: actor.id, evidence: [] })
  expect(revision.snapshot).toStrictEqual({ ...before, ...saved, modifiedAt: stamp(3) + 'Z' })
  expect(updated.fields).toStrictEqual([bindings.fields[0], { fieldVersionId,
    entry: { ...disputed, disputed: false, evidence: [s2, s4, s5] } }])
  expect(confirmedQuantity(definitions[1]!, updated.fields[1]!.entry)).toEqual({ raw: '−1.40', unit: 'V' })
  expect(operations.size).toBe(2)
  expect(revision.operationId).not.toBe(ctx.operation)
  expect(operations.get(revision.operationId)).toStrictEqual({
    route: 'PATCH /api/v1/records/' + target.recordId,
    payload: { baseVersion: 2, reason: input.reason, bindings: updated }, result: saved,
  })
  expect(operations.get(ctx.operation)?.result).toEqual({ record: saved, childOperationId: revision.operationId })
  expect(JSON.stringify(operations.get(ctx.operation))).not.toContain(input.reason)
  const original = structuredClone(bindings)
  original.fields[1]!.entry = { ...disputed, disputed: false, evidence: [s2] }
  expect(inverseBindings(updated, bindings, original)).toBeUndefined()
  expect(inverseBindings(updated, updated, bindings)).toEqual(bindings)

  const initial: BackupRevision = { action: 'create', operationId: id(71), authorId: actor.id, reason: null,
    undoes: null, restores: null, evidence: [], bindings: original, createdAt: stamp(1) + '001Z',
    snapshot: { ...before, version: 1, revisionId: id(73), modifiedAt: before.createdAt } }
  const flagged = { ...initial, action: 'edit', operationId: id(72), reason: 'S4 冲突',
    createdAt: stamp(2) + '001Z', bindings, snapshot: before }
  const versions = [...sources].map(([sourceId, row]) => ({ authorId: actor.id,
    detail: { ...row, sourceId, parentVersion: null, files: [], note: null, createdAt: stamp(0) + '001Z' } }))
  const inventory: Inventory = {
    records: { heads: [revision.snapshot], revisions: [initial, flagged, revision] }, workflows: [], folders: [],
    sources: { heads: versions.map(({ detail: { sourceId, version, createdAt } }) => ({ sourceId, version, createdAt })),
      versions, files: [] },
    fields: definitions.map((snapshot, i) => ({ snapshot, authorId: actor.id, operationId: id(80 + i),
      committedAt: stamp(0) + '001Z' })),
  }
  const { mapped, plan } = prepareInventory(inventory, new Map())
  expect(mapped.records.revisions[2]!.bindings!.fields[0]!.entry).toMatchObject({
    role: 'planned', value: bindings.fields[0]!.entry!.value,
    evidence: [{ ...s4, sourceId: plan.remap('source', s4.sourceId) }],
  })
  const restored = mapped.records.revisions[2]!.bindings!.fields[1]!.entry!
  expect(restored.evidence).toStrictEqual([s2, s4, s5].map(ref => ({
    ...ref, sourceId: plan.remap('source', ref.sourceId),
  })))
  expect(restored).toMatchObject({ value: disputed.value, disputed: false, reference: 'Ag/AgCl' })
})

test('同键重放只取原修订，改理由或定位拒绝，旧版新键不可覆盖，隐藏后不返回回执', async () => {
  const { ctx, input, state, s4, revisions } = fixture()
  const saved = await upholdField(ctx, input)
  await expect(upholdField(ctx, input)).resolves.toStrictEqual(saved)
  for (const edit of [{ reason: '另一个理由' }, { evidence: [s4] }]) {
    await expect(upholdField(ctx, { ...input, ...edit })).rejects.toThrow('OPERATION_REUSED')
  }
  await expect(upholdField({ ...ctx, operation: id(94) }, input)).rejects.toThrow('STALE_PREVIEW')
  state.head = { ...state.head, version: 4, revisionId: id(95) }
  await expect(upholdField(ctx, input)).resolves.toStrictEqual(saved)
  expect(revisions).toHaveLength(1)
  state.hidden = true
  await expect(upholdField(ctx, input)).rejects.toThrow('NOT_FOUND')
})

test('核准显式零保持小数精度，混选旧依据不会重复或改序，重放必须仍有匹配的子操作', async () => {
  const { ctx, input, disputed, operations, revisions, s2, s4, s5 } = fixture()
  disputed.value = { kind: 'quantity', raw: '0.000', unit: 'V' }
  const request = { ...input, evidence: [s4, s5, s2] }
  await upholdField(ctx, request)
  expect(revisions[0]!.bindings!.fields[1]!.entry).toEqual({
    ...disputed, value: { kind: 'quantity', raw: '0.000', unit: 'V' }, disputed: false, evidence: [s2, s4, s5],
  })
  operations.delete(revisions[0]!.operationId)
  await expect(upholdField(ctx, request)).rejects.toThrow('STALE_PREVIEW')
  expect(revisions).toHaveLength(1)
})

test('空白片段、无定量读数及已过期会话不得核准', async () => {
  const { ctx, input, disputed, sources, s5, revisions } = fixture()
  const expired = { ...ctx, actor: { ...ctx.actor, sessionDeadline: performance.now() - 1 } }
  await expect(upholdField(expired, input)).rejects.toThrow('SESSION_EXPIRED')
  sources.get(s5.sourceId)!.source = { kind: 'text', text: ' '.repeat(32) }
  await expect(upholdField(ctx, input)).rejects.toThrow('INVALID_INPUT')
  disputed.detection = 'below_loq'
  disputed.value = null
  await expect(upholdField(ctx, input)).rejects.toThrow('STALE_PREVIEW')
  expect(revisions).toHaveLength(0)
})

test('不接受前端传值、状态、来源链、非法理由、空定位或没有新来源的裁决', async () => {
  const { ctx, input, before, s2, s4, s5, operations } = fixture()
  const cropped = { ...s2, locator: { kind: 'text' as const, start: 1, end: 3 } }
  before.sourceRefs.push(cropped)
  const invalid = [
    { value: '−1.50 V' }, { disputed: false }, { status: 'confirmed' }, { reason: ' ' }, { reason: '坏\0值' },
    { target: { ...target, value: 1 } }, { evidence: [{ ...s5, derivedFrom: s2 }] },
    { evidence: [] }, { evidence: [s5, s5] }, { evidence: [{ sourceId: s5.sourceId, version: 1 }] },
    { evidence: [s2, s4] }, { evidence: [cropped] },
  ]
  for (const edit of invalid) await expect(upholdField(ctx, { ...input, ...edit })).rejects.toThrow('INVALID_INPUT')
  expect(operations.size).toBe(0)
})

test('同一份文字换编号不能单独解除争议', async () => {
  const { ctx, input, before, s2, sources, revisions } = fixture()
  const copy = { ...s2, sourceId: id(56) }
  sources.set(copy.sourceId, structuredClone(sources.get(s2.sourceId)!))
  before.sourceRefs.push(copy)
  await expect(upholdField(ctx, { ...input, evidence: [copy] })).rejects.toThrow('INVALID_INPUT')
  expect(revisions).toHaveLength(0)
})

test('仅有整份来源、相邻选区或事件证据都无法代替 S5 精确关联', async () => {
  const { ctx, input, before, s5, revisions } = fixture()
  before.sourceRefs.splice(2, 1, { sourceId: s5.sourceId, version: 1 },
    { ...s5, locator: { kind: 'text', start: 0, end: 2 } })
  before.events.push({ id: id(99), kind: 'note', body: '补记', sourceRefs: [s5], occurred: before.occurred,
    recordedAt: before.modifiedAt })
  await expect(upholdField(ctx, input)).rejects.toMatchObject({ status: 409, message: 'REVIEW_LINK_REQUIRED' })
  expect(revisions).toHaveLength(0)
})

test('拒绝异号、错修订、错运行、合并目标、已解除的争议与失配定义', async () => {
  const { ctx, input, before, disputed, definitions, operations } = fixture()
  await expect(upholdField({ ...ctx, actor: { ...actor, spaceId: id(88) } }, input)).rejects.toThrow('NOT_FOUND')
  await expect(upholdField(ctx, { ...input, target: { ...target, recordId: id(89) } })).rejects.toThrow('NOT_FOUND')
  for (const patch of [{ version: 1 }, { revisionId: id(86) }, { runId: id(87) }]) {
    await expect(upholdField(ctx, { ...input, target: { ...target, ...patch } })).rejects.toThrow('STALE_PREVIEW')
  }
  before.mergedInto = id(88)
  await expect(upholdField(ctx, input)).rejects.toThrow('STALE_PREVIEW')
  before.mergedInto = null
  disputed.disputed = false
  await expect(upholdField(ctx, input)).rejects.toThrow('STALE_PREVIEW')
  disputed.disputed = true
  disputed.status = 'disputed'
  await expect(upholdField(ctx, input)).rejects.toThrow('STALE_PREVIEW')
  disputed.status = 'confirmed'
  definitions[0]!.definition.role = 'actual'
  await expect(upholdField(ctx, input)).rejects.toThrow('INVALID_INPUT')
  expect(operations.size).toBe(0)
})

test('原 S2、新 S5 都须在当前空间可读且版本未变，定位须在真实码点范围内', async () => {
  for (const index of [0, 2]) {
    const { ctx, input, sources, before } = fixture()
    const ref = before.sourceRefs[index]!
    sources.get(ref.sourceId)!.version++
    await expect(upholdField(ctx, input)).rejects.toThrow('STALE_PREVIEW')
    sources.get(ref.sourceId)!.version--
    ref.locator = { kind: 'text', start: 0, end: 999 }
    await expect(upholdField(ctx, input)).rejects.toThrow('STALE_PREVIEW')
    sources.delete(ref.sourceId)
    await expect(upholdField(ctx, input)).rejects.toThrow('NOT_FOUND')
  }
})

test('S5 托管原件必须由 K3 复核实际字节和摘要，外链不得代替原件', async () => {
  const { ctx, input, sources, s5, state, operations } = fixture()
  const source = sources.get(s5.sourceId)!
  source.source = { kind: 'external', locator: 'synthetic-location' }
  s5.locator = { kind: 'cell', sheet: '表', row: 1, column: 1 }
  await expect(upholdField(ctx, input)).rejects.toThrow('INVALID_INPUT')
  s5.locator = { kind: 'page', page: 1 }
  await expect(upholdField(ctx, input)).rejects.toThrow('INVALID_INPUT')
  source.source = { kind: 'managed', files: [file] }
  state.verified = false
  await expect(upholdField(ctx, input)).rejects.toThrow('ATTACHMENT_MISSING')
  expect(present).not.toHaveBeenCalled()
  state.verified = true
  present.mockResolvedValueOnce(false)
  await expect(upholdField(ctx, input)).rejects.toThrow('ATTACHMENT_MISSING')
  expect(present).toHaveBeenCalledExactlyOnceWith(actor.spaceId, id(79), file)
  expect(operations.size).toBe(0)
})

test('已关联的图片不能用单元格定位，选区越界也不能维持原值', async () => {
  const { ctx, input, s5, sources, operations, revisions } = fixture()
  sources.get(s5.sourceId)!.source = pages(100, 'a')
  s5.locator = { kind: 'cell', sheet: '表', row: 1, column: 1 }
  expect(Check(upholdInput, input)).toBe(false)
  await expect(upholdField(ctx, input)).rejects.toThrow('INVALID_INPUT')
  s5.locator = { kind: 'region', page: 2, x: 0, y: 0, w: 1, h: 1 }
  await expect(upholdField(ctx, input)).rejects.toThrow('STALE_PREVIEW')
  expect(operations.size).toBe(0)
  expect(revisions).toHaveLength(0)
})

test('同一原件改名再登记并裁剪不能单独解除争议，选入独立页后保留整条证据链', async () => {
  const { ctx, input, s2, s4, s5, before, sources, bindings, disputed, operations, revisions } = fixture()
  sources.get(s2.sourceId)!.source = pages(100, 'b', 'a')
  sources.get(s5.sourceId)!.source = pages(200, 'a', 'c')
  s2.locator = { kind: 'page', page: 2 }
  s5.locator = { kind: 'region', page: 1, x: 0.2, y: 0.2, w: 0.4, h: 0.4 }
  const fresh: SourceRef = { ...s5, locator: { kind: 'page', page: 2 } }
  before.sourceRefs.push(fresh)
  const prior = structuredClone(bindings)
  expect(Check(upholdInput, input)).toBe(true)
  await expect(upholdField(ctx, input)).rejects.toThrow('INVALID_INPUT')
  expect(operations.size).toBe(0)
  expect(revisions).toHaveLength(0)

  await upholdField(ctx, { ...input, evidence: [s5, fresh] })
  expect(revisions).toHaveLength(1)
  expect(bindings).toStrictEqual(prior)
  expect(revisions[0]!.bindings!.fields).toStrictEqual([prior.fields[0], { fieldVersionId,
    entry: { ...disputed, disputed: false, evidence: [s2, s4, s5, fresh] } }])
})

test('旧证据只引用第二页区域时，其未引用的第一页重复不妨碍新依据', async () => {
  const { ctx, input, s2, s4, s5, sources, revisions } = fixture()
  sources.get(s2.sourceId)!.source = pages(100, 'a', 'b')
  sources.get(s5.sourceId)!.source = pages(200, 'a', 'b')
  s2.locator = { kind: 'region', page: 2, x: 0, y: 0, w: 0.5, h: 1 }
  s5.locator = { kind: 'page', page: 1 }
  await upholdField(ctx, input)
  expect(revisions[0]!.bindings!.fields[1]!.entry).toMatchObject({ disputed: false, evidence: [s2, s4, s5] })
})

test('保留历史单元格和整份绑定，重复原件无效，另补可核实的文字可解除争议', async () => {
  for (const cell of [true, false]) {
    const { ctx, input, s2, s4, s5, before, sources, revisions } = fixture()
    sources.get(s2.sourceId)!.source = pages(100, 'a')
    if (cell) s2.locator = { kind: 'cell', sheet: '历史表', row: 1, column: 2 }
    else delete s2.locator
    const copy: SourceRef = { sourceId: id(56), version: 1, locator: { kind: 'page', page: 1 } }
    sources.set(copy.sourceId, { version: 1, source: pages(200, 'a') })
    before.sourceRefs.push(copy)
    await expect(upholdField(ctx, { ...input, evidence: [copy] })).rejects.toThrow('INVALID_INPUT')
    await upholdField(ctx, input)
    expect(revisions).toHaveLength(1)
    expect(revisions[0]!.bindings!.fields[1]!.entry!.evidence).toStrictEqual([s2, s4, s5])
  }
})
