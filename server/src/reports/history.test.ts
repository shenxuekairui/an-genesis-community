import type { PoolClient } from 'pg'
import { expect, test, vi } from 'vitest'
import type { AnalysisEvent } from '../../../contracts/analyses.ts'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import type { Measurement } from '../../../contracts/measurements.ts'
import type { RecordBindings } from '../../../contracts/record-bindings.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import { isReportSnapshot } from '../../../contracts/report.ts'
import {
  createReportHistory, isReportBaseline, isReportRevisionChain, mapReportTargets,
  type ReportHistoryStore, type ReportRevision, type StoredReport,
} from './history.ts'

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const actor = { id: uuid(1), spaceId: uuid(2) }
const selection = { recordIds: [uuid(3)] }
const stamp = new Date('2026-12-23T06:12:01.123Z')
const head = { recordId: uuid(3), revisionId: uuid(4), runId: uuid(5), version: 3 }
const earlier = { ...head, revisionId: uuid(6), version: 2 }
const record: RecordDetail = {
  ...head, occurred: { precision: 'day', localDate: '2026-12-22' }, kind: 'experiment', execution: 'ended',
  filing: 'archived', body: '合成原文第三版', sections: { observation: '仅原文可见' },
  relatedIds: [], mergedInto: null, mergedIds: [], sourceRefs: [], events: [],
  createdAt: stamp.toISOString(), modifiedAt: stamp.toISOString(),
}
const field: FieldVersion = {
  fieldId: uuid(7), fieldVersionId: uuid(8), version: 1,
  definition: { label: '浓度', subject: '苹果酸', meaning: '浓度', method: '配制', role: 'actual',
    input: { kind: 'quantity', unit: 'M' } },
}
const bindings: RecordBindings = { fields: [{ fieldVersionId: field.fieldVersionId, entry: {
  fieldVersionId: field.fieldVersionId, role: 'actual', runId: head.runId, status: 'confirmed',
  disputed: false, evidence: [], value: { kind: 'quantity', raw: '0.100', unit: 'M' },
} }] }
const measurement: Measurement = {
  measurementId: uuid(9), record: earlier, label: '核对登记', assets: [],
  readings: [{ label: '产率', status: 'received' }],
}
const analysisId = uuid(10)
const first: Extract<AnalysisEvent, { action: 'revise' }> = {
  action: 'revise', analysisId, version: 1, sequence: 1, baseSequence: 0,
  inputs: { runs: [earlier], measurementIds: [measurement.measurementId] },
  label: '原分析', body: '采用的分析正文', readings: [{ label: '估计', status: 'quantified', raw: '17.20', unit: '%' }],
}
const second = { ...first, version: 2, sequence: 3, baseSequence: 2, label: '后来重算', body: '后来正文',
  readings: [{ label: '估计', status: 'quantified' as const, raw: '88.30', unit: '%' }] }
const events: AnalysisEvent[] = [
  first, { action: 'select', analysisId, version: 1, sequence: 2, baseSequence: 1, reason: '初选' },
  second, { action: 'select', analysisId, version: 2, sequence: 4, baseSequence: 3, reason: '更改选择' },
]

