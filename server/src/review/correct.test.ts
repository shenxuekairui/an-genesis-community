import { isDeepStrictEqual as same } from 'node:util'
import type { PoolClient } from 'pg'
import { expect, test, vi } from 'vitest'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import { modelExample } from '../../../contracts/model-fixture.ts'
import type { RecordBindings } from '../../../contracts/record-bindings.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { FieldCorrection } from '../../../contracts/review-adoption.ts'
import { inverseBindings } from '../fields/bindings.ts'
import type { Context } from '../records/store.ts'
import { correctField } from './correct.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const actor = { id: id(10), spaceId: id(11) }
const receipt = { jobId: id(12), modelId: 'synthetic-text', elapsedMs: 8, status: 'succeeded', failure: null } as const
const stamp = (n: number) => '2026-12-23T06:12:0' + n + '.000Z'

// Only the pg rows are synthetic. Exercise the real column, adjudication,
// evidence, command/replay, K3 patch and binding checks on the AC24 material.
function fixture() {
  const { request, result } = modelExample()
  const definitions = ['读数时点', '实际时长', '计划时长'].map((label, i): FieldVersion => ({
    fieldId: id(20 + i), fieldVersionId: id(30 + i), version: 1,
    definition: { label, meaning: label, subject: 'B 组', method: '计时', role: i === 2 ? 'planned' : 'actual',
      input: { kind: 'quantity', unit: '分钟' } },
  }))
  const bindings: RecordBindings = { fields: definitions.map(({ fieldVersionId }) => ({ fieldVersionId })) }
  const before: RecordDetail = {
    ...request.targetVersions[0]!, revisionId: id(13), runId: id(14), kind: 'experiment', execution: 'ended',
    relatedIds: [], sourceRefs: [...request.sourceRefs], body: '合成计时记录', filing: 'partial', sections: {},
    occurred: { localDate: null, precision: 'unknown' }, events: [], mergedIds: [], mergedInto: null,
    createdAt: stamp(1), modifiedAt: stamp(2),
  }
  bindings.fields[0]!.entry = { fieldVersionId: id(30), role: 'actual', status: 'confirmed', disputed: false,
    runId: id(14), value: { kind: 'quantity', unit: '分钟', raw: '10.00' }, evidence: [request.sourceRefs[0]!] }
  const body: FieldCorrection = { scope: request, decision: {
    action: 'correct', suggestionId: id(4), fieldVersionId: id(31), raw: '24.0050', reason: '对照计时记录后更正', confirmed: true,
  } }
  const operations = new Map<string, { route: string, payload: object, result: object }>()
  const revisions: { operation: string, reason: string, record: RecordDetail, bindings: RecordBindings }[] = []
  let head = before
  const db = { async query(sql: string, args: unknown[] = []) {
    const key = String(args[0])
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
    if (sql.startsWith('SELECT snapshot FROM records') && key === head.recordId) return { rows: [{ snapshot: head }] }
    if (sql.startsWith('SELECT snapshot FROM revisions')) {
      const row = revisions.find(r => r.record.recordId === key && r.record.version === args[1])
      return { rows: row ? [{ snapshot: row.record }] : [] }
    }
    if (sql.includes('field_bindings AS data') && key === before.revisionId) return { rows: [{ data: bindings }] }
    if (sql.includes('FROM field_versions')) return { rows: definitions.toReversed() }
    if (sql.includes('FROM sources s JOIN source_versions') && key === id(2)) {
      expect(args[1]).toBe(head === before ? undefined : 2)
      return { rows: [{ version: 2, source: { kind: 'text', text: result.transcript },
        created_at: new Date(stamp(0)), parent_version: 1, note: null }] }
    }
    if (sql.includes('FROM source_files sf')) return { rows: [] }
    if (sql.includes('statement_timestamp()')) return { rows: [{ stamp: new Date(stamp(3)) }] }
    if (sql.startsWith('UPDATE records')) {
      if (key !== head.recordId || args[3] !== head.version) return { rowCount: 0 }
      head = args[2] as RecordDetail
      return { rowCount: 1 }
    }
    if (sql.startsWith('UPDATE runs') || sql.startsWith('INSERT INTO record_sources')) return { rowCount: 1 }
    if (sql.startsWith('INSERT INTO revisions')) {
      expect(args[4]).toBe('edit')
      revisions.push({ operation: String(args[3]), reason: String(args[6]), record: args[8] as RecordDetail,
        bindings: args[10] as RecordBindings })
      return { rowCount: 1 }
    }
    if (sql.includes('FROM revisions r JOIN operations o')) {
      const child = operations.get(String(args[1]))
      const row = revisions.find(r => r.record.revisionId === key && r.operation === args[1])
      const value = row?.bindings.fields.find(f => f.fieldVersionId === args[5])?.entry?.value
      return { rowCount: Number(!!row && !!child && child.route === args[2] && same(child.result, args[3]) &&
        row.reason === args[4] && 'bindings' in child.payload && same(child.payload.bindings, row.bindings) &&
        !!value && 'raw' in value && value.raw === args[6]) }
    }
    throw new Error('Unexpected query')
  } } as unknown as PoolClient
  const ctx: Context = { db, actor, operation: id(40),
    storage: { root: 'synthetic', quotaBytes: 10000, maxFileBytes: 1000, freeReserveBytes: 1 } }
  const controller = new AbortController()
  const recheck = vi.fn(async () => ({ receipt, suggestions: result, signal: controller.signal }))
  const save = () => correctField(ctx, receipt.jobId, body, recheck, Infinity)
  return { before, body, ctx, bindings, definitions, controller, result, operations, revisions, recheck, save }
}

