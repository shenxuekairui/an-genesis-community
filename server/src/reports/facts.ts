import { isDeepStrictEqual } from 'node:util'
import type { AnalysisEvent, AnalysisPage } from '../../../contracts/analyses.ts'
import type { Measurement, Reading } from '../../../contracts/measurements.ts'
import type { RecordDetail, RecordReceipt } from '../../../contracts/records.ts'
import { isReportSnapshot, type ReportSnapshot } from '../../../contracts/report.ts'
import { compareQuantities, detectionLabels, type QuantityFact } from '../compare/quantities.ts'

type Statement = ReportSnapshot['statements'][number]
type Citation = ReportSnapshot['citations'][number]
export type RecordFact = RecordReceipt & Pick<RecordDetail, 'execution' | 'kind'> & {
  label: string, returns: readonly string[], fields: readonly Omit<QuantityFact, 'subject' | 'refs'>[],
  hypotheses?: readonly string[],
}
export type AnalysisFact = AnalysisPage['items'][number] & {
  recordIds: readonly string[], selected: Extract<AnalysisEvent, { action: 'revise' }> | null,
}
export type ReportMaterial = Pick<ReportSnapshot, 'title' | 'version' | 'selection' | 'asOf' | 'sourceKind'> & {
  records: readonly RecordFact[], measurements: readonly Measurement[], analyses: readonly AnalysisFact[],
}

// Server-only resolution table. Never pass this table or the input material
// to a renderer. The reporting contract contains only local citation codes.
type Pin =
  | { kind: 'record', record: RecordReceipt }
  | { kind: 'measurement', measurementId: string, record: RecordReceipt }
  | { kind: 'analysis', analysisId: string, sequence: number, selectedVersion: number | null }
type Target = { code: string } & Pin

function distinct<T>(items: readonly T[], key: (item: T) => string) {
  const seen = new Map<string, T>()
  for (const item of items) {
    const id = key(item)
    if (seen.has(id) && !isDeepStrictEqual(seen.get(id), item)) throw new Error('CONFLICTING_REPORT_PIN')
    seen.set(id, item)
  }
  return [...seen.values()]
}

function receipt(r: RecordReceipt): RecordReceipt {
  const { recordId, version, revisionId, runId } = r
  return { recordId, version, revisionId, ...(runId && { runId }) }
}

function readings(items: readonly Reading[], code: string, refs: string[]): QuantityFact[] {
  return items.map((item, index) => ({
    subject: code + ' 读数 ' + (index + 1), refs, metric: item.label, meaning: item.label,
    object: '未指定', method: '未指定', isolated: code + '/' + (index + 1),
    role: 'result', decision: 'reading', disputed: null, detection: item.status,
    ...(item.timepoint && { timepoint: item.timepoint }),
    ...(item.status === 'quantified' && { raw: item.raw, unit: item.unit }),
  }))
}

function recordRef(codes: Map<string, string>, id: string) {
  const ref = codes.get(id)
  if (!ref) throw new Error('OUT_OF_SCOPE_REPORT_INPUT')
  return ref
}