// Synthetic rows at the existing readReportFacts / lineage SQL boundary.
// Store spies record writes; each read is explicitly supplied by the test.
// No alternate history implementation, DB, network or report builder.
function fixture(pinned = record) {
  const source = { sequence: 3, selected: first as typeof first | null, events: structuredClone(events),
    current: pinned, fields: [field],
    groups: new Map<string, RecordBindings | null>([[head.revisionId, structuredClone(bindings)]]),
    measured: structuredClone(measurement), denyRevision: false, denyAnalysis: false }
  const query = vi.fn(async (sql: string, args: unknown[] = []) => {
    if (sql.includes('statement_timestamp()')) return { rows: args[0] === actor.spaceId ? [{ stamp }] : [] }
    if (sql.includes('to_regclass')) return { rows: [{ legacy: false }] }
    if (sql.includes('SELECT snapshot FROM records')) return { rows: args[0] === head.recordId ? [{ snapshot: source.current }] : [] }
    if (sql.includes('SELECT snapshot FROM revisions')) {
      const snapshot = args[1] === 2 ? { ...record, ...earlier, body: '合成原文第二版' } : pinned
      return { rows: source.denyRevision || args[0] !== head.recordId ? [] : [{ snapshot }] }
    }
    if (sql.includes('field_bindings AS data')) {
      const data = source.groups.get(String(args[0]))
      return { rows: data === undefined ? [] : [{ data }] }
    }
    if (sql.includes('FROM field_versions')) {
      const keys = args[0] as string[]
      return { rows: source.fields.filter(f => keys.includes(f.fieldVersionId)).reverse() }
    }
    if (sql.includes('FROM measurements')) return { rows: [{ snapshot: source.measured }] }
    if (sql.includes('WITH eligible')) return { rows: [{
      analysisId, recordIds: [head.recordId], sequence: source.sequence,
      selectedVersion: source.selected?.version ?? null, latestVersion: source.sequence >= 3 ? 2 : 1, selected: source.selected,
    }] }
    if (sql.includes('FROM visible_analyses')) return { rows: source.denyAnalysis ? [] :
      [{ analysisId, sequence: source.events.length, latestVersion: 2, selectedVersion: 2 }] }
    if (sql.includes('SELECT snapshot FROM analysis_events')) {
      const after = Number(args[1])
      return { rows: source.events.slice(after, after + Number(args[2])).map(snapshot => ({ snapshot })) }
    }
    throw new Error('UNEXPECTED_QUERY')
  })
  const ctx = { actor, operation: uuid(11), db: { query } as unknown as PoolClient }
  const store = {
    create: vi.fn<ReportHistoryStore['create']>().mockResolvedValue(undefined),
    read: vi.fn<ReportHistoryStore['read']>().mockResolvedValue(null),
    append: vi.fn<ReportHistoryStore['append']>().mockResolvedValue(true),
  }
  const service = createReportHistory(store)
  async function freeze(): Promise<StoredReport> {
    const receipt = await service.create(ctx, selection)
    const [scope, reportId, baseline, revision] = store.create.mock.calls.at(-1)!
    expect(scope).toBe(ctx)
    expect(receipt).toEqual({ reportId, version: 1 })
    return { spaceId: actor.spaceId, reportId, baseline, revision }
  }
  return { service, store, ctx, freeze, source, query }
}

const prose: ReportRevision = { body: '2026-12-23 第 2 次复核，见 R-1，尚不能比较产率。', version: 2, restores: null }
const changed: ReportRevision = { body: '请复测。', version: 3, restores: null }

test('the authorized baseline preserves the real cutoff, scientific values, old measurement and analysis selection', async () => {
  const { service, store, ctx, freeze, source, query } = fixture()
  const row = await freeze()
  const { reportId, baseline } = row
  expect(row.revision).toEqual({ version: 1, body: '', restores: null })
  expect(baseline.snapshot.asOf).toBe(stamp.toISOString())
  expect(baseline.snapshot.comparisons[0]!.rows[0]!.result).toMatchObject({ value: 100, original: '0.100 M' })
  expect(baseline.targets).toEqual([
    { code: 'R-1', kind: 'record', record: head },
    { code: 'M-1', kind: 'measurement', measurementId: measurement.measurementId, record: earlier },
    { code: 'A-1', kind: 'analysis', analysisId, sequence: 3, selectedVersion: 1 },
  ])
  const initial = structuredClone(baseline)
  source.sequence = 4
  source.selected = second
  store.read.mockResolvedValueOnce(row)
  query.mockClear()
  const write = { ...ctx, operation: uuid(12) }
  expect(await service.edit(write, reportId, { baseVersion: 1, body: prose.body })).toEqual({ reportId, version: 2 })
  expect(store.append).toHaveBeenCalledWith(write, reportId, 1, prose)
  store.read.mockResolvedValueOnce({ ...row, revision: prose })
  const view = await service.read(ctx, reportId, 2)
  expect(store.read).toHaveBeenLastCalledWith(ctx, reportId, 2)
  expect(view).toEqual({ reportId, ...prose, snapshot: { ...initial.snapshot, version: 2 } })
  expect(isReportSnapshot(view.snapshot)).toBe(true)
  expect(JSON.stringify(view)).not.toMatch(/targets|00000000-0000|原文第三版|采用的分析正文|88\.30/)
  expect(JSON.stringify(view.snapshot)).toContain('17.20 %')
  Object.assign(view.snapshot.citations[0]!, { version: 1000 })
  expect(query).not.toHaveBeenCalled()
  const other = await service.create({ ...ctx, operation: uuid(13) }, selection)
  expect(other.reportId).not.toBe(reportId)
  expect(JSON.stringify(store.create.mock.calls[1]![2].snapshot)).toContain('88.30 %')
  expect(baseline).toEqual(initial)
})

