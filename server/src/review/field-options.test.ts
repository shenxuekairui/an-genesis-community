import { isDeepStrictEqual as same } from 'node:util'
import type { PoolClient } from 'pg'
import { expect, test, vi } from 'vitest'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import type { FieldValue } from '../../../contracts/field-value.ts'
import { modelExample } from '../../../contracts/model-fixture.ts'
import type { RecordBindings } from '../../../contracts/record-bindings.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { BatchAdoption } from '../../../contracts/review-adoption.ts'
import { inverseBindings } from '../fields/bindings.ts'
import type { Context } from '../records/store.ts'
import { adoptBatch } from './batch-adopt.ts'
import { reviewFieldOptions } from './field-options.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const actor = { id: id(10), spaceId: id(11) }
const job = { jobId: id(12), modelId: 'synthetic-text', elapsedMs: 8, status: 'succeeded', failure: null } as const
const target = { ...modelExample().request.targetVersions[0]!, revisionId: id(13), runId: id(14) }

// As in reports/read.test.ts, only the pg boundary supplies synthetic rows.
// All three readers, pin validation, evidence checks and adjudication are real.
function fixture(options: { version?: number, sourceVersion?: number, hidden?: boolean } = {}) {
  const { request, result } = modelExample()
  for (const item of result.suggestions) delete item.targetRef
  const definitions = ['读数时点', '实际时长', '计划时长'].map((label, i): FieldVersion => ({
    fieldId: id(20 + i), fieldVersionId: id(30 + i), version: 1,
    definition: { label, meaning: label, subject: 'B 组', method: '计时', role: i === 2 ? 'planned' : 'actual',
      input: { kind: 'quantity', unit: '分钟' } },
  }))
  const bindings: RecordBindings = { fields: definitions.map(({ fieldVersionId }) => ({ fieldVersionId })) }
  const current: FieldValue = {
    fieldVersionId: id(31), role: 'actual', status: 'confirmed', disputed: false,
    runId: target.runId, value: { kind: 'quantity', unit: '分钟', raw: '25.00' }, evidence: [request.sourceRefs[1]!],
  }
  bindings.fields[1]!.entry = current
  const snapshot: RecordDetail = {
    ...target, version: options.version ?? target.version, kind: 'experiment', execution: 'ended', mergedInto: null,
    relatedIds: [], sourceRefs: [...request.sourceRefs], body: '私有正文',
    filing: 'partial', sections: {}, occurred: { localDate: null, precision: 'unknown' }, events: [], mergedIds: [],
    createdAt: '2026-12-23T06:12:02.000Z', modifiedAt: '2026-12-23T06:12:03.000Z',
  }
  const db = { async query(sql: string, args: unknown[] = []) {
    if (sql.includes('to_regclass')) return { rows: [{ legacy: false }] }
    if (sql.includes('SELECT snapshot FROM records') && args[0] === target.recordId) return { rows: [{ snapshot }] }
    if (sql.includes('field_bindings AS data')) return { rows: [{ data: bindings }] }
    if (sql.includes('FROM field_versions')) return { rows: definitions.toReversed() }
    if (sql.includes('FROM sources s JOIN source_versions') && args[0] === id(2)) {
      expect(args[1]).toBeUndefined()
      return { rows: options.hidden ? [] : [{
        version: options.sourceVersion ?? 2, source: { kind: 'text', text: result.transcript },
        created_at: new Date('2026-12-23T06:12:01Z'), parent_version: 1, note: '来源备注',
      }] }
    }
    if (sql.includes('FROM source_files sf')) return { rows: [] }
    throw new Error('Unexpected query')
  } } as unknown as PoolClient
  return { request, result, definitions, current, db, snapshot, bindings,
    load: () => reviewFieldOptions({ db, actor }, job, request, result) }
}

test('三种时间仅与对应固定含义兼容，无自动选中、拟采纳值或材料正文', async () => {
  const { load, result } = fixture()
  result.suggestions.reverse()
  const options = await load()
  expect(options.target).toEqual(target)
  expect(options.jobId).toBe(job.jobId)
  expect(options.fields.map(f => f.current)).toEqual([null, '25.00 分钟', null])
  expect(options.pairs).toHaveLength(9)
  expect(options.pairs.filter(pair => pair.state !== 'manual')).toEqual([
    { fieldVersionId: id(30), suggestionId: id(3), state: 'new' },
    { fieldVersionId: id(31), suggestionId: id(4), state: 'same' },
    { fieldVersionId: id(32), suggestionId: id(5), state: 'new' },
  ])
  for (const marker of ['私有正文', '来源备注', 'proposed', 'batchEligible', '下次计划 30 分钟', 'targetRef', id(2)]) {
    expect(JSON.stringify(options)).not.toContain(marker)
  }
})

