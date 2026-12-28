import { createHash, randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { AnalysisEvent, AnalysisHistory } from '../../contracts/analyses.ts'
import { isBatchReceipt, type BatchPreviewRequest, type BatchReceipt, type NewBatchWrite } from '../../contracts/batches.ts'
import type { Session, SourceReceipt } from '../../contracts/core.ts'
import type { ExecutePlansReceipt } from '../../contracts/execute-plans.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { FieldValue } from '../../contracts/field-value.ts'
import type { Measurement, MeasurementPage } from '../../contracts/measurements.ts'
import type { BindingDetail } from '../../contracts/record-bindings.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { SampleUse, SampleUsePage } from '../../contracts/run-samples.ts'
import type { SampleEvent, SamplePage, SampleRef } from '../../contracts/samples.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import type { TemplateVersion } from '../../contracts/template-version.ts'
import { isTraceSnapshot, type TraceRef, type TraceSnapshot } from '../../contracts/trace.ts'
import { isWorkflowDetail, type WorkflowDetail, type WorkflowReceipt } from '../../contracts/workflows.ts'
import { readInventory } from '../../server/src/recovery/recovery-inventory.ts'
import { executionIds, ref, singleParent } from '../scenarios/b/subject-facts.ts'
import { currents, formulationRows, mappings, series, threeRows } from '../scenarios/b/subject-tables.ts'
import { business, clearLedger, type Fixture } from './batch-fixture.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

// sourceFixture resets the test database for each scenario. Writes use the registered HTTP routes.
// The owner is used only for teardown and the normal backup reader uses the account role.
let f: Fixture
let keys: string[]
let active = false
beforeEach(async () => {
  keys = []
  f = await sourceFixture()
  active = true
})
afterEach(async () => {
  if (!active) return
  active = false
  try {
    const space = [f.alpha.spaceId]
    for (const table of ['workflow_pins', 'workflow_versions', 'analysis_events', 'sample_parents', 'events']) {
      await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', space)
    }
    await clearLedger(f)
    await f.owner.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=$1 AND field_bindings IS NOT NULL', space)
    for (const table of ['template_versions', 'field_versions', 'runs']) {
      await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', space)
    }
    await clearSynthetic(f, keys)
  } finally { await f.close() }
})

async function send(path: string, status: number, payload?: object, actor = f.alpha, key: string = randomUUID()) {
  const method = Buffer.isBuffer(payload) ? 'PUT' : !payload ? 'GET' : path.startsWith('/records/') ? 'PATCH' : 'POST'
  if (payload) keys.push(key)
  const reply = await f.app.inject({
    method, url: '/api/v1' + path, ...(payload && { payload }),
    headers: { origin: f.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(payload && !path.endsWith('preview') && { 'idempotency-key': key }),
      ...(method === 'PUT' && { 'content-type': 'application/octet-stream' }) },
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  return reply
}

const read = async <T>(path: string) => (await send(path, 200)).json<T>()
const post = async <T>(path: string, payload: object) => (await send(path, 201, payload)).json<T>()
const record = (input: object) => post<RecordReceipt>('/records', input)
const measure = (input: object) => post<Measurement>('/measurements', input)
const use = (run: RecordReceipt, sample: SampleRef, role: 'input' | 'output') =>
  post<SampleUse>('/run-samples', { run, sample, role })
const pin = ({ sourceId, version }: SourceReceipt) => ({ sourceId, version })
const sampleRef = ({ sampleId, version }: SampleRef) => ({ sampleId, version })
const sample = async (label: string, state: string) =>
  (await post<SampleEvent>('/sample-events', { action: 'create', value: { label, state } })).outputs[0]!
const recordPath = (r: RecordReceipt) => '/records/' + r.recordId
const stamp = (localDate: string) => ({ localDate, precision: 'day' })
const executed = { kind: 'experiment', execution: 'ended', confirmExecution: true }

async function trace(root: TraceRef) {
  const url = '/trace/' + root.kind + '/' + root.id + '?version=' + root.version
  const result = await read<TraceSnapshot>(url)
  expect(isTraceSnapshot(result, root)).toBe(true)
  expect(result.truncated).toBe(false)
  await send(url, 404, undefined, f.beta)
  return result
}

async function facts() {
  type Page = { items: RecordDetail[], nextCursor: string | null, distinctRunCount: number }
  const records: RecordDetail[] = []
  const reported: number[] = []
  let next: string | null = null
  do {
    const page: Page = await read<Page>('/records?limit=2' + (next ? '&after=' + encodeURIComponent(next) : ''))
    records.push(...page.items)
    reported.push(page.distinctRunCount)
    next = page.nextCursor
    expect(reported.length).toBeLessThan(25)
  } while (next)
  const runs = executionIds(records)
  for (const count of reported) expect(count).toBe(runs.size)
  const catalog = await read<{ totalMatched: number, distinctRunCount: number }>('/catalog/records?limit=1')
  expect(catalog.totalMatched).toBe(records.length)
  expect(catalog.distinctRunCount).toBe(runs.size)
  expect((await send('/records', 200, undefined, f.beta)).json()).toMatchObject({ items: [], distinctRunCount: 0 })
  return { records, runs }
}

async function submit(request: BatchPreviewRequest, body?: string) {
  const execution = { state: 'ended' as const, confirmedRowIds: [...request.selectedRowIds], ...(body && { body }) }
  const input: NewBatchWrite = request.rowKind === 'sample' ? { request } : { request, execution }
  expect((await send('/batches/preview', 200, request)).json()).toMatchObject({ canCommit: true })
  const key = randomUUID()
  const saved = (await send('/batches', 201, input, f.alpha, key)).json<BatchReceipt>()
  expect(isBatchReceipt(saved, input)).toBe(true)
  expect((await send('/batches', 201, input, f.alpha, key)).json()).toEqual(saved)
  return { saved, key }
}

test.each(mappings)('G15 AC12 identical TSV, independent empty space, row meaning $rowKind', async mapping => {
  expect((await facts()).records).toEqual([])
  const { saved } = await submit(threeRows(await read<Session>('/session'), mapping),
    mapping.rowKind === 'reading' ? '电流随时间变化' : undefined)
  const targets = saved.rows.map(r => r.targetId)
  expect(new Set(targets).size).toBe(series.length)
  const { records, runs } = await facts()
  const stock = await read<SamplePage>('/samples')
  if (mapping.rowKind === 'run') {
    expect(runs).toEqual(new Set(targets))
    expect(stock.items).toEqual([])
    for (const [i, [label, state]] of series.entries()) {
      expect(records.find(r => r.runId === targets[i])?.body).toBe('"编号"："' + label + '"\n"状态"："' + state + '"')
    }
  } else if (mapping.rowKind === 'sample') {
    expect(runs.size).toBe(0)
    expect(stock.items).toHaveLength(series.length)
    for (const [i, [label, state]] of series.entries()) {
      expect(stock.items.find(item => item.sampleId === targets[i])).toMatchObject({ label, state, version: 1 })
    }
  } else {
    expect(runs.size).toBe(1)
    expect(records).toHaveLength(1)
    const pin = records[0]!
    const page = await read<MeasurementPage>(recordPath(pin) + '/measurements')
    expect(page.items).toHaveLength(series.length)
    for (const [i, [label, status]] of series.entries()) {
      expect(page.items.find(m => m.measurementId === targets[i])).toMatchObject({
        record: { runId: pin.runId }, readings: [{ label, status }],
      })
    }
  }
})

test('G15 AC11/12 repair only a missing unit and keep the original time series on a single run', async () => {
  const request = currents(await read<Session>('/session'))
  const { rows, batchId, selectedRowIds: sourceRowIds } = request
  const [a, b, c] = rows
  const body = '电流随时间变化'
  expect((await send('/batches/preview', 200, request)).json()).toMatchObject({ canCommit: false,
    rows: [{ status: 'ready' }, { status: 'invalid', error: 'INVALID_INPUT' }, { status: 'ready' }] })
  const first = await submit({ ...request, rows: [a!, c!], selectedRowIds: [a!.rowId, c!.rowId], sourceRowIds }, body)
  const before = await facts()
  expect(before.runs.size).toBe(1)
  if (!b || !('reading' in b.changes)) throw new Error('MISSING_READING')
  const corrected = { rowId: b.rowId, changes: { reading: { ...b.changes.reading, unit: 'mA' } } }
  const last = await submit({ rowKind: 'reading', batchId, afterOperationId: first.key,
    selectedRowIds: [b.rowId], rows: [corrected] }, body)
  expect(last.saved.counts.addedRuns).toBe(0)
  const { records, runs } = await facts()
  expect(runs).toEqual(before.runs)
  expect(records).toHaveLength(1)
  const page = await read<MeasurementPage>(recordPath(records[0]!) + '/measurements')
  expect(page.items).toHaveLength(3)
  const ids = [first.saved.rows[0]!, last.saved.rows[0]!, first.saved.rows[1]!]
  for (const [i, raw] of ['−1.40', '1.20', '0.00'].entries()) {
    expect(page.items.find(item => item.measurementId === ids[i]!.targetId)).toMatchObject({
      record: { runId: records[0]!.runId },
      readings: [{ label: '电流', raw, unit: 'mA', status: 'quantified', timepoint: (i + 1) * 10 + ' min' }],
    })
  }
})

test('G15 AC11 six groups preserve one temperature exception through a common edit and whole-group undo', async () => {
  const session = await read<Session>('/session')
  const earlier = formulationRows(session, '20 °C')
  const later = formulationRows(session, '23 °C')
  for (const [request, value] of [[earlier, '20 °C'], [later, '23 °C']] as const) {
    expect(request.rows).toHaveLength(6)
    request.rows.forEach(({ changes }, i) => {
      expect(changes).toEqual({ body: ['"试样"："薄膜' + (i + 1) + '"', '"环境"："干燥"',
        '"温度"："' + (i === 2 ? '18 °C' : value) + '"', '"时间"："5 min"', '"方向"："纵向"', '"仪器"："合成台架"'].join('\n') })
    })
  }
  const { saved, key } = await submit(later)
  const { records, runs } = await facts()
  expect(runs).toEqual(new Set(saved.rows.map(row => row.targetId)))
  for (const [i, row] of saved.rows.entries()) {
    expect(records.find(r => r.runId === row.targetId)).toMatchObject(later.rows[i]!.changes)
  }
  const ref = { batchId: saved.batchId, operationId: key }
  const impact = (await send('/batches/undo-preview', 200, ref)).json()
  expect(impact).toMatchObject({ rows: saved.rows, blockers: [], counts: { runs: runs.size } })
  expect(await post('/batches/undo', { ...ref, confirmed: true })).toEqual({ ...impact, undoOperationId: expect.any(String) })
  expect((await facts()).records).toEqual([])
})

async function images(captures: string[]) {
  const buffers = await Promise.all(captures.map((_, i) =>
    sharp({ create: { width: 3, height: 2, channels: 3, background: i ? '#88bbdd' : '#334466' } }).png().toBuffer()))
  const files = buffers.map((bytes, i) => ({
    localFileId: randomUUID(), name: '现场.png', mediaType: 'image/png', capturedAt: captures[i]!,
    sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length,
  }))
  const input = { kind: 'managed', files }
  const key = randomUUID()
  const receipt = (await send('/sources', 201, input, f.alpha, key)).json<SourceReceipt>()
  const path = '/sources/' + receipt.sourceId
  const ids = receipt.files.map(file => file.fileId)
  expect(new Set(ids).size).toBe(files.length)
  // Resume in reverse order, repeating successful writes with the same IDs.
  for (const [i, bytes] of [...buffers.entries()].reverse()) {
    const url = path + '/files/' + ids[i]
    const upload = randomUUID()
    const saved = (await send(url, 200, bytes, f.alpha, upload)).json<SourceReceipt>()
    expect(saved.files.map(file => file.state)).toEqual(files.map((_, j) => j < i ? 'pending' : 'verified'))
    expect((await send(url, 200, bytes, f.alpha, upload)).json()).toEqual(saved)
    expect((await send('/sources', 201, input, f.alpha, key)).json()).toEqual(saved)
    expect((await send('/files/' + ids[i] + '/content', 200)).rawPayload).toEqual(bytes)
    await send('/files/' + ids[i] + '/content', 404, undefined, f.beta)
  }
  const detail = await read<SourceDetail>(path)
  expect(detail.source).toEqual(input)
  expect(detail.files.map(row => row.fileId)).toEqual(ids)
  return { source: pin(receipt), ids, detail }
}

test('G15 materials AC14 one preparation, three electrodes, two same-name spectra and revised analysis', async () => {
  const paper = await images(['2025-12-18T08:01:00+08:00'])
  const prep = await record({ ...executed, body: 'P-06 多件制备', sourceRefs: [paper.source], occurred: stamp('2025-12-18') })
  await record({ kind: 'discussion', body: '仅讨论下一轮调节，未执行', relatedIds: [prep.recordId] })
  const readings = ['−1.40', '0.00'].map((raw, i) => ({
    label: '过程电流', status: 'quantified', raw, unit: 'mA', timepoint: i ? '10 min' : '1 min',
  }))
  const current = await measure({ record: prep, label: '过程采样', readings, assets: [] })
  expect((await read<Measurement>('/measurements/' + current.measurementId)).readings).toEqual(readings)
  expect((await read<RecordDetail>(recordPath(prep))).sections).toEqual({})
  const electrodes = []
  for (const label of ['T-17', 'T-18', 'T-19']) {
    const output = await sample(label, '制备完成')
    expect(output.label).toBe(label)
    electrodes.push(sampleRef(output))
    await use(prep, sampleRef(output), 'output')
  }
  const outputs = await read<SampleUsePage>(recordPath(prep) + '/samples')
  expect(new Set(outputs.items.map(row => row.state.sampleId))).toEqual(new Set(electrodes.map(e => e.sampleId)))
  expect((await facts()).runs).toEqual(new Set([prep.runId]))
  const rows = electrodes.map((sample, i) => ({ rowId: randomUUID(),
    changes: { sample, body: 'E-0' + (17 + i) + ' 组别 ' + 'ABC'[i] + ' pH ' + ['1.5', '2.5', '4.2'][i] } }))
  const { saved } = await submit({ batchId: randomUUID(), rowKind: 'run', rows, selectedRowIds: rows.map(r => r.rowId) })
  const expected = new Set([prep.runId, ...saved.rows.map(r => r.targetId)])
  const series = await facts()
  expect(series.runs).toEqual(expected)
  const liquid = await sample('L-18', '取样后')
  const middle = series.records.find(row => row.body.startsWith('E-018 '))!
  expect(middle.runId).toBe(saved.rows[1]!.targetId)
  const { recordId, revisionId, version, runId } = middle
  await use({ recordId, revisionId, version, runId: runId! }, sampleRef(liquid), 'output')
  async function spectrum(label: string, specimen: SampleRef) {
    const source = pin(await post<SourceReceipt>('/sources', {
      kind: 'external', locator: 'NMR_L18/' + label + '/fid', details: { filename: 'fid' },
    }))
    const sourceRecord = await record({ kind: 'measurement', body: label, sourceRefs: [source] })
    const value = await measure({ record: sourceRecord, sample: sampleRef(specimen), label,
      assets: [{ ...source, role: 'original' }], readings: [] })
    return { source: ref('source', source.sourceId), reading: ref('measurement', value.measurementId) }
  }
  const first = await spectrum('初测', liquid)
  const moved = (await post<SampleEvent>('/sample-events', { action: 'transfer', base: sampleRef(liquid),
    value: { label: liquid.label, state: '转移后' }, reason: '合成复测' })).outputs[0]!
  const repeat = await spectrum('重测', moved)
  expect(first.source.id).not.toBe(repeat.source.id)
  expect(first.reading.id).not.toBe(repeat.reading.id)
  const analyze = { action: 'revise', inputs: { runs: [], measurementIds: [first.reading.id] },
    body: '合成待定量记录', readings: [] }
  const { analysisId } = await post<AnalysisEvent>('/analysis-events', { ...analyze, baseSequence: 0, label: '初次分析' })
  await post('/analysis-events', { ...analyze, analysisId, baseSequence: 1, label: '复核' })
  const history = await read<AnalysisHistory>('/analyses/' + analysisId)
  expect(history).toMatchObject({ sequence: 2, latestVersion: 2, selectedVersion: null })
  const graph = await trace(first.source)
  const electrode = ref('sample', electrodes[1]!.sampleId)
  const run = ref('run', runId!), vial = ref('sample', liquid.sampleId)
  expect(graph.nodes).toContainEqual(expect.objectContaining({ ...electrode, label: 'T-18' }))
  expect(graph.nodes).toContainEqual(expect.objectContaining({ ...vial, label: 'L-18' }))
  singleParent(graph, ref('run', prep.runId!), electrode, '产出')
  singleParent(graph, electrode, run, '输入')
  singleParent(graph, run, vial, '产出')
  singleParent(graph, vial, first.reading, '受测样品')
  singleParent(graph, ref('sample', liquid.sampleId, 2), repeat.reading, '受测样品')
  for (const { source, reading } of [first, repeat]) singleParent(graph, reading, source, '原始数据')
  for (const version of [1, 2]) singleParent(graph, first.reading, ref('analysis', analysisId, version), '分析输入')
  // Change one link only in the returned graph. Both electrodes are present,
  // so checking counts, node labels or even connectivity alone still passes.
  const other = ref('sample', electrodes[0]!.sampleId)
  const crossed = { ...graph, edges: graph.edges.map(edge => edge.role === '输入' && edge.to.id === run.id
    ? { ...edge, from: other } : edge) }
  expect(crossed.edges.filter((edge, i) => edge !== graph.edges[i])).toHaveLength(1)
  expect(isTraceSnapshot(crossed, first.source)).toBe(true)
  expect(() => singleParent(crossed, electrode, run, '输入')).toThrow('WRONG_TRACE_PARENT')
  expect((await facts()).runs).toEqual(expected)
})

test('G15 polymer AC13/15 six clean copies, distinct actual masses, siblings and historical states', async () => {
  const quantity = { kind: 'quantity' as const, unit: 'g' }
  function field(label: string, input: FieldVersion['definition']['input'], role: 'planned' | 'actual') {
    return post<FieldVersion>('/field-definitions', {
      definition: { label, input, role, meaning: label, method: '称量', subject: '薄膜' },
    })
  }
  const mass = await field('拟用总量', quantity, 'planned')
  const actual = await field('实际称量', quantity, 'actual')
  const recipe = await field('配比', { kind: 'table', columns: [
    { key: 'component', label: '组分', input: { kind: 'text' } },
    { key: 'fraction', label: '比例', input: { kind: 'quantity', unit: '%' } },
  ] }, 'planned')
  function layout({ definition, fieldId, fieldVersionId, version }: FieldVersion) {
    return {
      content: { key: 'film', title: '薄膜配方', modules: [{ key: 'conditions', label: '用量', hidden: false,
        fields: [{ key: 'target', definition, hidden: false, archivePrompt: true, compare: true }] }] },
      pins: [{ key: 'target', fieldId, fieldVersionId, version }],
    }
  }
  function slot({ definition, fieldVersionId }: FieldVersion, value: FieldValue['value']) {
    const entry: FieldValue = { fieldVersionId, role: definition.role, status: 'confirmed', disputed: false, evidence: [], value }
    return { fieldVersionId, entry }
  }
  const target = slot(mass, { ...quantity, raw: '2.00' })
  const components = slot(recipe, { kind: 'table', rows: [
    [{ key: 'component', value: { kind: 'text', raw: '组分甲' } },
      { key: 'fraction', value: { kind: 'quantity', raw: '80', unit: '%' } }],
    [{ key: 'component', value: { kind: 'text', raw: '组分乙' } },
      { key: 'fraction', value: { kind: 'quantity', raw: '20', unit: '%' } }],
  ] })
  const { templateId } = await post<TemplateVersion>('/record-templates', { action: 'create', ...layout(mass) })
  const bindings = { template: { templateId, version: 1 },
    fields: [target, components, slot(actual, { ...quantity, raw: '1.97' })] }
  const original = pin(await post<SourceReceipt>('/sources', { kind: 'text', text: '旧称量原始记录' }))
  const old = await record({ bindings, record: {
    ...executed, body: '原薄膜配方', sections: { result: '开裂' }, sourceRefs: [original], occurred: stamp('2025-12-10'),
  } })
  await use(old, sampleRef(await sample('旧试样', '开裂')), 'output')
  const revised = await post<FieldVersion>('/field-definitions', { fieldId: mass.fieldId, baseVersion: 1,
    definition: { ...mass.definition, label: '拟用质量', input: { kind: 'quantity', unit: 'mg' } } })
  const latest = await post<TemplateVersion>('/record-templates', {
    action: 'revise', templateId, baseVersion: 1, ...layout(revised),
  })
  expect(latest.version).toBe(2)
  expect(await read(recordPath(old) + '/fields?version=1')).toMatchObject({ bindings, definitions: [mass, recipe, actual] })
  const plans: RecordReceipt[] = []
  const weights = ['2.01', '2.02', '2.03', '1.99', '2.00', '1.98']
  while (plans.length < weights.length) {
    const plan = await record({ copyPlan: { recordId: old.recordId, revisionId: old.revisionId, version: 1,
      fields: [mass, recipe, actual].map(({ fieldVersionId }) =>
        ({ fieldVersionId, includeProposed: fieldVersionId === mass.fieldVersionId })) } })
    plans.push(plan)
    expect(await read(recordPath(plan))).toMatchObject({ kind: 'plan', execution: 'planned', relatedIds: [old.recordId],
      sourceRefs: [], events: [], body: '', sections: {}, occurred: { localDate: null, precision: 'unknown' } })
    expect(await read(recordPath(plan) + '/samples')).toEqual({ items: [], next: null })
    expect(await read<BindingDetail>(recordPath(plan) + '/fields')).toEqual({ ...plan, definitions: [mass, recipe, actual],
      bindings: { fields: [target, { fieldVersionId: recipe.fieldVersionId }, { fieldVersionId: actual.fieldVersionId }] } })
  }
  expect(new Set(plans.map(p => p.recordId)).size).toBe(6)
  expect((await facts()).runs).toEqual(new Set([old.runId]))
  const executedPlans = await post<ExecutePlansReceipt>('/batches/execute-plans', {
    plans, state: 'ended', confirmedRecordIds: plans.map(p => p.recordId),
  })
  expect(executedPlans.rows.map(row => row.recordId)).toEqual(plans.map(p => p.recordId))
  const parent = await sample('同一原料', '原瓶')
  const portions = (await post<SampleEvent>('/sample-events', { action: 'split', parent: sampleRef(parent),
    children: weights.map((_, i) => ({ label: '同名薄膜', state: '试样' + (i + 1) })) })).outputs
  expect(new Set(portions.map(part => part.sampleId)).size).toBe(weights.length)
  await use(executedPlans.rows[0]!, sampleRef(parent), 'input')
  const moved = (await post<SampleEvent>('/sample-events', { action: 'transfer', base: sampleRef(parent),
    value: { label: parent.label, state: '换瓶后' }, reason: '试验间转移' })).outputs[0]!
  await use(executedPlans.rows[1]!, sampleRef(moved), 'input')
  for (const [i, run] of executedPlans.rows.entries()) {
    const fields = [target, components, slot(actual, { ...quantity, raw: weights[i]! })]
    const entry = (await send(recordPath(run), 200, { baseVersion: run.version, reason: '实称与配方核定',
      bindings: { fields } })).json<RecordReceipt>()
    expect(await read(recordPath(entry) + '/fields')).toMatchObject({ bindings: { fields }, definitions: [mass, recipe, actual] })
    const part = sampleRef(portions[i]!)
    const linked = await use(entry, part, 'output')
    const uses = await read<SampleUsePage>(recordPath(entry) + '/samples')
    const expectedInput = i === 0 ? [parent] : i === 1 ? [moved] : []
    expect(uses.items.filter(u => u.use.role === 'input').map(u => u.state)).toEqual(expectedInput)
    const measurement = { record: entry, sample: { ...part, useEventId: linked.eventId }, assets: [], label: '力学测试',
      readings: [{ label: '强度', status: 'quantified', raw: String(10 + i), unit: 'MPa' }] }
    const saved = await measure(measurement)
    const page = await read<MeasurementPage>(recordPath(entry) + '/measurements')
    expect(page.items).toEqual([{ ...measurement, measurementId: saved.measurementId }])
    const root = ref('measurement', saved.measurementId)
    const graph = await trace(root)
    singleParent(graph, ref('sample', parent.sampleId), ref('sample', part.sampleId), '分装')
    singleParent(graph, ref('sample', part.sampleId), root, '受测样品')
  }
  const { runs } = await facts()
  expect(runs).toEqual(new Set([old.runId, ...executedPlans.rows.map(r => r.runId)]))
  expect(runs.size).toBe(weights.length + 1)
})

async function managedText(name: string, text: string) {
  const bytes = Buffer.from(text)
  const receipt = await post<SourceReceipt>('/sources', { kind: 'managed', files: [{
    name, bytes: bytes.length, mediaType: 'text/plain', localFileId: randomUUID(),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }] })
  const id = receipt.files[0]!.fileId
  await send('/sources/' + receipt.sourceId + '/files/' + id, 200, bytes)
  expect((await send('/files/' + id + '/content', 200)).rawPayload).toEqual(bytes)
  return pin(receipt)
}

test('G15 computation AC19 aborted run, rerun, delayed analysis and a reusable method without inherited runs', async () => {
  const config = await managedText('solver.cfg', 'solver=1.2\nstep=0.001\n')
  async function simulate(stopped: boolean) {
    const status = stopped ? 'exit=130' : 'exit=0 output=0.0120'
    const log = await managedText('solver.log', status)
    const run = await record({ ...executed, execution: stopped ? 'aborted' : 'ended',
      body: stopped ? 'C-01 合成模拟中止' : 'C-02 合成模拟重跑', sourceRefs: [config, log],
      occurred: stamp('2025-12-09'), sections: { procedure: '求解器 1.2，步长 0.001', result: status } })
    const result = await measure({ record: run, label: '模拟输出', assets: [
      { ...config, role: 'configuration' }, { ...log, role: 'original' },
    ], readings: [] })
    const root = ref('measurement', result.measurementId)
    const graph = await trace(root)
    singleParent(graph, ref('source', config.sourceId), root, '配置')
    singleParent(graph, root, ref('source', log.sourceId), '原始数据')
    expect(graph.nodes.some(n => n.kind === 'sample')).toBe(false)
    return run
  }
  const stopped = await simulate(true)
  const rerun = await simulate(false)
  expect(stopped.runId).not.toBe(rerun.runId)
  const { runs } = await facts()
  expect(runs).toEqual(new Set([stopped.runId, rerun.runId]))
  const step = (r: RecordReceipt, order: number) => ({ id: randomUUID(), order,
    recordRefs: [{ recordId: r.recordId, version: r.version }] })
  const flow = await post<WorkflowReceipt>('/workflows', {
    question: '合成模拟复核', steps: [
      { ...step(stopped, 1), action: '模拟', state: 'aborted', reason: '合成中止' },
      { ...step(rerun, 2), action: '重做', state: 'done' },
    ], graph: [{ dependsOn: [] }, { dependsOn: [], retryOf: 1 }],
  })
  const path = '/workflows/' + flow.workflowId
  expect(await read(path + '/process?version=1')).toMatchObject({ distinctRunCount: runs.size })
  const event = { kind: 'return', occurred: stamp('2025-12-14'), body: '分析回传' }
  const updated = (await send(recordPath(rerun), 200, { baseVersion: rerun.version,
    changes: { event }, reason: '五日后补记分析' })).json<RecordReceipt>()
  expect(await read(recordPath(rerun))).toMatchObject({ occurred: stamp('2025-12-09'), events: [event],
    runId: rerun.runId, execution: 'ended', sections: { result: 'exit=0 output=0.0120' } })
  expect(await read(recordPath(stopped))).toMatchObject({ execution: 'aborted', sections: { result: 'exit=130' } })
  const inputs = { runs: [stopped, updated], measurementIds: [] }
  const analysis = await post<AnalysisEvent>('/analysis-events', { action: 'revise', baseSequence: 0, inputs,
    label: '模拟对照', body: '仅使用重跑的输出', readings: [] })
  expect(await read('/analyses/' + analysis.analysisId)).toMatchObject({ items: [{ inputs }] })
  expect((await facts()).runs).toEqual(runs)
  const snapshot = { scope: 'method', execution: 'planned', version: 1, title: '模拟复核',
    steps: [{ action: '运行求解器', optional: false, dependsOn: [], inputs: ['配置'], outputs: ['日志'],
      fields: [{ label: '模型版本' }] }] }
  const method = await post<WorkflowReceipt>(path + '/methods', { version: 1, approved: true, experiments: [], snapshot })
  const saved = '/workflows/' + method.workflowId
  const file = await read<{ markdown: string }>(saved + '/template?version=1')
  expect(file.markdown).toContain('未执行')
  for (const raw of ['C-01', 'C-02', 'solver.log', 'exit=130', '0.0120', config.sourceId, ...runs]) {
    expect(JSON.stringify(file)).not.toContain(raw)
  }
  const draft = await post<WorkflowReceipt>(saved + '/plans', { version: 1, groups: 2 })
  const url = '/workflows/' + draft.workflowId
  const blank = await read<WorkflowDetail>(url + '?version=1')
  expect(isWorkflowDetail(blank)).toBe(true)
  expect(blank.method).toMatchObject({ kind: 'plan', groups: 2, snapshot })
  expect(blank.steps).toHaveLength(2)
  for (const s of blank.steps) expect(s).toMatchObject({ state: 'planned', recordRefs: [] })
  expect(await read(url + '/process?version=1')).toMatchObject({ distinctRunCount: 0, records: [] })
  expect((await read<SamplePage>('/samples')).items).toEqual([])
  expect((await facts()).runs).toEqual(runs)
})

test('G15 field AC20 cross-midnight capture, resumed uploads, next observation and separate synchronization facts', async () => {
  const station = pin(await post<SourceReceipt>('/sources', { kind: 'text', text: '合成站点，东侧' }))
  const captures = ['2025-12-20T23:59:45+08:00', '2025-12-21T00:01:05+08:00']
  const photos = await images(captures)
  async function visit(localDate: string, localTime: string, first: boolean) {
    const occurred = { precision: 'minute', localDate, localTime, zone: 'Asia/Shanghai' }
    const sourceRefs = first ? [station, photos.source] : [station]
    const observation = await record({ kind: 'observation', body: '东侧观测', occurred, sourceRefs })
    const reading = await measure({ record: observation, label: '站点测量',
      assets: sourceRefs.map((p, i) => ({ ...p, role: i ? 'original' : 'station' })),
      readings: [{ label: '温度', status: 'quantified', raw: first ? '1.0' : '2.4', unit: '°C' }] })
    expect(await read(recordPath(observation))).toMatchObject({ occurred, sourceRefs })
    return { occurred, reading: ref('measurement', reading.measurementId) }
  }
  const a = await visit('2025-12-20', '23:58', true)
  const b = await visit('2025-12-21', '14:10', false)
  const { records, runs } = await facts()
  expect(records).toHaveLength(2)
  expect(runs.size).toBe(0)
  const graph = await trace(ref('file', photos.ids[0]!))
  for (const visit of [a, b]) singleParent(graph, ref('source', station.sourceId), visit.reading, '站点')
  const source = ref('source', photos.source.sourceId)
  singleParent(graph, a.reading, source, '原始数据')
  for (const id of photos.ids) singleParent(graph, source, ref('file', id), '原件')
  const data = await business(f, f.alpha, ({ db }) => readInventory(db, f.root, new AbortController().signal))
  const backup = data.sources.versions.find(row => row.detail.sourceId === photos.source.sourceId)!.detail
  expect(backup.source).toMatchObject({ files: captures.map(capturedAt => ({ capturedAt })) })
  // K7 preserves database microseconds. The HTTP view uses ISO milliseconds.
  expect(new Date(backup.createdAt).toISOString()).toBe(photos.detail.createdAt)
  expect(data.records.revisions.map(r => r.snapshot.occurred)).toEqual(expect.arrayContaining([a.occurred, b.occurred]))
  expect(data.sources.files).toHaveLength(2)
  for (const file of data.sources.files) {
    expect(Date.parse(file.verifiedAt)).toBeGreaterThanOrEqual(Date.parse(backup.createdAt))
    expect(Date.parse(file.verifiedAt)).toBeGreaterThan(Date.parse(captures[1]!))
  }
})
