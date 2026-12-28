import type { PoolClient } from 'pg'
import { expect, test } from 'vitest'
import type { AnalysisEvent } from '../../../../contracts/analyses.ts'
import { isHandoffInput } from '../../../../contracts/handoff-input.ts'
import type { Measurement, Reading } from '../../../../contracts/measurements.ts'
import type { RecordDetail } from '../../../../contracts/records.ts'
import type { WorkflowDetail } from '../../../../contracts/workflows.ts'
import { renderHandoffDocuments } from '../../../../modules/render/handoff/documents.ts'
import { renderHandoff } from '../../../../modules/render/handoff/index.ts'
import { readHandoffInput } from './lineage.ts'

const id = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
const actor = { id: id(1), spaceId: id(2) }
const target = { workflowId: id(3), version: 6 }
const created = '2026-01-01T00:00:00.000Z'
const before = '2026-01-02T00:00:00.123455Z'
const asOf = '2026-01-02T00:00:00.123456Z'
const after = '2026-01-02T00:00:00.123457Z'
const run = { recordId: id(11), version: 2, revisionId: id(12), runId: id(13) }
const observation = { recordId: id(21), version: 1, revisionId: id(22) }
const earlier = { ...run, revisionId: id(14), version: 1 }
const ref = { sourceId: id(31), version: 1 }
const other = { ...ref, version: 2 }
const eventRef = { sourceId: id(32), version: 1 }
const occurred = { localDate: null, precision: 'unknown' } as const
const quantified = { label: '初始浓度', status: 'quantified', raw: '0.100', unit: 'mol/L' } as const
type Inputs = Extract<AnalysisEvent, { action: 'revise' }>['inputs']
const both = { runs: [run], measurementIds: [id(41), id(42)] }

function measurement(n: number, record: Measurement['record'], assets: Measurement['assets'],
  readings: Reading[], committedAt = before) {
  const snapshot: Measurement = {
    measurementId: id(n), record, assets, label: '测量 ' + n, readings,
    sample: { sampleId: id(71), version: 1 },
  }
  return { measurementId: id(n), recordId: record.recordId, revisionId: record.revisionId, snapshot, committedAt }
}

function event(n: number, sequence: number, version: number, inputs?: Inputs, committedAt = before) {
  const common = { analysisId: id(n), sequence, version, baseSequence: sequence - 1 }
  const snapshot: AnalysisEvent = inputs
    ? { ...common, action: 'revise', inputs: structuredClone(inputs), label: '分析 ' + n, body: '修订 ' + version,
        readings: [{ label: '结果', status: 'not_detected' }] }
    : { ...common, action: 'select', reason: '私密选版原因' }
  return { analysisId: id(n), sequence, version, snapshot, committedAt }
}

