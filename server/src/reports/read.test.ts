import { expect, test } from 'vitest'
import type { PoolClient } from 'pg'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import type { Measurement } from '../../../contracts/measurements.ts'
import type { BindingDetail } from '../../../contracts/record-bindings.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import { isReportSnapshot } from '../../../contracts/report.ts'
import { projectRecord } from './projection.ts'
import { readReportFacts, readReportSnapshot } from './read.ts'

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const actor = { id: uuid(1), spaceId: uuid(2) }
const stamp = new Date('2026-12-23T06:12:01.123Z')
const receipt = { recordId: uuid(3), revisionId: uuid(4), runId: uuid(5), version: 3 }
const occurred = { precision: 'day', localDate: '2026-12-23' } as const
const record: RecordDetail = {
  ...receipt, occurred, kind: 'experiment', execution: 'ended', filing: 'archived',
  body: '不应包含正文', sections: { interpretation: '不应包含推断' },
  relatedIds: [], mergedInto: null, mergedIds: [], sourceRefs: [],
  createdAt: stamp.toISOString(), modifiedAt: stamp.toISOString(),
  events: [
    { kind: 'return', id: uuid(6), recordedAt: stamp.toISOString(), occurred, body: '不应包含位置' },
    { kind: 'measurement', id: uuid(7), recordedAt: stamp.toISOString(), occurred, body: '追加测量' },
  ],
}
const actual: FieldVersion = {
  fieldId: uuid(8), fieldVersionId: uuid(9), version: 1,
  definition: { label: '浓度', subject: '苹果酸', meaning: '浓度', method: '配制', role: 'actual',
    input: { kind: 'quantity', unit: 'M' } },
}
const empty: FieldVersion = {
  fieldId: uuid(10), fieldVersionId: uuid(11), version: 2,
  definition: { label: '产率', subject: '产物', meaning: '产率', method: '核磁', role: 'result',
    input: { kind: 'quantity', unit: '%' } },
}
const hypothesis: FieldVersion = {
  fieldId: uuid(12), fieldVersionId: uuid(13), version: 1,
  definition: { label: '搅拌假设', subject: '搅拌', meaning: '搅拌', method: '讨论', role: 'hypothesis',
    input: { kind: 'text' } },
}
const detail: BindingDetail = {
  ...receipt, definitions: [actual, empty, hypothesis],
  bindings: { fields: [
    { fieldVersionId: actual.fieldVersionId, entry: {
      fieldVersionId: actual.fieldVersionId, role: 'actual', runId: receipt.runId, status: 'confirmed',
      disputed: false, evidence: [], value: { kind: 'quantity', raw: '0.100', unit: 'M' },
    } },
    { fieldVersionId: empty.fieldVersionId },
    { fieldVersionId: hypothesis.fieldVersionId, entry: {
      fieldVersionId: hypothesis.fieldVersionId, role: 'hypothesis', status: 'confirmed',
      disputed: false, evidence: [], value: { kind: 'text', raw: '不应包含假设原文' },
    } },
  ] },
}

// Synthetic rows at the PoolClient boundary. Exercise the real record,
// binding and measurement readers. RLS and SQL execution require the PG suite.
function context(options: { space?: string, head?: RecordDetail, paged?: boolean } = {}) {
  const pages: string[] = []
  const measurements: Measurement[] = Array.from({ length: options.paged ? 17 : 1 }, (_, i) => ({
    record: receipt, measurementId: uuid(100 + i), label: '测量', assets: [],
    readings: [{ label: '产率', status: 'received' }],
  }))
  const db = { async query(sql: string, args: unknown[] = []) {
    if (sql.includes('statement_timestamp()')) return {
      rows: args[0] === (options.space ?? actor.spaceId) ? [{ stamp }] : [],
    }
    if (sql.includes('to_regclass')) return { rows: [{ legacy: false }] }
    if (sql.includes('SELECT snapshot FROM records')) {
      return { rows: args[0] === receipt.recordId ? [{ snapshot: options.head ?? record }] : [] }
    }
    if (sql.includes('field_bindings AS data')) return { rows: [{ data: detail.bindings }] }
    if (sql.includes('FROM field_versions')) return { rows: [...detail.definitions].reverse() }
    if (sql.includes('FROM measurements')) {
      if (args[1]) pages.push(String(args[1]))
      return { rows: measurements.filter(m => !args[1] || m.measurementId > String(args[1]))
        .slice(0, Number(args[2])).map(snapshot => ({ snapshot })) }
    }
    if (sql.includes('FROM visible_analyses')) {
      expect(args[0]).toEqual([receipt.recordId])
      return { rows: [{
        recordIds: [receipt.recordId], analysisId: uuid(30), sequence: 3, latestVersion: 2, selectedVersion: 1,
        selected: { action: 'revise', analysisId: uuid(30), sequence: 1, baseSequence: 0, version: 1,
          label: '分析', body: '不应包含分析正文', inputs: { runs: [], measurementIds: [uuid(100)] },
          readings: [{ label: '定量', status: 'quantified', raw: '0', unit: '%' }] },
      }] }
    }
    throw new Error('Unexpected test query')
  } } as unknown as PoolClient
  return { db, actor, pages }
}

