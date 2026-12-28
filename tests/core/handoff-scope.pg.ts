import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { AnalysisEvent } from '../../contracts/analyses.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import { handoffDocuments, isHandoffInput, type HandoffInput } from '../../contracts/handoff-input.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { CreateWorkflow, WorkflowReceipt } from '../../contracts/workflows.ts'
import { renderHandoffDocuments } from '../../modules/render/handoff/documents.ts'
import { buildHandoffArchive } from '../../server/src/exports/handoff/index.ts'
import { readHandoffInput } from '../../server/src/exports/handoff/lineage.ts'
import type { HandoffSelection } from '../../server/src/exports/handoff/scope.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { inspectHandoffZip } from '../inspect/handoff/index.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
let f: Fixture
const keys: string[] = []

beforeAll(async () => { f = await sourceFixture() })

afterAll(async () => {
  if (!f) return
  try {
    // Only alpha creates data in this isolated fixture. Drop dependent
    // histories before their exact revisions and the synthetic operations.
    for (const table of ['workflow_pins', 'workflow_versions', 'analysis_events', 'measurements', 'events', 'runs']) {
      await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [f.alpha.spaceId])
    }
    await clearSynthetic(f, keys)
  } finally { await f.close() }
})

async function write<T>(path: string, payload: object) {
  const key = randomUUID()
  keys.push(key)
  const patch = path.startsWith('/records/') || path.startsWith('/workflows/')
  const reply = await f.app.inject({
    method: patch ? 'PATCH' : 'POST', url: '/api/v1' + path, payload,
    headers: { origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf, 'idempotency-key': key },
  })
  expect(reply.statusCode, path).toBe(patch ? 200 : 201)
  return reply.json<T>()
}

function read(selection: HandoffSelection, user = f.alpha) {
  return authorized(f.pool, user.cookie.split('=')[1]!, 'web', async (db, actor) => {
    await enterBusiness(db)
    return readHandoffInput({ db, actor }, selection)
  })
}

async function source(payload: object) {
  const { sourceId, version } = await write<SourceReceipt>('/sources', payload)
  return { sourceId, version }
}

function measurement(record: RecordReceipt, asset: Pick<SourceReceipt, 'sourceId' | 'version'>,
  label: string, raw: string) {
  return write<Measurement>('/measurements', {
    record, assets: [{ ...asset, role: 'original' }], label,
    readings: [{ label: '积分', status: 'quantified', raw, unit: 'mV' }],
  })
}

const pin = ({ recordId, version }: RecordReceipt) => ({ recordId, version })
const analysisPath = '/analysis-events'
const event = (body: string) => ({ kind: 'return', body, occurred: { localDate: null, precision: 'unknown' } })

// Inspect the actual archive against the earlier authorized projection.
// Without independent full texts the inspector must not certify the five pages.
async function archive(input: HandoffInput, expected: HandoffInput, forbidden: string[], externalCodes: string[]) {
  const documents = renderHandoffDocuments(input)
  const generatedAt = new Date().toISOString(), snapshotId = randomUUID()
  const { zip, entries } = await buildHandoffArchive({
    input, documents, generatedAt, snapshotId,
    readAttachment: () => { throw new Error('No originals in this scope') },
  })
  expect([...entries.keys()]).toEqual(handoffDocuments)
  const audit = inspectHandoffZip(zip, { input: expected, snapshotId, generatedAt, forbidden })
  expect(audit).toMatchObject({
    ok: true, fullyVerified: false, issues: [], unpinned: handoffDocuments.slice(0, 5),
    external: externalCodes.map(code => ({ code, version: 1, status: 'external' })),
  })
  return documents
}

