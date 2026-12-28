import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldDefinition, FieldVersion } from '../../contracts/field-definition.ts'
import { id } from '../../contracts/identity.ts'
import type { Measurement, MeasurementPage, Reading } from '../../contracts/measurements.ts'
import type { ProcessSnapshot } from '../../contracts/process.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import type { TemplatePage } from '../../contracts/template-catalog.ts'
import type { TemplateVersion } from '../../contracts/template-version.ts'
import type { WorkflowDetail, WorkflowList, WorkflowReceipt } from '../../contracts/workflows.ts'
import type { Send } from './cold-pair-port.ts'

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const templates = '/record-templates'
const reason = '校对正文'

async function search(send: Send, query: string, recordId?: string) {
  const page = (await send('POST', '/search', 200, { query, mode: 'smart', filters: {}, limit: 10 }))
    .json<{ items: { id: string }[], nextCursor: string | null }>()
  assert.equal(page.nextCursor, null)
  assert.deepEqual(page.items.map(row => row.id), recordId ? [recordId] : [])
}

// Both spaces deliberately reuse the file name, size, local file ID and
// step ID. Their bytes, searchable text, field subject and readings differ.
export async function seedMaterial(send: Send, tag: 'A' | 'B', localFileId: string, stepId: string) {
  const word = tag === 'A' ? '云杉松针' : '翠羽青鸟'
  const bytes = Buffer.from([0, 255, tag.charCodeAt(0), 2, 0])
  const file = { localFileId, name: 'sample.bin', mediaType: 'application/octet-stream',
    bytes: bytes.length, sha256: digest(bytes) }
  const source = (await send('POST', '/sources', 201, { kind: 'managed', files: [file] })).json<SourceReceipt>()
  const fileId = source.files[0]!.fileId
  const base = '/sources/' + source.sourceId
  const uploaded = (await send('PUT', base + '/files/' + fileId, 200, bytes)).json<SourceReceipt>()
  assert.deepEqual(uploaded, { sourceId: source.sourceId, version: 1, files: [{ fileId, localFileId, state: 'verified' }] })

  // Only register the synthetic location. No host-side access or recheck.
  const external = { kind: 'external', locator: 'synthetic/' + tag + '/sample.bin',
    details: { checkedAt: '2026-06-01T12:00:00Z' } }
  const link = (await send('POST', '/sources', 201, external)).json<SourceReceipt>()
  const sourceRefs = [source, link].map(({ sourceId, version }) => ({ sourceId, version }))
  assert.deepEqual(sourceRefs.map(ref => ref.version), [1, 1])
  const original = '合成初稿 ' + tag, body = '校订后 ' + word
  const first = (await send('POST', '/records', 201, {
    kind: 'experiment', execution: 'ended', confirmExecution: true, body: original, sourceRefs,
  })).json<RecordReceipt>()
  const { recordId, runId } = first
  assert(runId && first.version === 1)
  const readings: Reading[] = [{ label: '读数', status: 'quantified', raw: tag === 'A' ? '0.00' : '2.50', unit: 'mV' }]
  const measurement = { label: '初测', record: first, readings, assets: [{ role: 'original', ...sourceRefs[0]! }] }
  const measured = (await send('POST', '/measurements', 201, measurement)).json<Measurement>()
  const { measurementId } = measured
  assert.deepEqual(measured, { measurementId, ...measurement })
  const question = '核对旧版 ' + tag, action = '归档 ' + tag
  const step = { id: stepId, order: 1, state: 'done', action, recordRefs: [{ recordId, version: 1 }] }
  const flow = (await send('POST', '/workflows', 201, { question, steps: [step] })).json<WorkflowReceipt>()
  assert.equal(flow.version, 1)

  // Advance both heads after the workflow and the measurement are pinned.
  const current = (await send('PATCH', '/records/' + recordId, 200, {
    baseVersion: 1, changes: { body }, reason,
  })).json<RecordReceipt>()
  assert.deepEqual(current, { recordId, runId, version: 2, revisionId: current.revisionId })
  assert.notEqual(current.revisionId, first.revisionId)
  const revised = (await send('POST', base + '/versions', 201, {
    baseVersion: 1, change: { kind: 'note', note: tag },
  })).json<SourceReceipt>()
  assert.deepEqual(revised, { ...uploaded, version: 2 })

  const definition: FieldDefinition = {
    label: '温度', meaning: '温度', subject: '合成浴槽 ' + tag, method: '探头',
    role: 'planned', timepoint: '开始前', input: { kind: 'quantity', unit: '°C' },
  }
  const field = (await send('POST', '/field-definitions', 201, { definition })).json<FieldVersion>()
  const content: TemplateVersion['content'] = {
    key: 'temperature', title: '条件 ' + tag, modules: [{ key: 'setup', label: '条件', hidden: false,
      fields: [{ key: 'bath', definition, hidden: false, compare: true, archivePrompt: false }] }],
  }
  const pins = [{ key: 'bath', fieldId: field.fieldId, fieldVersionId: field.fieldVersionId, version: 1 }]
  const layout = (await send('POST', templates, 201, { action: 'create', content, pins })).json<TemplateVersion>()
  assert.deepEqual(layout, { templateId: layout.templateId, version: 1, removed: false, content, pins })
  await search(send, word, recordId)
  const ids = [source.sourceId, link.sourceId, fileId, localFileId, recordId, first.revisionId,
    current.revisionId, runId, measurementId, flow.workflowId, stepId, field.fieldId, field.fieldVersionId, layout.templateId]
  assert(ids.every(value => Check(id, value)))
  return { tag, word, recordId, measurementId, ids, original, body, question, action, readings,
    file, bytes, external, definition, content }
}