export function buildReportFacts(material: ReportMaterial) {
  const { title, version, selection, asOf } = material
  const records = distinct(material.records, r => r.recordId)
  const measurements = distinct(material.measurements, m => m.measurementId)
  const analyses = distinct(material.analyses, a => a.analysisId)
  const citations: Citation[] = []
  const targets: Target[] = []
  const statements: Statement[] = []
  const quantities: QuantityFact[] = []
  const codes = new Map<string, string>()
  const returns = new Map<string, string>()
  const runs = new Map<string, string>()
  const counts = { running: 0, ended: 0, aborted: 0 }
  const aborted: string[] = []

  for (const [i, r] of records.entries()) {
    const code = 'R-' + (i + 1)
    codes.set(r.recordId, code)
    citations.push({ code, label: r.label, version: r.version })
    targets.push({ code, kind: 'record', record: receipt(r) })
    const { runId, execution } = r
    if (runId && !runs.has(runId) && (execution === 'running' || execution === 'ended' || execution === 'aborted')) {
      runs.set(runId, code)
      counts[execution]++
      if (execution === 'aborted') aborted.push(code)
    }
    for (const event of r.returns) returns.set(event, code)
    const notExecuted = execution === 'planned' || execution === 'cancelled' ||
      ((r.kind === 'experiment' || r.kind === 'plan') && !runId)
    for (const field of r.fields) quantities.push({
      ...field, subject: code, refs: [code], ...(notExecuted && { blocked: '尚未开展或已取消' }),
    })
    for (const label of r.hypotheses ?? []) statements.push({
      kind: 'hypothesis', text: '记录中的“' + label + '”是假设，内容见原记录。', refs: [code],
    })
    if (r.kind === 'discussion') statements.push({
      kind: 'pending', text: '已纳入讨论记录，意见和建议需人工核对。', refs: [code],
    })
  }

  const scope = [...codes.values()]
  if (scope.length) {
    statements.unshift({
      kind: 'executed', refs: scope,
      text: '所选 ' + records.length + ' 条记录中，按运行去重共开展 ' + runs.size +
        ' 次（进行中 ' + counts.running + '，已结束 ' + counts.ended + '，中止 ' + counts.aborted +
        '）。按回传事件去重共 ' + returns.size + ' 次，不按文件或分析版本计数。',
    })
  }
  if (aborted.length) statements.push({ kind: 'exception', text: '存在中止的运行。', refs: aborted })
  if (returns.size) statements.push({
    kind: 'executed', text: '已登记检测回传，回传本身不表示已定量。', refs: [...new Set(returns.values())],
  })

  const heads = new Map(records.map(r => [r.recordId, r]))
  const measurementRefs = new Map<string, string>()
  const measured = new Map<string, string>()
  for (const [i, m] of measurements.entries()) {
    const code = 'M-' + (i + 1)
    const refs = [code, recordRef(codes, m.record.recordId)]
    const head = heads.get(m.record.recordId)!
    if (m.record.version > head.version || m.record.runId !== head.runId ||
        (head.version === m.record.version && head.revisionId !== m.record.revisionId)) {
      throw new Error('INVALID_REPORT_MEASUREMENT')
    }
    measurementRefs.set(m.measurementId, code)
    measured.set(m.measurementId, m.record.recordId)
    citations.push({ code, version: 1, label: '测量 · ' + m.label + '（关联记录第 ' + m.record.version + ' 版）' })
    targets.push({ code, kind: 'measurement', measurementId: m.measurementId, record: receipt(m.record) })
    quantities.push(...readings(m.readings, code, refs))
    if (!m.readings.length) statements.push({ kind: 'gap', text: '测量仅登记资料，尚无读数。', refs })
  }

  for (const [i, a] of analyses.entries()) {
    const code = 'A-' + (i + 1)
    const { analysisId, sequence, latestVersion, selectedVersion, selected } = a
    const owners = new Set(a.recordIds.map(id => recordRef(codes, id)))
    if (!owners.size || (selected?.version ?? null) !== selectedVersion ||
        (selected && (selected.analysisId !== analysisId || selected.version > latestVersion ||
          selected.sequence >= sequence))) throw new Error('INVALID_REPORT_ANALYSIS')
    const refs = [code, ...owners]
    targets.push({ code, kind: 'analysis', analysisId, sequence, selectedVersion })
    if (!selected) {
      citations.push({ code, version: sequence, label: '分析 · 未选版' })
      statements.push({ kind: 'pending', text: '已有 ' + latestVersion + ' 个分析版本，未选择采用版，暂不计入。', refs })
      continue
    }
    const verified = new Set<string>()
    for (const input of selected.inputs.runs) {
      const head = heads.get(input.recordId)
      if (!head || head.runId !== input.runId || input.version > head.version ||
          (head.version === input.version && head.revisionId !== input.revisionId)) {
        throw new Error('INVALID_REPORT_ANALYSIS_INPUT')
      }
      verified.add(recordRef(codes, input.recordId))
    }
    for (const id of selected.inputs.measurementIds) {
      refs.push(recordRef(measurementRefs, id))
      verified.add(recordRef(codes, recordRef(measured, id)))
    }
    if (!isDeepStrictEqual(owners, verified)) throw new Error('OUT_OF_SCOPE_REPORT_INPUT')
    citations.push({ code, version: sequence, analysisVersion: selected.version, label: '分析 · ' + selected.label })
    statements.push({
      kind: 'executed', text: '共 ' + latestVersion + ' 个分析版本，采用第 ' + selected.version + ' 版。', refs,
    })
    quantities.push(...readings(selected.readings, code, refs))
    if (!selected.readings.length) statements.push({ kind: 'gap', text: '选用分析版没有结构化读数。', refs })
  }

  const comparisons = compareQuantities(quantities)
  const byMetric = new Map<string, Set<string>>()
  const separated = new Set<string>()
  for (const group of comparisons) {
    const previous = byMetric.get(group.metric)
    const refs = new Set(group.rows.flatMap(row => row.refs))
    if (previous) {
      separated.add(group.metric)
      for (const ref of refs) previous.add(ref)
    } else byMetric.set(group.metric, refs)
  }
  let quantifiedResults = 0
  for (const group of comparisons) for (const { subject, result, refs } of group.rows) {
    if (result.state === 'quantified') {
      if (result.role === 'result') quantifiedResults++
      continue
    }
    const text = subject + ' · ' + group.metric + ' · '
    if (result.state === 'excluded') statements.push({ kind: 'gap', text: text + result.reason, refs })
    else statements.push({
      kind: result.state === 'failed' ? 'exception' :
        result.state === 'pending' || result.state === 'received' ? 'pending' : 'gap',
      text: text + detectionLabels[result.state], refs,
    })
  }
  for (const [metric, refs] of byMetric) {
    if (separated.has(metric)) statements.push({
      kind: 'gap', text: metric + ' 的上下文或单位不同，或缺少共同定义，分组展示，请勿跨组比较。', refs: [...refs],
    })
  }
  if (!quantifiedResults) {
    statements.push({ kind: 'gap', text: '缺少已确认的定量结果，依据不足，无法比较结果高低。', refs: scope })
    statements.push({ kind: 'next', text: '核对缺测项、争议值与选用的分析版本。', refs: scope })
  }
  const snapshot: ReportSnapshot = { title, version, selection, asOf, citations, statements, comparisons,
    ...(material.sourceKind && { sourceKind: material.sourceKind }) }
  if (!isReportSnapshot(snapshot)) throw new Error('INVALID_REPORT_SNAPSHOT')
  const stats = { records: records.length, runs: runs.size, ...counts, returns: returns.size,
    measurements: measurements.length, analyses: analyses.length, quantifiedResults }
  return { snapshot, targets, stats }
}

export type ReportFacts = ReturnType<typeof buildReportFacts>
