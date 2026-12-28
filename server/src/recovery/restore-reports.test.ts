import type { PoolClient } from 'pg'
import { expect, test, vi } from 'vitest'
import type { AnalysisEvent } from '../../../contracts/analyses.ts'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import type { Measurement } from '../../../contracts/measurements.ts'
import { describeSelection } from '../../../contracts/report.ts'
import type { RecordBindings } from '../../../contracts/record-bindings.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import { reconcileRestoreEvidence } from '../../../tests/inspect/restore/index.ts'
import { buildReportFacts } from '../reports/facts.ts'
import { projectRecord } from '../reports/projection.ts'
import { mapAnalysis } from './restore-analyses.ts'
import { mapMeasurement } from './restore-measurements.ts'
import { prepareInventory, type Inventory } from './recovery-inventory.ts'
import { buildRestoreEvidence } from './restore-evidence.ts'
import { requireMatchingVersions } from './restore-probe.ts'
import { readBackupReports, remapReports, type BackupReport } from './restore-reports.ts'

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
// Reverse UUID ordering to exercise re-backup after a restore.
const replace = (id: string) => uuid(10000 - Number(id.slice(-12)))
const change = (_kind: string, id: string) => replace(id)
const plan = { remap: change, privateId: change }
const asOf = '2026-12-20T10:20:30.123Z'
const committedAt = '2026-12-20T10:20:30.123456Z'
const later = '2026-12-20T10:20:30.124000Z'

function fixture(chosen = true) {
  const first = { recordId: uuid(21), revisionId: uuid(22), version: 1, runId: uuid(23) }
  const head = { ...first, revisionId: uuid(24), version: 2 }
  const other = { recordId: uuid(11), revisionId: uuid(12), version: 1, runId: uuid(13) }
  const record = (pin: typeof first): RecordDetail => ({
    ...pin, kind: 'experiment', execution: 'ended', filing: 'archived', body: '正文不作为简报事实',
    occurred: { precision: 'day', localDate: '2026-12-20' }, sections: {}, relatedIds: [], mergedInto: null,
    mergedIds: [], sourceRefs: [], events: [], createdAt: asOf, modifiedAt: asOf,
  })
  const fieldVersionId = uuid(31)
  const field: FieldVersion = {
    fieldId: uuid(30), fieldVersionId, version: 1, definition: { label: '浓度', meaning: '浓度', subject: '苹果酸',
      method: '配制', role: 'actual', input: { kind: 'quantity', unit: 'M' } },
  }
  const bindings: RecordBindings = { fields: [{ fieldVersionId, entry: {
    fieldVersionId, role: 'actual', runId: head.runId, status: 'confirmed', disputed: false,
    evidence: [], value: { kind: 'quantity', raw: '0.100', unit: 'M' },
  } }] }
  const measurement: Measurement = {
    measurementId: uuid(40), record: first, label: '固定旧版', assets: [], readings: [{ label: '样品', status: 'received' }],
  }
  const analysisId = uuid(41)
  const revision: Extract<AnalysisEvent, { action: 'revise' }> = {
    action: 'revise', analysisId, sequence: 1, baseSequence: 0, version: 1, label: first.recordId, body: '第一版',
    inputs: { runs: [other], measurementIds: [measurement.measurementId] },
    readings: [{ label: '估计', status: 'quantified', raw: '17.20', unit: '%' }],
  }
  const events: AnalysisEvent[] = [
    revision, { action: 'select', analysisId, sequence: 2, baseSequence: 1, version: 1, reason: '初选' },
    { ...revision, sequence: 3, baseSequence: 2, version: 2, label: '第二版',
      readings: [{ label: '估计', status: 'quantified', raw: '99', unit: '%' }] },
    { action: 'select', analysisId, sequence: 4, baseSequence: 3, version: 2, reason: '后来改选' },
  ]
  const sequence = chosen ? 3 : 1
  const { snapshot, targets } = buildReportFacts({
    title: '实验简报', asOf, version: 1,
    selection: '手选 2 条记录，含关联测量和输入全部在选区内的分析。仅列结构化数值和状态，正文与原件请查引文。',
    records: [projectRecord(record(head), { ...head, bindings, definitions: [field] }),
      projectRecord(record(other), { ...other, bindings: null, definitions: [] })],
    measurements: [measurement],
    analyses: [{ analysisId, sequence, latestVersion: chosen ? 2 : 1, selectedVersion: chosen ? 1 : null,
      selected: chosen ? revision : null, recordIds: [other.recordId, head.recordId] }],
  })
  const revisions = ['', '核对 R-1 和 M-1。', '继续复核。', '核对 R-1 和 M-1。'].map((body, i) => ({
    version: i + 1, body, restores: i === 3 ? 2 : null, authorId: uuid(50 + i), operationId: uuid(60 + i), committedAt,
  }))
  const report: BackupReport = { reportId: uuid(99), baseline: { snapshot, targets }, revisions }
  const inventory = {
    records: { revisions: [
      { snapshot: record(first) }, { snapshot: record(head), bindings }, { snapshot: record(other) },
      { snapshot: { ...record(head), version: 3, revisionId: uuid(25), modifiedAt: later } },
    ] },
    fields: [{ snapshot: field }], measurements: [{ snapshot: measurement, committedAt }],
    analysisEvents: events.map(e => ({ snapshot: structuredClone(e), committedAt: e.sequence > sequence ? later : committedAt })),
  }
  const pins = [
    [1, 'R-1', head.recordId, head.revisionId, null, null, null, null],
    [2, 'R-2', other.recordId, other.revisionId, null, null, null, null],
    [3, 'M-1', first.recordId, first.revisionId, measurement.measurementId, null, null, null],
    [4, 'A-1', null, null, null, analysisId, sequence, chosen ? 1 : null],
  ]
  const backup = (selection: unknown = null, verified = true) => readBackupReports({
    query: vi.fn(async () => ({ rows: [{ ...report, pins, selection, verified }] })),
  } as unknown as PoolClient)
  const restore = () => remapReports(plan, [report], inventory, replace)[0]!
  return { report, inventory, restore, pins, backup }
}

