import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import { isProcessSnapshot } from '../../contracts/process.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { BackupReady, RestoreCompleted, RestoreValidated } from '../../contracts/recovery.ts'
import type { TemplatePage } from '../../contracts/template-catalog.ts'
import type { TemplateVersion } from '../../contracts/template-version.ts'
import type { SaveMethod } from '../../contracts/workflow-method.ts'
import { isWorkflowDetail, type WorkflowList, type WorkflowReceipt } from '../../contracts/workflows.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const privateText = /私人|实测值|38\.5|E-018|合成浴槽/
const templates = '/record-templates'
const fields = '/field-definitions'
const flow = (id: string) => '/workflows/' + id

function requests({ app, origin, alpha }: Fixture) {
  return async (path: string, status: number, payload?: object, actor = alpha) => {
    const reply = await app.inject({
      method: payload ? 'POST' : 'GET', url: '/api/v1' + path, ...(payload && { payload }),
      headers: {
        origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, ...(payload && { 'idempotency-key': randomUUID() }),
        ...(Buffer.isBuffer(payload) && { 'content-type': 'application/octet-stream',
          'content-length': String(payload.length), 'x-backup-sha256': digest(payload) }),
      },
    })
    expect(reply.statusCode, path).toBe(status)
    expect(reply.headers['cache-control']).toBe('no-store')
    return reply
  }
}
type Send = ReturnType<typeof requests>

// Keep the display names identical so a lookup by name or current head loses the original unit.
async function experiment(send: Send, prior?: TemplateVersion) {
  const definition = { label: '温度', meaning: '温度', subject: '合成浴槽', method: '探头', role: 'planned',
    timepoint: '开始前', input: { kind: 'quantity', unit: prior ? 'K' : '°C' } }
  const field = (await send(fields, 201, { definition,
    ...(prior && { fieldId: prior.pins[0]!.fieldId, baseVersion: 1 }) })).json<FieldVersion>()
  const { fieldId, fieldVersionId, version } = field
  const content = { key: 'temperature', title: '温度核对', modules: [{
    key: 'setup', label: '条件', hidden: false,
    fields: [{ key: 'bath', definition, hidden: false, compare: true, archivePrompt: false }],
  }] }
  const pins = [{ key: 'bath', fieldId, fieldVersionId, version }]
  const action = prior ? { action: 'revise', templateId: prior.templateId, baseVersion: 1 } : { action: 'create' }
  const template = (await send(templates, 201, { ...action, content, pins })).json<TemplateVersion>()
  expect(template).toEqual({ templateId: prior?.templateId ?? expect.any(String), version: prior ? 2 : 1,
    content, pins, removed: false })
  return template
}

function method(templateId: string, version: number): SaveMethod {
  const unit = version === 1 ? '°C' : 'K'
  return { version: 1, approved: true, experiments: [{ templateId, version }], snapshot: {
    scope: 'method', execution: 'planned', title: '合成核对方法', version, steps: [
      { action: '核对条件', dependsOn: [], optional: false, inputs: [], outputs: ['条件'],
        experiment: { title: '温度核对', version }, fields: [{ label: '温度', unit }] },
      { action: '复核', dependsOn: [1], optional: true, inputs: ['条件'], outputs: [], fields: [] },
    ],
  } }
}

async function read(send: Send, id: string, version: number) {
  const detail: unknown = (await send(flow(id) + '?version=' + version, 200)).json()
  if (!isWorkflowDetail(detail)) throw new Error('Invalid workflow detail')
  expect(detail).toMatchObject({ workflowId: id, version })
  return detail
}