function fixture() {
  const first: RecordDetail = {
    ...run, kind: 'experiment', execution: 'ended', body: '实验', sections: {}, occurred,
    createdAt: created, modifiedAt: created, filing: 'archived', relatedIds: [], mergedIds: [], mergedInto: null,
    sourceRefs: [ref], events: [{ id: id(20), occurred, recordedAt: created, body: '回传', kind: 'return',
      sourceRefs: [eventRef] }],
  }
  const second: RecordDetail = {
    ...observation, body: '独立观察', kind: 'observation', execution: 'draft', occurred, sections: {},
    createdAt: created, modifiedAt: created, filing: 'unfiled', sourceRefs: [other], events: [],
    relatedIds: [], mergedIds: [], mergedInto: null,
  }
  const flow: WorkflowDetail = {
    ...target, code: 'WF-7', title: '合成复测', question: '复测一致吗', gaps: [], todos: [],
    steps: [first, second].map(({ recordId, version }, i) => ({
      id: id(80 + i), order: i + 1, state: 'done', action: '读取', recordRefs: [{ recordId, version }],
    })),
  }
  const measured = [
    measurement(41, run, [{ ...ref, role: 'original' }, { ...ref, role: 'station' }], [quantified]),
    measurement(42, observation, [{ ...other, role: 'configuration' }], [
      { label: '信号', status: 'below_loq' }, { label: '读数', status: 'quantified', raw: '−0.00', unit: 'mV' },
    ], asOf),
    // Deliberately inconsistent rows from the SQL double exercise the second check.
    measurement(43, run, [{ ...ref, role: 'original' }, { ...other, role: 'station' }], [quantified]),
    measurement(44, run, [{ ...eventRef, role: 'original' }], [quantified]),
    measurement(45, run, [], [quantified], after),
    measurement(46, earlier, [], [quantified]),
  ]
  const events = [
    event(51, 1, 1, both), event(51, 2, 1), event(51, 3, 2, both), event(51, 4, 2),
    event(51, 5, 3, both), event(51, 6, 1, undefined, asOf),
    event(51, 7, 4, both, after), event(51, 8, 4, undefined, after),
    event(52, 1, 1, { runs: [], measurementIds: [id(42)] }),
    event(53, 1, 1, { runs: [earlier], measurementIds: [] }),
    event(54, 1, 1, { runs: [run], measurementIds: [id(41), id(43)] }),
    event(55, 1, 1, { runs: [run], measurementIds: [] }),
  ]
  const calls: string[] = []
  const db = { async query(sql: string, params: unknown[]) {
    calls.push(sql)
    if (sql.includes('FROM space_authors')) {
      expect(sql).toContain("current_user='eln_app'")
      return { rows: params[3] === actor.id && params[2] === actor.spaceId ? [{ asOf }] : [] }
    }
    if (sql.includes('FROM workflow_versions')) {
      expect(params).toEqual([target.workflowId, target.version])
      return { rows: [{ version: flow.version, committedAt: asOf, snapshot: flow }] }
    }
    if (sql.includes('FROM workflow_pins')) {
      return { rows: [first, second].map(({ recordId, revisionId, version, ...rest }, i) => ({
        recordId, revisionId, version, positions: [[i + 1, 1]], snapshot: { recordId, revisionId, version, ...rest },
      })) }
    }
    if (sql.includes('FROM sources s JOIN source_versions')) {
      const version = Number(params[1])
      return { rows: [{ source: { kind: 'external', locator: '私密外链', device: '私密设备' },
        version, parent_version: version - 1 || null, created_at: new Date(created), note: null }] }
    }
    if (sql.includes('FROM source_files sf')) return { rows: [] }
    if (sql.includes('FROM measurements m')) {
      expect(sql).toContain('m.space_id=current_space()')
      expect(sql).toContain('m.revision_id=ANY($1::uuid[])')
      expect(sql).toContain('m.committed_at<=$2::timestamptz')
      expect(sql).toContain("NOT is_trashed('measurement',m.measurement_id)")
      expect(sql).toContain("NOT is_trashed('record',m.record_id)")
      expect(sql).toContain("NOT is_trashed('sample',m.sample_id)")
      expect(params[1]).toBe(asOf)
      return { rows: measured.filter(m => (params[0] as string[]).includes(m.revisionId) && m.committedAt <= asOf) }
    }
    if (sql.includes('FROM visible_analyses')) {
      expect(sql).toContain('JOIN analysis_inputs')
      expect(sql).toContain('HAVING bool_and')
      expect(sql).toContain('i.input_id=ANY($2::uuid[])')
      expect(sql).toContain('e.space_id=current_space()')
      expect(sql).toContain('e.committed_at<=$3::timestamptz')
      expect(sql).toContain('ORDER BY e.analysis_id,e.seq')
      expect(sql).toContain("jsonb_array_length(r.snapshot->'events')=p.events")
      expect(sql).toContain("jsonb_array_length(e->'sourceRefs')")
      expect(params[2]).toBe(asOf)
      const runs = JSON.parse(params[0] as string)
      expect(runs.length).toBeLessThanOrEqual(1)
      const complete = runs[0]?.revision_id === run.revisionId && runs[0]?.run_id === run.runId &&
        runs[0]?.events === 1 && runs[0]?.refs === 2
      // Simulate the complete-run gate. Deliberately over-return mixed inputs
      // and an earlier run pin to exercise the application-level membership check.
      return { rows: events.filter(e => e.committedAt <= asOf && (complete || e.analysisId === id(52))) }
    }
    throw new Error('Unexpected query')
  } } as unknown as PoolClient
  return { ctx: { db, actor }, calls, flow, measured, events }
}