test('rejects client facts, forged scope, non-text payloads and substitutions in restore commands', async () => {
  const { service, ctx, store } = fixture()
  for (const extra of [{ snapshot: {} }, { asOf: stamp.toISOString() }, { targets: [] }, { stats: {} },
    { spaceId: uuid(90) }, { value: 0 }, { comparisons: [] }, { version: 1 }, { statements: [] }]) {
    const forged = { ...selection, ...extra }
    await expect(service.create(ctx, forged)).rejects.toThrow('INVALID_INPUT')
    const edit = { baseVersion: 1, body: '正文', ...extra }
    await expect(service.edit(ctx, uuid(12), edit)).rejects.toThrow('INVALID_INPUT')
  }
  for (const body of [90, { value: 100 }, undefined, 'a\0b', '\ud800', '字'.repeat(65537)]) {
    await expect(service.edit(ctx, uuid(12), { baseVersion: 1, body: body as string })).rejects.toThrow('INVALID_INPUT')
  }
  const tampered = { baseVersion: 2, fromVersion: 1, body: '替换' }
  await expect(service.restore(ctx, uuid(12), tampered)).rejects.toThrow('INVALID_INPUT')
  expect(store.read).not.toHaveBeenCalled()
  expect(store.create).not.toHaveBeenCalled()
  expect(store.append).not.toHaveBeenCalled()
})

test('handwritten numbers and specimen names survive exactly, separate from every frozen fact', async () => {
  const { ctx, freeze, service, store, query } = fixture()
  const row = await freeze()
  const snapshot = structuredClone(row.baseline.snapshot)
  store.read.mockResolvedValue(row)
  query.mockClear()
  for (const body of [
    '浓度改为 0.200 M', '产率９９％', '改为 −1.50 V', '拟定条件 0.1 M −1.5 V',
    'A1、M1、R1 和 NMR-12，复核 3 次。', '参考 R-1、M-1 和 A-1。\n请核实。',
    '2026-12-23 09:30，见R-1、M-1和A-1。第２次记录 0.100 M。',
  ]) {
    const revision = { ...prose, body }
    await service.edit(ctx, row.reportId, { baseVersion: 1, body })
    expect(store.append).toHaveBeenLastCalledWith(ctx, row.reportId, 1, revision)
    expect(isReportRevisionChain(row.baseline, [row.revision, revision])).toBe(true)
    store.read.mockResolvedValueOnce({ ...row, revision })
    expect(await service.read(ctx, row.reportId, 2)).toEqual({
      reportId: row.reportId, ...revision, snapshot: { ...snapshot, version: 2 },
    })
  }
  expect(row.baseline.snapshot).toEqual(snapshot)
  expect(query).not.toHaveBeenCalled()
})

test('writes, reads and K7 reject unknown or misspelled local citations even alongside valid codes', async () => {
  const { ctx, freeze, service, store } = fixture()
  const row = await freeze()
  store.read.mockResolvedValue(row)
  for (const body of [
    '新引文 A-2', 'R-10', 'M-1.5', 'M-0', 'R-01', 'A-1x', 'R-1-2', 'R-1２', 'M-1．5',
    'r-1', 'Ｒ－１', 'A–1', 'M--1', 'R - 1', 'M-\u200b1', '第 2 次核对 R-1、M-1 和 A-99。',
  ]) {
    await expect(service.edit(ctx, row.reportId, { baseVersion: 1, body })).rejects.toThrow('INVALID_INPUT')
    const revision = { ...prose, body }
    expect(isReportRevisionChain(row.baseline, [row.revision, revision])).toBe(false)
    store.read.mockResolvedValueOnce({ ...row, revision })
    await expect(service.read(ctx, row.reportId, 2)).rejects.toThrow('NOT_FOUND')
  }
  expect(store.append).not.toHaveBeenCalled()
})