test('已确认时长不同显示冲突，保留原精度，争议状态与需手工复核分开', async () => {
  const { load, current, definitions } = fixture()
  current.value = { kind: 'quantity', unit: '分钟', raw: '24.00' }
  definitions[0]!.definition.reference = '未核实的参比'
  definitions[2]!.definition.timepoint = '另一个时点'
  const first = await load()
  expect(first.fields[1]?.current).toBe('24.00 分钟')
  expect(first.pairs.filter(p => p.state !== 'manual')).toEqual([
    { fieldVersionId: id(31), suggestionId: id(4), state: 'conflict' },
  ])
  current.disputed = true
  expect((await load()).pairs.find(p => p.state !== 'manual')?.state).toBe('disputed')
  current.disputed = false
  current.status = 'pending'
  const pending = await load()
  expect(pending.fields[1]?.current).toBeNull()
  expect(pending.pairs.every(p => p.state === 'manual')).toBe(true)
})

test('原值与竞争建议之一等值时不能对自身标记争议，另一个不同值仍可核对', async () => {
  const { request, result, load } = fixture()
  const text = '本次共 30 分钟'
  const third = result.suggestions[2]!
  const start = result.transcript.lastIndexOf('\n') + 1
  result.transcript = result.transcript.slice(0, start) + text
  request.sourceRefs[2]!.locator = { kind: 'text', start, end: start + text.length }
  Object.assign(third, { role: 'duration', value: text, sourceRefs: [request.sourceRefs[2]!] })
  const options = await load()
  expect(options.pairs.filter(p => p.fieldVersionId === id(31)).map(p => p.state))
    .toEqual(['manual', 'manual', 'conflict'])
})

test('仅接受一个已钉住的可见目标，拒绝过期来源、过期目标和超出容量的整张核对表', async () => {
  for (const extra of [false, true]) {
    const { request, load } = fixture()
    if (extra) request.targetVersions.push({ recordId: id(98), version: 2 })
    else request.targetVersions = []
    await expect(load()).rejects.toMatchObject({ status: 400 })
  }
  await expect(fixture({ version: 4 }).load()).rejects.toMatchObject({ status: 409 })
  await expect(fixture({ sourceVersion: 3 }).load()).rejects.toMatchObject({ status: 409 })
  await expect(fixture({ hidden: true }).load()).rejects.toMatchObject({ status: 404 })
  const { load, result } = fixture()
  result.suggestions = Array.from({ length: 171 }, (_, i) => ({ ...result.suggestions[0]!, id: id(100 + i) }))
  await expect(load()).rejects.toMatchObject({ status: 413, message: 'FILE_TOO_LARGE' })
})

// Extend only the pg boundary to exercise the actual command, K3 patch,
// replay and inverse. The database integration run owns transaction rollback.
function batchFixture() {
  const initial = fixture()
  const { snapshot, bindings, request, result } = initial
  delete bindings.fields[1]!.entry
  const body: BatchAdoption = { scope: request, decision: {
    confirmed: true, reason: '逐处核对读数时点与实际时长', choices: [
      { suggestionId: id(4), fieldVersionId: id(31) }, { suggestionId: id(3), fieldVersionId: id(30) },
    ],
  } }
  const operations = new Map<string, { route: string, payload: object, result: object }>()
  const revisions: { operation: string, reason: string, record: RecordDetail, bindings: RecordBindings }[] = []
  let head = snapshot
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
    if (sql.startsWith('SELECT snapshot FROM records') && key === head.recordId) return { rows: [{ snapshot: head }] }
    if (sql.startsWith('SELECT snapshot FROM revisions')) {
      const row = revisions.find(r => r.record.recordId === key && r.record.version === args[1])
      return { rows: row ? [{ snapshot: row.record }] : [] }
    }
    if (sql.includes('statement_timestamp()')) return { rows: [{ stamp: new Date('2026-12-23T06:12:04Z') }] }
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
    if (sql.includes('FROM sources s JOIN source_versions') && head !== snapshot) {
      expect(args[1]).toBe(2)
      return initial.db.query(sql, [key])
    }
    if (sql.includes('FROM revisions r JOIN operations o')) {
      const child = operations.get(String(args[1]))
      const row = revisions.find(r => r.record.revisionId === key && r.operation === args[1])
      return { rowCount: Number(!!row && !!child && child.route === args[2] && same(child.result, args[3]) &&
        row.reason === args[4] && 'bindings' in child.payload && same(child.payload.bindings, row.bindings)) }
    }
    return initial.db.query(sql, args)
  } } as unknown as PoolClient
  const ctx: Context = { db, actor, operation: id(40),
    storage: { root: 'synthetic', quotaBytes: 10000, maxFileBytes: 1000, freeReserveBytes: 1 } }
  const controller = new AbortController()
  const recheck = vi.fn(async () => ({ receipt: job, suggestions: result, signal: controller.signal }))
  const save = () => adoptBatch(ctx, job.jobId, body, recheck, Infinity)
  return { ...initial, body, save, ctx, controller, recheck, operations, revisions }
}