test('one workflow cutoff includes exact M pins, original decimals, all prior revisions and the last explicit choice', async () => {
  const { ctx } = fixture()
  const result = await readHandoffInput(ctx, target)
  const { input } = result
  expect(isHandoffInput(input)).toBe(true)
  expect(input.process.asOf).toBe(asOf)
  expect(input.measurements).toEqual([
    { code: 'M-01', label: '测量 41', record: 'R-01', run: 'RUN-01', readings: [quantified],
      sources: [{ code: 'S-01', version: 1 }] },
    { code: 'M-02', label: '测量 42', record: 'R-02', readings: [
      { label: '信号', status: 'below_loq' }, { label: '读数', status: 'quantified', raw: '−0.00', unit: 'mV' },
    ], sources: [{ code: 'S-01', version: 2 }] },
  ])
  expect(input.analyses.map(a => [a.code, a.version, a.selected])).toEqual([
    ['A-01', 1, true], ['A-01', 2, false], ['A-01', 3, false], ['A-02', 1, false], ['A-03', 1, false],
  ])
  expect(input.analyses[0]).toMatchObject({ runs: ['RUN-01'], measurements: ['M-01', 'M-02'], body: '修订 1' })
  const pins = result.bindings()
  expect(pins.measurements.map(m => m.measurementId)).toEqual([id(41), id(42)])
  expect(pins.measurements[0]!.assets.map(s => s.role)).toEqual(['original', 'station'])
  expect(pins.analyses[0]).toMatchObject({
    analysisId: id(51), sequence: 6, selectedVersion: 1, selectionSequence: 6, inputs: both,
    versions: [{ version: 1, sequence: 1 }, { version: 2, sequence: 3 }, { version: 3, sequence: 5 }],
  })
  pins.analyses[0]!.inputs.measurementIds.length = 0
  expect(result.bindings().analyses[0]!.inputs).toEqual(both)
  const printed = JSON.stringify([result, renderHandoff(input), renderHandoffDocuments(input)])
  expect(printed).not.toMatch(/00000000-0000-|私密|测量 4[3-6]|分析 5[34]|修订 4|bindings|fileId/)
  expect(renderHandoff(input).paths).toHaveLength(7)
})

test('excluding a source version removes its entire measurement and all dependent analyses, leaving the other version', async () => {
  const { ctx } = fixture()
  const { input, bindings } = await readHandoffInput(ctx, { ...target, excludeSources: [{ code: 'S-01', version: 1 }] })
  expect(isHandoffInput(input)).toBe(true)
  expect(input.measurements.map(m => m.label)).toEqual(['测量 42'])
  expect(input.analyses).toMatchObject([{ code: 'A-01', label: '分析 52', measurements: ['M-01'], runs: [] }])
  expect(bindings().sources.some(s => s.sourceId === ref.sourceId && s.version === 1)).toBe(false)
})

test('cutting an event hides whole-run analyses, not a measurement citing only approved record assets', async () => {
  const { ctx } = fixture()
  const { input } = await readHandoffInput(ctx, { ...target, excludeEvents: [{ record: 'R-01', order: 1 }] })
  expect(input.measurements).toHaveLength(2)
  expect(input.analyses.map(a => a.label)).toEqual(['分析 52'])
  expect(input.sources).toEqual([{ code: 'S-01', version: 1, kind: 'external' },
    { code: 'S-01', version: 2, kind: 'external' }])
})

test('a mixed analysis is never projected as a calculation on just the remaining step', async () => {
  const { ctx } = fixture()
  const { input } = await readHandoffInput(ctx, { ...target, steps: [1] })
  expect(input.measurements.map(m => m.code)).toEqual(['M-01'])
  expect(input.analyses.map(a => a.label)).toEqual(['分析 55'])
  expect(JSON.stringify(input)).not.toMatch(/独立观察|测量 42|分析 51/)
})

test('unavailable space and caller-supplied facts are denied before measurements or analysis reads', async () => {
  const { ctx, calls } = fixture()
  await expect(readHandoffInput({ db: ctx.db, actor: { ...actor, spaceId: id(4) } }, target))
    .rejects.toMatchObject({ status: 404 })
  const injected = { ...target, measurements: [], asOf: after }
  await expect(readHandoffInput(ctx, injected)).rejects.toMatchObject({ status: 400 })
  expect(calls).toHaveLength(1)
})