test('concurrent writers must win the append comparison, including when both have read the same head', async () => {
  const { ctx, freeze, service, store } = fixture()
  const row = await freeze()
  store.read.mockResolvedValue(row)
  store.append.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  const outcomes = await Promise.allSettled([12, 13].map(i => service.edit({ ...ctx, operation: uuid(i) },
    row.reportId, { baseVersion: 1, body: i === 12 ? '第一端' : '第二端' })))
  expect(outcomes).toMatchObject([{ status: 'fulfilled', value: { version: 2 } },
    { status: 'rejected', reason: { status: 409, message: 'VERSION_CONFLICT' } }])
  expect(store.append.mock.calls.map(([, , base, next]) => [base, next.version])).toEqual([[1, 2], [1, 2]])
  store.read.mockResolvedValue({ ...row, revision: changed })
  await expect(service.edit(ctx, row.reportId, { baseVersion: 1, body: '迟到' })).rejects.toThrow('VERSION_CONFLICT')
  await expect(service.restore(ctx, row.reportId, { baseVersion: 2, fromVersion: 1 })).rejects.toThrow('VERSION_CONFLICT')
  expect(store.append).toHaveBeenCalledTimes(2)
})

test('restore appends an exact copy under a new version and K7 can verify the chain independently', async () => {
  const { ctx, freeze, store, service } = fixture()
  const row = await freeze()
  const { reportId } = row
  const write = { ...ctx, operation: uuid(15) }
  store.read.mockResolvedValueOnce({ ...row, revision: changed }).mockResolvedValueOnce({ ...row, revision: prose })
  const restore = { baseVersion: 3, fromVersion: 2 }
  expect(await service.restore(write, reportId, restore)).toEqual({ reportId, version: 4 })
  const restored = { body: prose.body, version: 4, restores: 2 }
  expect(store.append).toHaveBeenCalledWith(write, reportId, 3, restored)
  expect(store.read).toHaveBeenLastCalledWith(write, reportId, 2)
  expect(isReportRevisionChain(row.baseline, [row.revision, prose, changed, restored])).toBe(true)
  expect(isReportRevisionChain(row.baseline, [row.revision, changed])).toBe(false)
  expect(isReportRevisionChain(row.baseline, [row.revision, prose, changed, { ...restored, body: changed.body }])).toBe(false)
  expect(isReportRevisionChain(row.baseline, [row.revision, prose, changed, { ...restored, restores: 3 }])).toBe(false)
  store.read.mockResolvedValue({ ...row, revision: changed })
  await expect(service.restore(write, reportId, { ...restore, fromVersion: 3 })).rejects.toThrow('INVALID_INPUT')
  await expect(service.restore(write, reportId, restore)).rejects.toThrow('NOT_FOUND')
  const wrong = structuredClone(row)
  Object.assign(wrong.baseline.snapshot, { asOf: '2026-12-25T03:04:05Z' })
  store.read.mockResolvedValueOnce({ ...row, revision: changed }).mockResolvedValueOnce({ ...wrong, revision: prose })
  await expect(service.restore(write, reportId, restore)).rejects.toThrow('NOT_FOUND')
  expect(store.append).toHaveBeenCalledTimes(1)
})