function complete(chosen: boolean): Inventory {
  const { report, inventory } = fixture(chosen)
  inventory.records.revisions[3]!.snapshot.modifiedAt = new Date(later).toISOString()
  const authorId = uuid(70)
  let next = 100
  const meta = () => ({ authorId, committedAt, operationId: uuid(next++) })
  const revisions = inventory.records.revisions.map(({ snapshot, bindings }) => ({
    snapshot, authorId, operationId: uuid(next++), createdAt: snapshot.version === 3 ? later : committedAt,
    action: snapshot.version === 1 ? 'create' : 'edit', reason: snapshot.version === 1 ? null : '人工录入',
    undoes: null, restores: null, evidence: [], ...(bindings && { bindings }),
  }))
  return {
    records: { heads: [revisions[2]!.snapshot, revisions[3]!.snapshot], revisions },
    sources: { heads: [], versions: [], files: [] }, workflows: [], folders: [],
    fields: inventory.fields.map(row => ({ ...meta(), ...row })),
    analysisEvents: inventory.analysisEvents.map(row => ({ ...meta(), ...row })),
    measurements: inventory.measurements.map(row => ({ ...meta(), ...row })),
    reports: [report],
  }
}

test.each([true, false])('K7 checks all four editions and the exact citation prefix, chosen=%s', chosen => {
  const input = complete(chosen)
  const { plan, mapped } = prepareInventory(input, new Map())
  const report = mapped.reports![0]!
  expect(report.reportId).toBe(plan.remap('report', uuid(99)))
  expect(report.revisions[3]).toMatchObject({ authorId: plan.remap('actor', uuid(53)),
    operationId: plan.privateId('operation', uuid(63)), restores: 2 })
  const next = prepareInventory(mapped, new Map())
  expect(next.mapped.reports![0]!.baseline.snapshot).toEqual(input.reports![0]!.baseline.snapshot)
  const pair = buildRestoreEvidence(plan, input, mapped, [])
  requireMatchingVersions(pair)
  expect(reconcileRestoreEvidence(pair)).toMatchObject({ ok: true, discrepancies: [] })
  expect(JSON.stringify(pair)).not.toMatch(/核对|苹果酸|00000000-0000-/)
  const alias = plan.before('report', uuid(99)).alias
  expect(pair.before.objects.find(o => o.alias === alias)).toMatchObject({ kind: 'report', current: 4 })
  const links = pair.before.links.filter(l => l.from.alias === alias)
  expect(links.filter(l => l.relation === 'dependency').map(l => [l.position, l.to.alias, l.to.version])).toEqual([
    [0, plan.before('record', uuid(21)).alias, 2], [1, plan.before('record', uuid(11)).alias, 1],
    [2, plan.before('measurement', uuid(40)).alias, 1], [3, plan.before('analysis', uuid(41)).alias, 1],
  ])
  expect(links.filter(l => l.relation === 'author')).toHaveLength(4)
  expect(links).toContainEqual({ from: { alias, version: 4 }, to: { alias, version: 2 }, relation: 'restore', position: 0 })
  const changed = structuredClone(mapped)
  Object.assign(changed.reports![0]!.revisions[2]!, { body: '改写历史。' })
  const drift = buildRestoreEvidence(plan, input, changed, [])
  expect(() => requireMatchingVersions(drift)).toThrow('RESTORE_READBACK_MISMATCH')
  expect(reconcileRestoreEvidence(drift).ok).toBe(false)
})