test('人工修正仅写更正后的原始精度和出处，保留原时点，原键只重放且更正可逆', async () => {
  const { body, ctx, bindings, result, revisions, operations, recheck, controller, save } = fixture()
  const original = structuredClone({ bindings, result })
  const saved = await save()
  expect(saved).toEqual({ recordId: id(1), version: 4, runId: id(14), revisionId: expect.any(String) })
  const written = revisions[0]!
  expect(written.reason).toBe('人工更正：对照计时记录后更正')
  expect(written.bindings.fields).toStrictEqual([original.bindings.fields[0], { fieldVersionId: id(31), entry: {
    fieldVersionId: id(31), role: 'actual', runId: id(14), status: 'confirmed', disputed: false,
    value: { kind: 'quantity', unit: '分钟', raw: '24.0050' }, evidence: [body.scope.sourceRefs[1]!],
  } }, original.bindings.fields[2]])
  expect({ bindings, result }).toStrictEqual(original)
  expect(inverseBindings(written.bindings, written.bindings, bindings)).toEqual(original.bindings)
  expect(operations.get(written.operation)).toEqual({ route: 'PATCH /api/v1/records/' + id(1), result: saved,
    payload: { baseVersion: 3, reason: written.reason, bindings: written.bindings } })
  const parent = operations.get(ctx.operation)!
  expect(parent.route).toBe('POST /api/v1/ai/jobs/' + receipt.jobId + '/correct')
  for (const text of ['本次共 25 分钟', '24.0050', body.decision.reason]) expect(JSON.stringify(parent)).not.toContain(text)
  controller.abort()
  await expect(save()).resolves.toEqual(saved)
  body.decision.raw = '24.005'
  await expect(save()).rejects.toMatchObject({ status: 409, message: 'OPERATION_REUSED' })
  expect(recheck).toHaveBeenCalledTimes(1)
  expect(revisions).toHaveLength(1)
  expect(operations.size).toBe(2)
})

test('同量异写、带单位或非数值不构成有效更正，文字保留人工原文', async () => {
  const { body, definitions, revisions, operations, save } = fixture()
  for (const raw of ['25', '25.000', '+2.5e1', '25 分钟', '未读清', '']) {
    body.decision.raw = raw
    await expect(save()).rejects.toMatchObject({ status: 400 })
  }
  definitions[1]!.definition.input = { kind: 'text' }
  body.decision.raw = ' 本次共 25 分钟 '
  await expect(save()).rejects.toMatchObject({ status: 400 })
  expect(operations.size).toBe(0)
  body.decision.raw = '本次共 24.0050 分钟'
  await save()
  expect(revisions[0]!.bindings.fields[1]!.entry?.value).toEqual({ kind: 'text', raw: body.decision.raw })
})

test('旧值、错位、未关联、模糊或未勾选的竞争建议均不能通过人工更正覆写', async () => {
  const { body, result, before, revisions, operations, save } = fixture()
  const { decision, scope } = body
  decision.fieldVersionId = id(30)
  await expect(save()).rejects.toMatchObject({ status: 409 })
  decision.suggestionId = id(3)
  await expect(save()).rejects.toMatchObject({ status: 409 })
  decision.suggestionId = id(4)
  decision.fieldVersionId = id(31)
  before.sourceRefs.splice(1, 1)
  await expect(save()).rejects.toMatchObject({ status: 409, message: 'REVIEW_LINK_REQUIRED' })
  before.sourceRefs.splice(1, 0, scope.sourceRefs[1]!)
  const original = result.suggestions[1]!
  const unclear = { ...original, uncertain: true }
  delete unclear.value
  result.suggestions[1] = unclear
  await expect(save()).rejects.toMatchObject({ status: 409 })
  result.suggestions[1] = original
  const start = result.transcript.lastIndexOf('\n') + 1
  const text = '本次共 30 分钟'
  result.transcript = result.transcript.slice(0, start) + text
  scope.sourceRefs[2]!.locator = { kind: 'text', start, end: start + text.length }
  Object.assign(result.suggestions[2]!, { role: 'duration', value: text, sourceRefs: [scope.sourceRefs[2]!] })
  await expect(save()).rejects.toMatchObject({ status: 409, message: 'STALE_PREVIEW' })
  expect(revisions).toHaveLength(0)
  expect(operations.size).toBe(0)
})