async function download(send: Send, id: string, input: SaveMethod) {
  const { snapshot, experiments } = input
  const saved = await read(send, id, snapshot.version)
  expect(saved.method).toEqual({ kind: 'template', snapshot, experiments })
  expect(JSON.stringify(saved)).not.toMatch(privateText)
  const { markdown } = (await send(flow(id) + '/template?version=' + snapshot.version, 200)).json<{ markdown: string }>()
  expect(markdown).toContain('未执行')
  expect(markdown).toContain('温度核对（v' + snapshot.version + '）')
  expect(markdown).toContain('温度（单位：' + snapshot.steps[0]!.fields[0]!.unit + '）')
  expect(markdown).not.toMatch(privateText)
  expect(markdown).not.toMatch(/WF-\d+|[a-f0-9-]{36}/i)
  return Buffer.from(markdown, 'utf8')
}

async function blank(send: Send, id: string, code: string, input: SaveMethod) {
  const plan = await read(send, id, 1)
  expect(plan.method).toEqual({ kind: 'plan', code, snapshot: input.snapshot, experiments: input.experiments, groups: 2 })
  expect(plan.steps).toHaveLength(4)
  expect(plan.steps.every(step => step.state === 'planned' && !step.recordRefs.length)).toBe(true)
  expect(plan.graph?.map(row => row.dependsOn)).toEqual([[], [1], [], [3]])
  const process: unknown = (await send(flow(id) + '/process?version=1', 200)).json()
  expect(isProcessSnapshot(process)).toBe(true)
  expect(process).toMatchObject({ scope: 'workflow', distinctRunCount: 0, records: [] })
  expect(JSON.stringify([plan, process])).not.toMatch(privateText)
  return plan
}

// Clear only this synthetic space. Retain the issuing account and backup catalog.
async function empty(f: Fixture, keys: string[]) {
  for (const table of ['workflow_pins', 'workflow_versions', 'runs', 'template_versions', 'field_versions']) {
    await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [f.alpha.spaceId])
  }
  await clearSynthetic(f, keys)
}