test('K7 keeps old inventories valid but rejects empty reports, reused operations and changed facts', () => {
  const { reports, ...legacy } = complete(true)
  expect(prepareInventory(legacy, new Map()).mapped).not.toHaveProperty('reports')
  const restore = () => prepareInventory({ ...legacy, reports: reports! }, new Map())
  const report = reports![0]!
  const op = report.revisions[0]!.operationId
  report.revisions[0]!.operationId = legacy.records.revisions[0]!.operationId
  expect(restore).toThrow('INVALID_RECOVERY_INVENTORY')
  report.revisions[0]!.operationId = op
  Object.assign(report.baseline.snapshot, { title: '伪造' })
  expect(restore).toThrow('INVALID_RECOVERY_INVENTORY')
  reports!.pop()
  expect(restore).toThrow('INVALID_RECOVERY_INVENTORY')
})

test.each([true, false])('retains ordered facts after ID reversal, including a second export, selected=%s', async chosen => {
  const { report, inventory, restore, backup } = fixture(chosen)
  const saved = structuredClone(report)
  expect(await backup()).toEqual([saved])
  const mapped = restore()
  expect(report).toEqual(saved)
  expect(mapped.reportId).toBe(replace(report.reportId))
  expect(mapped.baseline.snapshot).toEqual(saved.baseline.snapshot)
  expect(mapped.baseline.snapshot).not.toBe(report.baseline.snapshot)
  expect(mapped.baseline.targets[2]).toMatchObject({ measurementId: replace(uuid(40)),
    record: { recordId: replace(uuid(21)), revisionId: replace(uuid(22)), version: 1, runId: replace(uuid(23)) } })
  expect(mapped.baseline.targets[3]).toMatchObject({ analysisId: replace(uuid(41)), sequence: chosen ? 3 : 1,
    selectedVersion: chosen ? 1 : null })
  expect(mapped.revisions).toEqual(report.revisions.map(r =>
    ({ ...r, authorId: replace(r.authorId), operationId: replace(r.operationId) })))
  const text = JSON.stringify(mapped.baseline.snapshot)
  expect(text).toContain('0.100 M')
  expect(text.includes('17.20 %')).toBe(chosen)
  expect(text).not.toContain('99 %')
  expect(text.includes(uuid(21))).toBe(chosen)

  const restored = structuredClone(inventory)
  for (const { snapshot, bindings } of restored.records.revisions) {
    snapshot.revisionId = replace(snapshot.revisionId)
    snapshot.recordId = replace(snapshot.recordId)
    snapshot.runId = replace(snapshot.runId!)
    if (bindings) bindings.fields[0]!.entry!.runId = snapshot.runId
  }
  for (const row of restored.measurements) row.snapshot = mapMeasurement(row.snapshot, change, replace)
  for (const row of restored.analysisEvents) row.snapshot = mapAnalysis(row.snapshot, change)
  expect(remapReports(plan, [mapped], restored, replace)).toEqual([saved])
})

test.each(['date', 'project', 'date-project', 'view'] as const)(
  'K7 preserves %s picker provenance through remaps and rejects conflicting receipts and counts', async sourceKind => {
    const { report, backup, restore } = fixture()
    const recordIds = [uuid(21), uuid(11)]
    const snapshot = report.baseline.snapshot
    await expect(backup({ recordIds, sourceKind })).rejects.toThrow('INVALID_REPORT_HISTORY')
    Object.assign(snapshot, { sourceKind, selection: describeSelection(2, sourceKind) })
    await expect(backup({ recordIds })).rejects.toThrow('INVALID_REPORT_HISTORY')
    expect(await backup({ recordIds, sourceKind })).toStrictEqual([report])
    expect(restore().baseline.snapshot).toStrictEqual(snapshot)
    const input = complete(true)
    Object.assign(input.reports![0]!.baseline.snapshot, { sourceKind, selection: snapshot.selection })
    const restored = prepareInventory(input, new Map()).mapped
    const repeated = prepareInventory(restored, new Map()).mapped
    expect(repeated.reports![0]!.baseline.snapshot).toStrictEqual(snapshot)
    Object.assign(snapshot, { selection: describeSelection(1, sourceKind) })
    expect(restore).toThrow()
  })