test('scope, requested report, requested edition and visible target must all match', async () => {
  const { ctx, freeze, store, service, source, query } = fixture()
  const row = await freeze()
  query.mockClear()
  const other = { ...ctx, actor: { id: uuid(21), spaceId: uuid(22) } }
  await expect(service.create(other, selection)).rejects.toThrow('NOT_FOUND')
  await expect(service.read(ctx, row.reportId)).rejects.toMatchObject({ status: 404 })
  store.read.mockResolvedValue(row)
  await expect(service.read(other, row.reportId)).rejects.toThrow('NOT_FOUND')
  await expect(service.edit(other, row.reportId, { baseVersion: 1, body: '越界' })).rejects.toThrow('NOT_FOUND')
  await expect(service.restore(other, row.reportId, { baseVersion: 2, fromVersion: 1 })).rejects.toThrow('NOT_FOUND')
  await expect(service.citation(other, row.reportId, 1, 'R-1')).rejects.toThrow('NOT_FOUND')
  await expect(service.read(ctx, uuid(23))).rejects.toThrow('NOT_FOUND')
  await expect(service.read(ctx, row.reportId, 2)).rejects.toThrow('NOT_FOUND')
  await expect(service.citation(ctx, row.reportId, 1, 'R-2')).rejects.toThrow('NOT_FOUND')
  await expect(service.citation(ctx, row.reportId, 1, head.recordId)).rejects.toThrow('INVALID_INPUT')
  source.denyRevision = true
  await expect(service.citation(ctx, row.reportId, 1, 'R-1')).rejects.toThrow('NOT_FOUND')
  await expect(service.citation(ctx, row.reportId, 1, 'M-1')).rejects.toThrow('NOT_FOUND')
  source.denyAnalysis = true
  await expect(service.citation(ctx, row.reportId, 1, 'A-1')).rejects.toThrow('NOT_FOUND')
  expect(query.mock.calls.some(([sql]) => sql.includes('field_bindings'))).toBe(false)
  expect(store.create).toHaveBeenCalledTimes(1)
  expect(store.append).not.toHaveBeenCalled()
})

test('R cites the original structured value even after the record and the same field have changed', async () => {
  const evidence = { sourceId: uuid(60), version: 2,
    locator: { kind: 'cell' as const, sheet: '私有定位诱饵', row: 1, column: 1 } }
  const { ctx, freeze, store, service, source, query } = fixture({
    ...record, body: '', sections: {}, sourceRefs: [evidence],
  })
  const group = source.groups.get(head.revisionId)!
  const entry = group.fields[0]!.entry!
  entry.evidence = [evidence]
  entry.subjectRef = { kind: 'source', id: evidence.sourceId, version: 2 }
  entry.timepoint = '3 h'
  const text: FieldVersion = { fieldId: uuid(61), fieldVersionId: uuid(62), version: 1,
    definition: { ...field.definition, label: '非数值标签', role: 'hypothesis', input: { kind: 'text' } } }
  source.fields.push(text)
  group.fields.push({ fieldVersionId: text.fieldVersionId, entry: {
    fieldVersionId: text.fieldVersionId, role: 'hypothesis', status: 'confirmed', disputed: false,
    evidence: [], value: { kind: 'text', raw: '假设内容诱饵' },
  } })
  const saved = await freeze()
  store.read.mockResolvedValue(saved)
  expect(saved.baseline.snapshot.comparisons[0]!.rows[0]!.result).toMatchObject({ value: 100, original: '0.100 M' })

  source.current = { ...source.current, revisionId: uuid(63), version: 4, body: '新正文' }
  const newer: FieldVersion = { ...field, fieldVersionId: uuid(64), version: 2,
    definition: { ...field.definition, label: '新浓度', input: { kind: 'quantity', unit: 'mM' } } }
  source.fields.push(newer)
  source.groups.set(source.current.revisionId, { fields: [{ fieldVersionId: newer.fieldVersionId, entry: {
    ...entry, fieldVersionId: newer.fieldVersionId, value: { kind: 'quantity', raw: '225', unit: 'mM' },
  } }] })
  await service.create({ ...ctx, operation: uuid(65) }, selection)
  expect(store.create.mock.calls[1]![2].snapshot.comparisons[0]!.rows[0]!.result).toMatchObject({ original: '225 mM' })
  query.mockClear()
  const opened = await service.citation(ctx, saved.reportId, 1, 'R-1')
  expect(JSON.stringify(saved.baseline.snapshot)).not.toContain('假设内容诱饵')
  expect(opened).toStrictEqual({ kind: 'record', code: 'R-1', version: 3, body: '', sections: {},
    hypotheses: [{ metric: '非数值标签', text: '假设内容诱饵' }], fields: [{
    metric: '浓度', role: 'actual', raw: '0.100', unit: 'M', timepoint: '3 h',
    decision: 'confirmed', disputed: false, detection: 'quantified',
  }] })
  expect(JSON.stringify(opened)).not.toMatch(/00000000-|私有定位诱饵|target|sourceRefs|evidence|fieldVersionId|新正文|225/)
  expect(query.mock.calls.some(([sql]) => sql.includes('SELECT snapshot FROM records'))).toBe(false)
  expect(query.mock.calls.filter(([sql]) => sql.includes('field_bindings AS data')).map(([, args]) => args))
    .toEqual([[head.revisionId]])
  expect(query.mock.calls.filter(([sql]) => sql.includes('FROM field_versions')).map(([, args]) => args))
    .toEqual([[[field.fieldVersionId, text.fieldVersionId]]])
})