test('真实读模型按修订钉住字段，空槽和明确零分开，翻过测量页，回传按事件计数', async () => {
  const ctx = context({ paged: true })
  const { snapshot, targets, stats } = await readReportFacts(ctx, { recordIds: [receipt.recordId, receipt.recordId] })
  expect(isReportSnapshot(snapshot)).toBe(true)
  expect(snapshot.asOf).toBe(stamp.toISOString())
  expect(ctx.pages).toEqual([uuid(115)])
  expect(stats).toMatchObject({ runs: 1, returns: 1, measurements: 17, analyses: 1, quantifiedResults: 0 })
  expect(snapshot.comparisons[0]!.rows[0]!.result).toMatchObject({ original: '0.100 M', value: 100 })
  expect(snapshot.comparisons[1]!.rows[0]!.result).toEqual({ state: 'unrecorded' })
  expect(snapshot.comparisons.at(-1)!.rows[0]!.result).toMatchObject({ state: 'excluded', original: '0 %' })
  expect(snapshot.statements.find(s => s.kind === 'hypothesis')?.refs).toEqual(['R-1'])
  expect(targets[0]).toEqual({ code: 'R-1', kind: 'record', record: receipt })
  expect(targets.at(-1)).toMatchObject({ kind: 'analysis', sequence: 3, selectedVersion: 1 })
  expect(JSON.stringify(snapshot)).not.toMatch(/不应包含|00000000-|sourceId|measurementId|targets/)
})

test.each([
  ['date', '按日期筛选后选择'], ['project', '按课题筛选后选择'],
  ['date-project', '按日期和课题筛选后选择'], ['view', '从智能视图选择'],
] as const)('保留选择方式 %s，仍按去重记录计数', async (sourceKind, method) => {
  const recordIds = [receipt.recordId, receipt.recordId]
  const snapshot = await readReportSnapshot(context(), { recordIds, sourceKind })
  expect(snapshot.sourceKind).toBe(sourceKind)
  expect(snapshot.selection).toMatch(new RegExp('^' + method + ' 1 条记录，'))
  expect(isReportSnapshot({ ...snapshot, selection: snapshot.selection.replace('1 条', '2 条') })).toBe(false)
  expect(isReportSnapshot({ ...snapshot, sourceKind: '未知选区' })).toBe(false)
  const manual = await readReportSnapshot(context(), { recordIds })
  expect(manual).not.toHaveProperty('sourceKind')
  expect(manual.selection).toMatch(/^手选 1 条记录，/)
})

test('拒绝越界、不可见记录、合并旧头及客户端提供的事实或截止时间', async () => {
  const recordIds = [receipt.recordId]
  await expect(readReportSnapshot(context({ space: uuid(21) }), { recordIds })).rejects.toThrow('NOT_FOUND')
  await expect(readReportSnapshot(context(), { recordIds: [...recordIds, uuid(22)] })).rejects.toThrow('NOT_FOUND')
  await expect(readReportSnapshot(context({ head: { ...record, mergedInto: uuid(23) } }),
    { recordIds })).rejects.toThrow('NOT_FOUND')
  const extra = { recordIds, asOf: stamp.toISOString(), quantifiedResults: 9 }
  await expect(readReportSnapshot(context(), extra)).rejects.toThrow('INVALID_INPUT')
  await expect(readReportSnapshot(context(), { recordIds: [] })).rejects.toThrow('INVALID_INPUT')
})

test('计划中保留原始表达但不能参与比较，字段新版本与运行错挂被拒绝', async () => {
  const snapshot = await readReportSnapshot(context({ head: { ...record, execution: 'planned' } }),
    { recordIds: [record.recordId] })
  expect(snapshot.comparisons[0]!.rows[0]!.result).toMatchObject({ state: 'excluded', original: '0.100 M' })
  expect(() => projectRecord(record, { ...detail, version: 5 })).toThrow('INVALID_REPORT_REVISION')
  expect(() => projectRecord({ ...record, runId: uuid(24) }, detail)).toThrow('INVALID_REPORT_FIELD')
  expect(() => projectRecord(record, { ...detail, definitions: [empty, actual, hypothesis] })).toThrow('INVALID_REPORT_FIELD')
})