test('checks the original selection in first-occurrence order and never exports its command envelope', async () => {
  const { report, backup } = fixture()
  const a = uuid(21), b = uuid(11)
  expect(await backup({ recordIds: [a, a, b, a] })).toStrictEqual([report])
  for (const selection of [{ recordIds: [b, a] }, { recordIds: [a] }, { recordIds: [a, b], asOf }, {}]) {
    await expect(backup(selection)).rejects.toThrow('INVALID_REPORT_HISTORY')
  }
  await expect(backup(null, false)).rejects.toThrow('INVALID_REPORT_HISTORY')
})

test.each(['missing', 'sequence', 'position'])('does not export a divergent pin index (%s)', async problem => {
  const { backup, pins } = fixture()
  if (problem === 'missing') pins.pop()
  if (problem === 'sequence') pins[3]![6] = 2
  if (problem === 'position') pins[1]![0] = 1
  await expect(backup()).rejects.toThrow('INVALID_REPORT_HISTORY')
})

test.each(['revision', 'run', 'field', 'measurement', 'cutoff', 'choice', 'analysis', 'owner', 'quantity', 'statement'])(
  'rejects inconsistent frozen facts (%s)', problem => {
    const { report, inventory, restore } = fixture()
    const { snapshot, targets } = report.baseline
    if (problem === 'revision') inventory.records.revisions[0]!.snapshot.revisionId = uuid(88)
    if (problem === 'run') inventory.records.revisions[2]!.snapshot.runId = uuid(88)
    if (problem === 'field') inventory.fields[0]!.snapshot.definition.label = '已修改含义'
    if (problem === 'measurement') inventory.measurements[0]!.snapshot.record.revisionId = uuid(88)
    if (problem === 'cutoff') inventory.measurements[0]!.committedAt = later
    if (problem === 'choice') {
      Object.assign(targets[3]!, { selectedVersion: 2 })
      Object.assign(snapshot.citations[3]!, { analysisVersion: 2 })
    }
    if (problem === 'analysis') inventory.analysisEvents.splice(1, 1)
    if (problem === 'owner') Object.assign(snapshot.statements.find(s => s.refs[0] === 'A-1')!, { refs: ['A-1', 'R-1', 'M-1'] })
    if (problem === 'quantity') Object.assign(snapshot.comparisons[0]!.rows[0]!.result, { value: 101 })
    if (problem === 'statement') Object.assign(snapshot.statements[0]!, { text: '已改写结论' })
    expect(restore).toThrow()
  })

test('unselected analyses still require all run and measurement pins', () => {
  const { inventory, restore } = fixture(false)
  for (const { snapshot } of inventory.analysisEvents) {
    if (snapshot.action === 'revise') snapshot.inputs.measurementIds = [uuid(888)]
  }
  expect(restore).toThrow()
})

test.each(['record', 'analysis'])('a %s successor known before the cutoff rules out an older head', kind => {
  const { inventory, restore } = fixture()
  const setTime = (time: string) => {
    if (kind === 'record') inventory.records.revisions[3]!.snapshot.modifiedAt = new Date(time).toISOString()
    else inventory.analysisEvents[3]!.committedAt = time
  }
  setTime('2026-12-20T10:20:30.123999Z')
  expect(restore).not.toThrow()
  setTime('2026-12-20T10:20:30.122999Z')
  expect(restore).toThrow('INVALID_REPORT_FACTS')
})

test.each(['operation', 'restore', 'timestamp', 'gap', 'metadata'])('rejects damaged history (%s)', problem => {
  const { report, restore } = fixture()
  const { revisions } = report
  if (problem === 'operation') revisions[1]!.operationId = revisions[0]!.operationId
  if (problem === 'restore') Object.assign(revisions[3]!, { body: '其他正文' })
  if (problem === 'timestamp') revisions[0]!.committedAt = '2026-12-20T10:20:30.122999Z'
  if (problem === 'gap') revisions.splice(1, 1)
  if (problem === 'metadata') Object.assign(report, { operationReceipt: {} })
  expect(restore).toThrow('INVALID_REPORT_HISTORY')
})
