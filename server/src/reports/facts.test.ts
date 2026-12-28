import { expect, test } from 'vitest'
import { isReportSnapshot } from '../../../contracts/report.ts'
import { buildReportFacts, type AnalysisFact, type RecordFact, type ReportMaterial } from './facts.ts'

const field = {
  metric: '产率', meaning: '产率', object: '产物', method: '核磁', unit: '%', role: 'result',
  decision: 'confirmed', disputed: false, detection: 'pending',
} as const
const experiment = (code: string): RecordFact => ({
  label: code, kind: 'experiment', execution: 'ended', runId: code, recordId: code, revisionId: code + '-v2',
  version: 2, returns: [], fields: [field],
})
const a = experiment('E-017')
const b: RecordFact = { ...experiment('E-018'), returns: ['次日回传'],
  fields: [{ ...field, detection: 'received' }, { ...field, raw: '45', detection: 'quantified', disputed: true }] }
const c = experiment('E-019')
const material: ReportMaterial = {
  title: '合成简报', asOf: '2026-12-23T16:00:00Z', version: 1, selection: '三组电解和讨论',
  records: [a, b, c, b, {
    recordId: 'D', revisionId: 'D-v1', version: 1, label: '讨论', kind: 'discussion', execution: 'draft',
    fields: [], returns: [],
  }],
  measurements: [{
    record: { recordId: b.recordId, revisionId: 'E-018-v1', version: 1, runId: b.runId! },
    measurementId: 'm1', label: '核磁', readings: [],
    assets: [{ role: 'original', sourceId: 'F1', version: 1 }, { role: 'configuration', sourceId: 'F2', version: 1 }],
  }],
  analyses: [],
}

test('AC28 · 三组、次日两文件、一次回传和讨论，未定量与争议都没有排名', () => {
  const { snapshot, targets, stats } = buildReportFacts(material)
  expect(isReportSnapshot(snapshot)).toBe(true)
  expect(stats).toMatchObject({ records: 4, runs: 3, ended: 3, returns: 1, measurements: 1, quantifiedResults: 0 })
  expect(snapshot.comparisons.flatMap(g => g.rows.map(r => r.result.state))).toEqual([
    'pending', 'received', 'excluded', 'pending',
  ])
  const text = snapshot.statements.map(s => s.text).join('\n')
  expect(text).toContain('缺少已确认的定量结果')
  expect(text).toContain('产率 · 已收数据待分析')
  expect(text).toContain('产率 · 有争议')
  expect(text).not.toMatch(/排名|最高|最低|导致/)
  expect(targets.find(t => t.code === 'M-1')).toMatchObject({ record: { version: 1, revisionId: 'E-018-v1' } })
  expect(JSON.stringify(snapshot)).not.toMatch(/F1|F2|revisionId|recordId|sourceId/)
})

const analysis: AnalysisFact = {
  analysisId: 'joint', sequence: 3, latestVersion: 2, selectedVersion: 1, recordIds: [a.recordId, b.recordId],
  selected: { action: 'revise', analysisId: 'joint', sequence: 1, baseSequence: 0, version: 1,
    body: '未许可的自由文字', label: '联合分析',
    inputs: { runs: [{ recordId: a.recordId, revisionId: a.revisionId, version: 2, runId: a.runId! }],
      measurementIds: ['m1'] },
    readings: [{ label: '产率', status: 'quantified', raw: '0', unit: '%' }] },
}

test('AC28 · 联合分析跨运行只算一次，明确选择 v1 后新增 v2 仍只引用 v1，未选不取最新版', () => {
  const { snapshot, stats } = buildReportFacts({ ...material, analyses: [
    analysis, analysis, { ...analysis, analysisId: 'other', selectedVersion: null, selected: null },
  ] })
  expect(isReportSnapshot(snapshot)).toBe(true)
  expect(stats).toMatchObject({ analyses: 2, runs: 3, returns: 1, quantifiedResults: 0 })
  expect(snapshot.citations.slice(-2)).toEqual([
    { code: 'A-1', label: '分析 · 联合分析', version: 3, analysisVersion: 1 },
    { code: 'A-2', label: '分析 · 未选版', version: 3 },
  ])
  expect(snapshot.comparisons.at(-1)!.rows[0]!).toMatchObject({
    refs: ['A-1', 'R-1', 'R-2', 'M-1'],
    result: { state: 'excluded', original: '0 %', reason: expect.stringContaining('无争议') },
  })
  expect(JSON.stringify(snapshot)).not.toContain('未许可的自由文字')
  expect(snapshot.statements.some(s => s.kind === 'pending' && s.text.includes('未选择'))).toBe(true)
})

test('去重依据运行与回传身份，不按标题、引用次数、文件数或计划数计算', () => {
  const { stats } = buildReportFacts({ ...material, records: [
    ...material.records, { ...b, recordId: 'copy' }, { ...experiment('R'), execution: 'running' },
    { ...experiment('X'), execution: 'aborted' }, { ...experiment('P'), execution: 'cancelled' },
  ] })
  expect(stats).toMatchObject({ runs: 5, returns: 1, ended: 3, running: 1, aborted: 1 })
})

test('拒绝矛盾版本、越界输入与无效截止时间，空结果只说明不足', () => {
  expect(() => buildReportFacts({ ...material, analyses: [{ ...analysis, selectedVersion: 2 }] })).toThrow()
  expect(() => buildReportFacts({ ...material, records: [a] })).toThrow()
  expect(() => buildReportFacts({ ...material, records: [b, { ...b, version: 3 }] })).toThrow()
  expect(() => buildReportFacts({ ...material, asOf: '2026-02-30T00:00:00Z' })).toThrow()
  const { snapshot } = buildReportFacts({ ...material, records: [], measurements: [] })
  expect(isReportSnapshot(snapshot)).toBe(true)
  expect(snapshot.citations).toEqual([])
  expect(snapshot.statements.map(s => s.kind)).toEqual(['gap', 'next'])
})

test('原始测量零、选版分析零均留原文，只有确认无争议的结果字段计入统计', () => {
  const { snapshot, stats } = buildReportFacts({
    ...material, records: [{ ...a, fields: [{ ...field, detection: 'quantified', raw: '0.000' }] }, b],
    measurements: [{ ...material.measurements[0]!, readings: [
      { label: '产率', status: 'quantified', raw: '0.00', unit: '%' },
      { label: '产率', status: 'not_detected' },
    ] }], analyses: [analysis],
  })
  const rows = snapshot.comparisons.flatMap(g => g.rows)
  expect(stats.quantifiedResults).toBe(1)
  expect(rows.filter(r => r.result.state === 'quantified')).toEqual([
    { subject: 'R-1', refs: ['R-1'], result: { role: 'result', state: 'quantified',
      original: '0.000 %', value: 0, decision: 'confirmed', disputed: false } },
  ])
  expect(rows.filter(r => r.result.state === 'excluded' && !r.subject.startsWith('R-')).map(r => r.result))
    .toEqual(['0.00 %', '0 %'].map(original => ({
      state: 'excluded', original, reason: expect.stringContaining('缺少已确认且无争议'),
    })))
  expect(rows.some(r => r.result.state === 'not_detected')).toBe(true)
})