test('inconsistent references, revision sequence, changed inputs and impossible choices fail closed', async () => {
  for (const corrupt of [
    (f: ReturnType<typeof fixture>) => { f.measured[0]!.snapshot.record = { ...run, version: 1 } },
    (f: ReturnType<typeof fixture>) => { f.measured[0]!.snapshot.record = { ...run, runId: id(999) } },
    (f: ReturnType<typeof fixture>) => { f.events.splice(1, 1) },
    (f: ReturnType<typeof fixture>) => { f.events[1] = event(51, 2, 2) },
    (f: ReturnType<typeof fixture>) => { f.events[2] = event(51, 3, 2, { runs: [run], measurementIds: [] }) },
    (f: ReturnType<typeof fixture>) => { f.events[2] = event(51, 3, 3, both) },
    (f: ReturnType<typeof fixture>) => { f.events[0]!.committedAt = asOf },
  ]) {
    const f = fixture()
    corrupt(f)
    await expect(readHandoffInput(f.ctx, target)).rejects.toMatchObject({ status: 404 })
  }
})

test('copied paths and internal IDs are masked in text without changing scientific values or exposing sample pins', async () => {
  const { ctx, events, measured } = fixture()
  const scientific = events[2]!.snapshot
  if (scientific.action !== 'revise') throw new Error('Expected revision')
  scientific.label = '文件 /home/私密目录/data'
  scientific.body = '位置 https://private.example/' + id(99)
  scientific.readings[0]!.timepoint = '位置 ' + id(97)
  measured[0]!.snapshot.label = 'C:\\私密目录\\file'
  measured[1]!.snapshot.readings[0]!.label = '来源 ' + id(98)
  const result = await readHandoffInput(ctx, target)
  expect(isHandoffInput(result.input)).toBe(true)
  expect(JSON.stringify(result)).not.toMatch(/私密|private|00000000-0000-|sampleId/)
  expect(result.input.analyses[1]!.body).toContain('隐藏')
  expect(result.input.measurements[0]!.readings).toEqual([quantified])
})

test('role collisions after masking do not invalidate the package or alter safe roles and graph links', async () => {
  const { ctx, flow } = fixture()
  flow.graph = [
    { dependsOn: [], inputs: ['/lab/private', '样品 A1', '/lab/raw'] },
    { dependsOn: [1], outputs: ['R-02', '读取/仪器/私有.zip', '/lab/other'] },
  ]
  const { input } = await readHandoffInput(ctx, target)
  expect(input.graph).toEqual([
    { dependsOn: [], inputs: ['（路径或标识已隐藏）', '样品 A1'] },
    { dependsOn: [1], outputs: ['R-02', '（路径或标识已隐藏）'] },
  ])
  expect(renderHandoff(input).workflowJson).not.toMatch(/\/lab\/|私有\.zip/)
})

test('masks short filenames beside Chinese text without changing ratios, reference electrodes or codes', async () => {
  const { ctx, events, measured } = fixture()
  const revision = events[0]!.snapshot
  if (revision.action !== 'revise') throw new Error('Expected revision')
  revision.body = '读取/仪器/私有.zip'
  measured[0]!.snapshot.label = '查看／仪器／私有．ＺＩＰ'
  const readings = ['mg/kg/h', 'mol/L', 'V vs. Ag/AgCl'].map(unit => ({ ...quantified, label: 'A1', unit }))
  measured[0]!.snapshot.readings = structuredClone(readings)
  const { input } = await readHandoffInput(ctx, target)
  expect(input.analyses[0]).toMatchObject({ code: 'A-01', body: '（路径或标识已隐藏）', runs: ['RUN-01'] })
  expect(input.measurements[0]).toMatchObject({ code: 'M-01', label: '（路径或标识已隐藏）', readings })
  expect(JSON.stringify([renderHandoff(input), renderHandoffDocuments(input)])).not.toContain('私有')
})

test('a private value in a unit blocks export rather than publishing a number with an invented unit', async () => {
  const { ctx, measured } = fixture()
  measured[0]!.snapshot.readings = [{ ...quantified, unit: 'file:///private/secret' }]
  await expect(readHandoffInput(ctx, target)).rejects.toMatchObject({ status: 400 })
})

test('a scope with no remaining measurement or run cannot pull in other analyses', async () => {
  const { ctx, calls } = fixture()
  const { input } = await readHandoffInput(ctx, {
    ...target, steps: [2], excludeSources: [{ code: 'S-01', version: 2 }],
  })
  expect(input.measurements).toEqual([])
  expect(input.analyses).toEqual([])
  expect(input.sources).toEqual([])
  expect(isHandoffInput(input)).toBe(true)
  expect(calls.some(sql => sql.includes('FROM visible_analyses'))).toBe(false)
})