test('D03 binds the archive to the workflow commit under account RLS and cuts whole dependencies', async () => {
  const left = await source({ kind: 'external', locator: '合成密径甲/fid', details: { device: '密设备' } })
  const right = await source({ kind: 'external', locator: '合成密径乙/fid', details: { filename: '密文件名' } })
  const excerpt = await source({ kind: 'text', text: '公开片段密尾文' })
  const secret = await source({ kind: 'text', text: '密讨论摘录' })
  const discussion = await write<RecordReceipt>('/records', {
    kind: 'discussion', body: '密讨论正文', sections: { todo: '密讨论待办' },
    sourceRefs: [{ ...secret, locator: { kind: 'text', start: 0, end: 5 } }],
  })
  const old = await write<RecordReceipt>('/records', {
    kind: 'experiment', execution: 'ended', confirmExecution: true, body: '未选初稿', sourceRefs: [left, right],
  })
  const stale = await measurement(old, left, '未选测量', '9.900')
  const path = '/records/' + old.recordId
  const record = await write<RecordReceipt>(path, {
    baseVersion: old.version, changes: { body: '固定修订', event: {
      ...event('回传证据'), sourceRefs: [{ ...excerpt, locator: { kind: 'text', start: 0, end: 4 } }],
    } },
  })
  expect(record).toMatchObject({ recordId: old.recordId, runId: expect.any(String), version: 2 })
  expect(record.runId).toBe(old.runId)
  const a = await measurement(record, left, '左侧测量', '0.100')
  const b = await measurement(record, right, '右侧测量', '0.200')
  const analysis = {
    action: 'revise', baseSequence: 0, inputs: { runs: [record], measurementIds: [a.measurementId, b.measurementId] },
    label: '联合分析', body: '首版依据', readings: [{ label: '比例', status: 'quantified', raw: '17.20', unit: '%' }],
  }
  const { analysisId } = await write<AnalysisEvent>(analysisPath, analysis)
  const choice = { action: 'select', analysisId, baseSequence: 1, version: 1, reason: '密选版原因' }
  await write(analysisPath, choice)
  await write(analysisPath, { ...analysis, analysisId, baseSequence: 2, body: '次版依据',
    readings: [{ label: '比例', status: 'quantified', raw: '28.30', unit: '%' }] })
  // Distinguish a cropped direct run from a measurement on the same run
  // whose complete asset set remains approved.
  await write(analysisPath, { ...analysis, inputs: { runs: [record], measurementIds: [] },
    label: '整次运行', body: '完整回传分析', readings: [] })
  await write(analysisPath, { ...analysis, inputs: { runs: [], measurementIds: [b.measurementId] },
    label: '单项分析', body: '只用右侧', readings: [] })
  await write(analysisPath, { ...analysis, inputs: { runs: [old], measurementIds: [] },
    label: '未选分析', body: '未选分析依据', readings: [] })

  const flow: CreateWorkflow = {
    question: '比较两个来源', gaps: ['密全局缺项'], steps: [
      { id: randomUUID(), order: 1, state: 'done', action: '密讨论步骤', recordRefs: [pin(discussion)] },
      { id: randomUUID(), order: 2, state: 'done', action: '读数', recordRefs: [pin(record)] },
      { id: randomUUID(), order: 3, state: 'done', action: '复核', reason: '对照条件变化', recordRefs: [pin(record)] },
    ], graph: [{ dependsOn: [] }, { dependsOn: [1] }, { dependsOn: [2] }],
  }
  const target = await write<WorkflowReceipt>('/workflows', flow)
  expect(target.version).toBe(1)
  await expect(read(target, f.beta)).rejects.toMatchObject({ status: 404, message: 'NOT_FOUND' })
  await expect(read({ ...target, version: 2 })).rejects.toMatchObject({ status: 404 })
  // Derive selection codes from the owner's full choices, never UUID order
  // or the package codes that may be renumbered by discussion removal.
  const choices = await read({ ...target, excludeRefs: [] })
  const privateRow = choices.input.process.records.find(r => r.kind === 'discussion')!
  expect(privateRow.body).toBe('密讨论正文')
  expect(privateRow.evidence[0]?.excerpt).toBe('密讨论摘录')
  const selected = { ...target, excludeRefs: [privateRow.code] }
  const initial = await read(selected)
  const original = initial.bindings()
  expect(original.records).toMatchObject([record])
  expect(original.measurements.map(m => m.measurementId).sort()).toEqual([a.measurementId, b.measurementId].sort())
  expect(original.analyses.find(item => item.analysisId === analysisId)).toMatchObject({
    sequence: 3, selectedVersion: 1, selectionSequence: 2, versions: [{ version: 1, sequence: 1 }, { version: 2, sequence: 3 }],
  })
  expect(initial.input.process).toMatchObject({
    version: 1, distinctRunCount: 1,
    records: [{ body: '固定修订', version: 2, events: [{ body: '回传证据', evidence: [{ excerpt: '公开片段' }] }] }],
    steps: [{ action: '读数', records: ['R-01'] }, { action: '复核', records: ['R-01'] }],
  })
  expect(initial.input.graph).toEqual([{ dependsOn: [] }, { dependsOn: [1] }])
  expect(initial.input.analyses.filter(item => item.selected)).toMatchObject([{ version: 1, body: '首版依据' }])
  expect(initial.input.analyses.map(item => item.label).sort()).toEqual(['联合分析', '联合分析', '单项分析', '整次运行'].sort())

  // Change the head while keeping the same record revision for a later
  // measurement. Workflow v2 is a positive control for the old cutoff.
  const nextChoice = await write<AnalysisEvent>(analysisPath, { ...choice, baseSequence: 3, version: 2, reason: '改选次版' })
  expect(nextChoice).toMatchObject({ sequence: 4, version: 2 })
  const late = await measurement(record, right, '截止后测量', '3.456')
  const moved = await write<SourceReceipt>('/sources/' + left.sourceId + '/versions', {
    baseVersion: left.version, change: { kind: 'location', locator: '新密径/fid' },
  })
  expect(moved.version).toBe(2)
  const next = await write<WorkflowReceipt>('/workflows/' + target.workflowId, {
    baseVersion: target.version, changes: { ...flow, steps: flow.steps.map(step =>
      step.order === 3 ? { ...step, action: '新版操作' } : step) },
  })
  expect(next.version).toBe(2)
  const head = await write<RecordReceipt>(path, { baseVersion: record.version, changes: { body: '截止后正文' } })
  expect(head.version).toBe(3)
  const newer = await read(next)
  expect(newer.input.analyses.filter(item => item.selected)).toMatchObject([{ version: 2, body: '次版依据' }])
  expect(newer.bindings().measurements.map(m => m.measurementId)).toContain(late.measurementId)
  expect(newer.input.process.steps.at(-1)?.action).toBe('新版操作')
  expect(newer.input.process.records[0]?.body).toBe('固定修订')

  const frozen = await read(target)
  expect(frozen.input).toEqual(initial.input)
  expect(frozen.bindings()).toEqual(original)
  expect(isHandoffInput(frozen.input)).toBe(true)
  const leftSlot = choices.bindings().sources.find(s => s.sourceId === left.sourceId)!
  expect(leftSlot.version).toBe(1)
  const cut = await read({ ...selected, excludeSources: [{ code: leftSlot.selectionCode, version: leftSlot.version }] })
  expect(cut.bindings().sources.map(s => s.sourceId)).not.toContain(left.sourceId)
  expect(cut.input.measurements).toMatchObject([{ label: '右侧测量', readings: [{ raw: '0.200' }] }])
  expect(cut.input.analyses).toMatchObject([{ label: '单项分析', measurements: ['M-01'] }])
  expect(cut.input.process.asOf).toBe(initial.input.process.asOf)
  const noEvent = await read({ ...selected, excludeEvents: [{ record: original.records[0]!.selectionCode, order: 1 }] })
  expect(noEvent.input.process.records[0]?.events).toEqual([])
  expect(noEvent.input.measurements).toHaveLength(2)
  expect(noEvent.input.analyses.map(item => item.label)).toEqual(['单项分析'])
  expect(noEvent.bindings().sources.map(s => s.sourceId)).not.toContain(excerpt.sourceId)

  const forbidden = ['密讨论', '密全局', '密选版', '密径', '密文件名', '密设备', '密尾文', '未选初稿', '未选测量',
    '未选分析', '截止后', '新版操作', f.alpha.spaceId, f.beta.spaceId, target.workflowId, record.recordId,
    record.revisionId, record.runId!, discussion.recordId, head.revisionId, left.sourceId, right.sourceId, excerpt.sourceId,
    secret.sourceId, a.measurementId, b.measurementId, stale.measurementId, late.measurementId, analysisId]
  const documents = await archive(frozen.input, initial.input, forbidden, ['S-01', 'S-02'])
  expect(documents['run.md']).toContain('固定修订')
  expect(documents['run.md']).toContain('对照条件变化')
  expect(documents['sources.md']).toContain('公开片段')
  expect(documents['runs.csv']).toContain(initial.input.process.asOf)
  expect(documents['runs.csv']).toContain('"0.100"')
  expect(documents['runs.csv']).toContain('"17.20"')
  expect(documents['runs.csv']).not.toContain('"28.30"')
  const reduced = await archive(cut.input, cut.input,
    [...forbidden, '左侧测量', '联合分析', '整次运行', '首版依据', '次版依据', '完整回传分析'], ['S-01'])
  expect(reduced['run.md']).toContain('只用右侧')
  expect(reduced['runs.csv']).toContain('"0.200"')
  expect(reduced['runs.csv']).not.toContain('"0.100"')
})