test('AC24 批量核对按含义与原定位写同一版，重试不再写，整组可逆', async () => {
  for (const order of ['012', '021', '102', '120', '201', '210']) {
    const { body, save, ctx, result, bindings, request, controller, recheck, revisions, operations } = batchFixture()
    // Permute actual input lines, positions, selected sources and suggestions.
    // The order in which the reviewer selected the two destinations stays fixed.
    const lines = result.transcript.split('\n')
    const pins = request.sourceRefs
    const indices = [...order].map(Number)
    let start = 0
    for (const i of indices) {
      const end = start + lines[i]!.length
      pins[i]!.locator = { kind: 'text', start, end }
      result.suggestions[i]!.sourceRefs = [structuredClone(pins[i]!)]
      start = end + 1
    }
    request.sourceRefs = indices.map(i => pins[i]!)
    result.transcript = indices.map(i => lines[i]!).join('\n')
    result.suggestions = indices.map(i => result.suggestions[i]!)
    const receipt = await save()
    expect(receipt).toEqual({ ...target, version: 4, revisionId: expect.any(String) })
    expect(operations.get(ctx.operation)?.route).toBe('POST /api/v1/ai/jobs/' + job.jobId + '/adopt-batch')
    const written = revisions[0]!
    expect(operations.get(written.operation)?.route).toBe('PATCH /api/v1/records/' + target.recordId)
    expect(written.reason).toBe(body.decision.reason)
    expect(written.bindings.fields).toStrictEqual([
      ...['10', '25'].map((raw, i) => ({ fieldVersionId: id(30 + i), entry: {
        fieldVersionId: id(30 + i), role: 'actual', status: 'confirmed', disputed: false,
        runId: target.runId, value: { kind: 'quantity', unit: '分钟', raw }, evidence: [pins[i]!],
      } })),
      { fieldVersionId: id(32) },
    ])
    expect(bindings.fields.every(f => !f.entry)).toBe(true)
    expect(inverseBindings(written.bindings, written.bindings, bindings)).toEqual(bindings)
    controller.abort()
    await expect(save()).resolves.toEqual(receipt)
    body.decision.reason += '改变'
    await expect(save()).rejects.toMatchObject({ status: 409, message: 'OPERATION_REUSED' })
    expect(recheck).toHaveBeenCalledTimes(1)
    expect(revisions).toHaveLength(1)
    expect(operations.size).toBe(2)
  }
})

test('批量核对不能隐藏未勾选的竞争值，不能混入同值、计划、错误时点或未关联定位', async () => {
  const { request, result, body, save, bindings, current, snapshot, revisions, operations } = batchFixture()
  const { choices } = body.decision
  const duration = choices[0]!
  choices[0] = { suggestionId: id(5), fieldVersionId: id(32) }
  await expect(save()).rejects.toMatchObject({ status: 409, message: 'STALE_PREVIEW' })
  choices[0] = duration
  const point = choices[1]!
  choices[0] = { ...duration, fieldVersionId: point.fieldVersionId }
  choices[1] = { ...point, fieldVersionId: duration.fieldVersionId }
  await expect(save()).rejects.toMatchObject({ status: 409, message: 'STALE_PREVIEW' })
  choices[0] = duration
  choices[1] = point
  bindings.fields[1]!.entry = current
  await expect(save()).rejects.toMatchObject({ status: 409, message: 'STALE_PREVIEW' })
  delete bindings.fields[1]!.entry
  snapshot.sourceRefs.shift()
  await expect(save()).rejects.toMatchObject({ status: 409, message: 'REVIEW_LINK_REQUIRED' })
  snapshot.sourceRefs.unshift(request.sourceRefs[0]!)
  const start = result.transcript.lastIndexOf('\n') + 1
  const text = '本次共 30 分钟'
  result.transcript = result.transcript.slice(0, start) + text
  request.sourceRefs[2]!.locator = { kind: 'text', start, end: start + text.length }
  Object.assign(result.suggestions[2]!, { role: 'duration', value: text, sourceRefs: [request.sourceRefs[2]!] })
  await expect(save()).rejects.toMatchObject({ status: 409, message: 'STALE_PREVIEW' })
  expect(revisions).toHaveLength(0)
  expect(operations.size).toBe(0)
})

test('批量选择不得重复使用同一建议或同一字段，已过期的核对不写入', async () => {
  const { body, save, controller, recheck, revisions, operations } = batchFixture()
  const [duration, point] = body.decision.choices
  for (const key of ['suggestionId', 'fieldVersionId'] as const) {
    body.decision.choices[1] = { ...point!, [key]: duration![key] }
    await expect(save()).rejects.toMatchObject({ status: 400 })
  }
  expect(recheck).not.toHaveBeenCalled()
  body.decision.choices[1] = point!
  controller.abort()
  await expect(save()).rejects.toMatchObject({ status: 409, message: 'STALE_PREVIEW' })
  expect(revisions).toHaveLength(0)
  expect(operations.size).toBe(0)
})