test('K7 remaps exact method and experiment revisions while old and new plans stay unexecuted', async () => {
  const root = await realpath(await mkdtemp(join(dirname(cluster('test').blobs), 'workflow-method-')))
  const backupRoot = join(root, 'backup'), quotaBytes = 4194304
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
    journalRoot: join(root, 'journal'), quotaBytes }
  let fixture: Fixture | undefined
  try {
    for (const dir of [backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
    const f = fixture = await sourceFixture({ backupRoot, limits, quotaBytes, restore })
    const send = requests(f)
    const body = '私人执行 E-018 实测值 38.5'
    const run = (await send('/records', 201, {
      kind: 'experiment', execution: 'ended', confirmExecution: true, body,
    })).json<RecordReceipt>()
    const source = (await send('/workflows', 201, { question: '私人问题', steps: [
      { id: randomUUID(), order: 1, state: 'done', action: '私人步骤', output: body,
        recordRefs: [{ recordId: run.recordId, version: 1 }] },
    ] })).json<WorkflowReceipt>()
    const first = await experiment(send)
    const v1 = method(first.templateId, 1)
    const saved = (await send(flow(source.workflowId) + '/methods', 201, v1)).json<WorkflowReceipt>()
    const path = flow(saved.workflowId)
    const initial = await read(send, saved.workflowId, 1)
    const { code } = initial
    const md1 = await download(send, saved.workflowId, v1)
    const choice = { groups: 2, version: 1 }
    const old = (await send(path + '/plans', 201, choice)).json<WorkflowReceipt>()
    const original = await blank(send, old.workflowId, code, v1)
    const second = await experiment(send, first)
    const v2 = method(second.templateId, 2)
    const withPath = structuredClone(v2)
    withPath.snapshot.steps[0]!.action = '读取/mnt/instrument/raw/fid'
    const rejected = await send(path + '/methods', 400, withPath)
    expect(rejected.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect((await send(path, 200)).json()).toEqual(initial)
    const wrong = structuredClone(v2)
    wrong.snapshot.steps[0]!.fields[0]!.unit = '°C'
    await send(path + '/methods', 400, wrong)
    expect((await send(path + '/methods', 201, v2)).json()).toEqual({ workflowId: saved.workflowId, version: 2 })
    const md2 = await download(send, saved.workflowId, v2)
    expect(await download(send, saved.workflowId, v1)).toEqual(md1)
    expect(await blank(send, old.workflowId, code, v1)).toEqual(original)
    const keys = await f.owner.query<{ operation_id: string }>(
      'SELECT operation_id FROM operations WHERE space_id=$1', [f.alpha.spaceId])
    const job = (await send('/backups', 201, {})).json<BackupReady>()
    const bytes = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
    expect(digest(bytes)).toBe(job.sha256)
    await empty(f, keys.rows.map(row => row.operation_id))
    const probe = (await send('/restores/validate', 201, bytes)).json<RestoreValidated>()
    expect((await send('/workflows', 200)).json()).toEqual({ items: [] })
    expect((await send(templates, 200)).json()).toEqual({ items: [], next: null })
    const restored = (await send('/restores', 201, { validationId: probe.validationId, confirmEmpty: true }))
      .json<RestoreCompleted>()
    expect(restored).toMatchObject({ stage: 'verified', counts: probe.counts, remapped: probe.counts.objects })
    const { items } = (await send('/workflows', 200)).json<WorkflowList>()
    expect(items).toHaveLength(3)
    const methodId = items.find(row => row.code === code)!.workflowId
    const oldId = items.find(row => row.code === original.code)!.workflowId
    const sourceId = items.find(row => row.title === '私人问题')!.workflowId
    for (const row of items) expect([saved.workflowId, source.workflowId, old.workflowId]).not.toContain(row.workflowId)
    const catalog = (await send(templates, 200)).json<TemplatePage>()
    expect(catalog.items).toHaveLength(1)
    const templateId = catalog.items[0]!.templateId
    expect(templateId).not.toBe(first.templateId)
    await send(flow(methodId) + '/template?version=1', 404, undefined, f.beta)
    await send(flow(methodId) + '/plans', 404, choice, f.beta)
    const fieldIds = new Set<string>(), revisions = new Set<string>()
    for (const prior of [first, second]) {
      const { version, content } = prior
      const copy = (await send(templates + '/' + templateId + '?version=' + version, 200)).json<TemplateVersion>()
      expect(copy).toMatchObject({ templateId, version, content, pins: [{ key: 'bath', version }] })
      const { fieldId, fieldVersionId } = copy.pins[0]!
      expect(fieldId).not.toBe(prior.pins[0]!.fieldId)
      expect([first.pins[0]!.fieldVersionId, second.pins[0]!.fieldVersionId]).not.toContain(fieldVersionId)
      fieldIds.add(fieldId)
      revisions.add(fieldVersionId)
      expect((await send(fields + '/' + fieldId + '?version=' + version, 200)).json()).toEqual({
        fieldId, fieldVersionId, version, definition: content.modules[0]!.fields[0]!.definition,
      })
      expect(await download(send, methodId, method(templateId, version))).toEqual(version === 1 ? md1 : md2)
    }
    expect(fieldIds.size).toBe(1)
    expect(revisions.size).toBe(2)
    const pinned = method(templateId, 1)
    const imported = await blank(send, oldId, code, pinned)
    const created = (await send(flow(methodId) + '/plans', 201, choice)).json<WorkflowReceipt>()
    const fresh = await blank(send, created.workflowId, code, pinned)
    expect(fresh.workflowId).not.toBe(imported.workflowId)
    expect(new Set([...original.steps, ...imported.steps, ...fresh.steps].map(step => step.id)).size).toBe(12)
    expect((await send(flow(sourceId) + '/process?version=1', 200)).json()).toMatchObject({
      records: [{ body, version: 1 }], distinctRunCount: 1,
    })
    expect((await send('/records', 200)).json().distinctRunCount).toBe(1)
    await send('/backups', 201, {})
  } finally {
    try { if (fixture) await empty(fixture, []) } finally {
      try { await fixture?.close() } finally { await rm(root, { recursive: true }) }
    }
  }
})