test('R keeps original slot order, zero, disputed, below limit and absent values distinct', async () => {
  const { ctx, freeze, store, service, source } = fixture()
  const group = source.groups.get(head.revisionId)!
  const entry = group.fields[0]!.entry!
  entry.value = { kind: 'quantity', raw: '0.00', unit: 'M' }
  const voltage: FieldVersion = { fieldId: uuid(70), fieldVersionId: uuid(71), version: 1,
    definition: { ...field.definition, label: '电位', meaning: '电位', reference: 'Ag/AgCl',
      input: { kind: 'quantity', unit: 'V' } } }
  const low = { ...field, fieldId: uuid(72), fieldVersionId: uuid(73), definition: { ...field.definition, label: '痕量' } }
  const absent = { ...field, fieldId: uuid(74), fieldVersionId: uuid(75), definition: { ...field.definition, label: '空白' } }
  source.fields.push(voltage, low, absent)
  group.fields.push({ fieldVersionId: voltage.fieldVersionId, entry: {
    ...entry, fieldVersionId: voltage.fieldVersionId, status: 'disputed', disputed: true, reference: 'Ag/AgCl',
    value: { kind: 'quantity', raw: '-1.40', unit: 'V' },
  } }, { fieldVersionId: low.fieldVersionId, entry: {
    ...entry, fieldVersionId: low.fieldVersionId, detection: 'below_loq', value: null,
  } }, { fieldVersionId: absent.fieldVersionId })
  const saved = await freeze()
  store.read.mockResolvedValue(saved)
  const opened = await service.citation(ctx, saved.reportId, 1, 'R-1')
  if (opened.kind !== 'record') throw new Error('Expected the pinned record citation')
  expect(opened.fields).toStrictEqual([
    { metric: '浓度', role: 'actual', unit: 'M', decision: 'confirmed', disputed: false, detection: 'quantified', raw: '0.00' },
    { metric: '电位', role: 'actual', unit: 'V', decision: 'disputed', disputed: true, detection: 'quantified',
      raw: '-1.40', reference: 'Ag/AgCl' },
    { metric: '痕量', role: 'actual', unit: 'M', decision: 'confirmed', disputed: false, detection: 'below_loq' },
    { metric: '空白', role: 'actual', unit: 'M', decision: 'absent', disputed: false, detection: 'unrecorded' },
  ])
})

test('R distinguishes an unbound revision from missing history or an invalid binding', async () => {
  const { ctx, freeze, store, service, source } = fixture()
  source.groups.set(head.revisionId, null)
  const saved = await freeze()
  store.read.mockResolvedValue(saved)
  const open = () => service.citation(ctx, saved.reportId, 1, 'R-1')
  expect(await open()).toMatchObject({ fields: [], body: record.body, sections: record.sections })
  source.groups.delete(head.revisionId)
  await expect(open()).rejects.toThrow('INVALID_FIELD_HISTORY')
  const invalid = structuredClone(bindings)
  invalid.fields[0]!.entry!.runId = uuid(76)
  source.groups.set(head.revisionId, invalid)
  await expect(open()).rejects.toThrow('INVALID_INPUT')
})

test('citation resolution pins three independent versions and never sends identity or a later selection', async () => {
  const { ctx, freeze, store, service, source } = fixture()
  const row = await freeze()
  store.read.mockResolvedValue(row)
  const open = (code: string) => service.citation(ctx, row.reportId, 1, code)
  const result = await Promise.all(['R-1', 'M-1', 'A-1'].map(open))
  expect(result).toMatchObject([
    { code: 'R-1', version: 3, body: '合成原文第三版' },
    { code: 'M-1', version: 1, recordVersion: 2, readings: measurement.readings },
    { code: 'A-1', version: 3, selectedVersion: 1, body: first.body, readings: first.readings },
  ])
  expect(JSON.stringify(result)).not.toMatch(/00000000-|后来正文|88\.30|assets|inputs/)
  source.measured.record = head
  await expect(open('M-1')).rejects.toThrow('NOT_FOUND')
  source.measured.record = earlier
  source.events = [first, { ...second, version: 2, sequence: 2, baseSequence: 1 },
    { action: 'select', analysisId, version: 2, sequence: 3, baseSequence: 2, reason: '不同选择' }]
  await expect(open('A-1')).rejects.toThrow('NOT_FOUND')
})