type History = { items: { version: number, revisionId: string, reason: string | null, snapshot: RecordDetail }[] }
type Records = { items: RecordDetail[], nextCursor: string | null, distinctRunCount: number }

export async function verifyMaterial(send: Send, other: Send, expected: Awaited<ReturnType<typeof seedMaterial>>) {
  // Discover the new IDs solely through the restored account. The second
  // account must see the ordinary not-found result even with an exact ID.
  async function privateGet(path: string) {
    const reply = await send('GET', path, 200)
    const denied = (await other('GET', path, 404)).json<{ error: { code: string } }>()
    assert.equal(denied.error.code, 'NOT_FOUND')
    return reply
  }

  const page = (await send('GET', '/records', 200)).json<Records>()
  assert.equal(page.nextCursor, null)
  assert.equal(page.distinctRunCount, 1)
  assert.equal(page.items.length, 1)
  const head = page.items[0]!
  const { recordId, runId, sourceRefs } = head
  assert(runId && head.kind === 'experiment' && head.execution === 'ended')
  assert.equal(head.version, 2)
  assert.equal(head.body, expected.body)
  assert.deepEqual(sourceRefs.map(ref => ref.version), [1, 1])
  const path = '/records/' + recordId
  assert.deepEqual((await privateGet(path)).json<RecordDetail>(), head)
  await search(send, expected.word, recordId)
  await search(other, expected.word)
  const history = (await privateGet(path + '/revisions')).json<History>()
  assert.equal(history.items.length, 2)
  const first = history.items[0]!.snapshot
  assert.deepEqual(history.items.map(row => [row.version, row.revisionId, row.reason]), [
    [1, first.revisionId, null], [2, head.revisionId, reason],
  ])
  assert.deepEqual(history.items[1]!.snapshot, head)
  assert.equal(first.recordId, recordId)
  assert.equal(first.version, 1)
  assert.equal(first.body, expected.original)
  assert.equal(first.runId, runId)
  assert.equal(first.execution, 'ended')
  assert.deepEqual(first.sourceRefs, sourceRefs)

  const managed = '/sources/' + sourceRefs[0]!.sourceId
  const fixed = (await privateGet(managed + '?version=1')).json<SourceDetail>()
  assert.equal(fixed.sourceId, sourceRefs[0]!.sourceId)
  assert.equal(fixed.version, 1)
  assert.equal(fixed.parentVersion, null)
  assert.equal(fixed.note, null)
  assert.equal(fixed.files.length, 1)
  const { fileId, localFileId, state } = fixed.files[0]!
  assert.equal(state, 'verified')
  assert.deepEqual(fixed.source, { kind: 'managed', files: [{ ...expected.file, localFileId }] })
  const latest = (await privateGet(managed)).json<SourceDetail>()
  assert.equal(latest.sourceId, fixed.sourceId)
  assert.equal(latest.version, 2)
  assert.equal(latest.parentVersion, 1)
  assert.equal(latest.note, expected.tag)
  assert.deepEqual(latest.files, fixed.files)
  assert.deepEqual(latest.source, fixed.source)
  const bytes = (await privateGet('/files/' + fileId + '/content')).rawPayload
  assert.equal(digest(bytes), expected.file.sha256)
  assert(bytes.equals(expected.bytes))
  const link = (await privateGet('/sources/' + sourceRefs[1]!.sourceId)).json<SourceDetail>()
  assert.deepEqual(link.source, expected.external)
  assert.deepEqual(link.files, [])
  const external = { sourceId: link.sourceId, version: link.version }
  const original = { sourceId: fixed.sourceId, version: fixed.version }
  assert.deepEqual(sourceRefs, [original, external])

  const measurements = (await privateGet(path + '/measurements')).json<MeasurementPage>()
  assert.equal(measurements.next, null)
  assert.equal(measurements.items.length, 1)
  const { measurementId } = measurements.items[0]!
  const measured = (await privateGet('/measurements/' + measurementId)).json<Measurement>()
  assert.deepEqual(measured, {
    measurementId, label: '初测', readings: expected.readings, assets: [{ role: 'original', ...original }],
    record: { recordId, revisionId: first.revisionId, runId, version: 1 },
  })
  assert.deepEqual(measurements.items, [measured])

  const workflows = (await send('GET', '/workflows', 200)).json<WorkflowList>()
  assert.equal(workflows.items.length, 1)
  const { workflowId, code } = workflows.items[0]!
  const flow = '/workflows/' + workflowId
  const detail = (await privateGet(flow)).json<WorkflowDetail>()
  assert.equal(detail.workflowId, workflowId)
  assert.equal(detail.code, code)
  assert.equal(detail.version, 1)
  assert.equal(detail.question, expected.question)
  const stepId = detail.steps[0]!.id
  assert.deepEqual(detail.steps, [{ id: stepId, order: 1, state: 'done', action: expected.action,
    recordRefs: [{ recordId, version: 1 }] }])
  const timeline = (await privateGet(flow + '/process?version=1')).json<ProcessSnapshot>()
  assert(timeline.scope === 'workflow' && timeline.version === 1 && timeline.code === code)
  assert.equal(timeline.distinctRunCount, 1)
  assert.deepEqual(timeline.steps, [{ action: expected.action, state: 'done', records: ['R-01'] }])
  assert.deepEqual(timeline.records, [{
    code: 'R-01', kind: 'experiment', execution: 'ended', version: 1, body: expected.original,
    occurred: first.occurred, sections: {}, events: [],
    evidence: [{ code: 'S-01', version: 1, status: 'unselected' }, { code: 'S-02', version: 1, status: 'external' }],
  }])

  const catalog = (await send('GET', templates, 200)).json<TemplatePage>()
  assert.equal(catalog.next, null)
  assert.equal(catalog.items.length, 1)
  const { templateId } = catalog.items[0]!
  assert.deepEqual(catalog.items, [{ templateId, title: expected.content.title, version: 1, removed: false }])
  const layout = (await privateGet(templates + '/' + templateId + '?version=1')).json<TemplateVersion>()
  const { fieldId, fieldVersionId } = layout.pins[0]!
  assert.deepEqual(layout, { templateId, version: 1, removed: false, content: expected.content,
    pins: [{ key: 'bath', fieldId, fieldVersionId, version: 1 }] })
  const field = (await privateGet('/field-definitions/' + fieldId + '?version=1')).json<FieldVersion>()
  assert.deepEqual(field, { fieldId, fieldVersionId, version: 1, definition: expected.definition })

  const ids = [fixed.sourceId, external.sourceId, fileId, localFileId, recordId, first.revisionId,
    head.revisionId, runId, measurementId, workflowId, stepId, fieldId, fieldVersionId, templateId]
  assert.equal(ids.length, expected.ids.length)
  assert.equal(new Set(ids).size, ids.length)
  assert(ids.every(value => Check(id, value) && !expected.ids.includes(value)), 'Invalid or reused material ID')
  return { measurementId, recordId, external, ids }
}