test('analysis replay stops inside a later page, even when the next event selects a different revision', async () => {
  const { ctx, freeze, store, service, source, query } = fixture()
  source.sequence = 101
  const choose = (sequence: number, version: number): AnalysisEvent =>
    ({ action: 'select', analysisId, sequence, baseSequence: sequence - 1, version, reason: '合成选择' })
  source.events = [...events, ...Array.from({ length: 96 }, (_, i) => choose(5 + i, 2)), choose(101, 1), choose(102, 2)]
  const row = await freeze()
  store.read.mockResolvedValue(row)
  expect(await service.citation(ctx, row.reportId, 1, 'A-1')).toMatchObject({
    version: 101, selectedVersion: 1, body: first.body,
  })
  expect(query.mock.calls.filter(([sql]) => sql.includes('SELECT snapshot FROM analysis_events')).map(([, args]) => args))
    .toEqual([[analysisId, 0, 101], [analysisId, 100, 2]])
})

test('no selection at the cutoff remains empty even after a later select', async () => {
  const { ctx, freeze, store, service, source } = fixture()
  source.sequence = 1
  source.selected = null
  const row = await freeze()
  store.read.mockResolvedValue(row)
  expect(await service.citation(ctx, row.reportId, 1, 'A-1')).toEqual({
    code: 'A-1', version: 1, kind: 'analysis', selectedVersion: null,
  })
})

test('even a selected analysis must still resolve all input revisions and measurements inside the frozen scope', async () => {
  const { ctx, freeze, store, service, source } = fixture()
  const row = await freeze()
  store.read.mockResolvedValue(row)
  for (const inputs of [
    { ...first.inputs, measurementIds: [uuid(50)] },
    { ...first.inputs, runs: [{ ...earlier, revisionId: uuid(51) }] },
    { ...first.inputs, runs: [{ ...earlier, recordId: uuid(52) }] },
    { ...first.inputs, runs: [{ ...earlier, runId: uuid(53) }] },
  ]) {
    source.events = events.map(e => e.action === 'revise' ? { ...e, inputs } : e)
    await expect(service.citation(ctx, row.reportId, 1, 'A-1')).rejects.toThrow('NOT_FOUND')
  }
})

test('K7 remaps private identities by kind, retaining citation order and local versions', async () => {
  const { freeze } = fixture()
  const { baseline } = await freeze()
  expect(isReportBaseline(baseline)).toBe(true)
  const mapped = mapReportTargets(baseline.targets, (_, id) => uuid(100 - Number(id.slice(-2))))
  expect(mapped).toEqual([
    { code: 'R-1', kind: 'record', record: { recordId: uuid(97), revisionId: uuid(96), runId: uuid(95), version: 3 } },
    { code: 'M-1', kind: 'measurement', measurementId: uuid(91),
      record: { recordId: uuid(97), revisionId: uuid(94), runId: uuid(95), version: 2 } },
    { code: 'A-1', kind: 'analysis', analysisId: uuid(90), sequence: 3, selectedVersion: 1 },
  ])
  expect(isReportBaseline({ snapshot: baseline.snapshot, targets: mapped })).toBe(true)
  expect(baseline.targets[0]).toMatchObject({ record: head })
  for (const [i, patch] of [[0, { code: 'R-2' }], [1, { record: { ...head, revisionId: uuid(50) } }],
    [2, { selectedVersion: 2 }], [2, { sequence: 4 }], [2, { privateNote: '禁止' }]] as const) {
    const copy = structuredClone(baseline)
    Object.assign(copy.targets[i]!, patch)
    expect(isReportBaseline(copy)).toBe(false)
  }
})
