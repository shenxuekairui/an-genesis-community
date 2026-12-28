import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Check } from '@sinclair/typebox/value'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { Measurement, MeasurementPage } from '../../contracts/measurements.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import { backupReady, restoreCompleted, restoreValidated, type BackupReady } from '../../contracts/recovery.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import type { TemplatePage } from '../../contracts/template-catalog.ts'
import type { TemplateVersion } from '../../contracts/template-version.ts'
import type { WorkflowDetail, WorkflowList, WorkflowReceipt } from '../../contracts/workflows.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { readPendingExternal } from '../../server/src/recovery/restore-evidence.ts'
import { business, type Actor, type Fixture } from './batch-fixture.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const validate = '/restores/validate'
const templates = '/record-templates'
// Both authorized writers independently use the same local identifiers.
// File names, lengths and workflow step numbers also deliberately coincide.
const localFileId = randomUUID(), stepId = randomUUID(), restoreKey = randomUUID()
const lifetime = new AbortController()
let f: Fixture, root: string
let pending = Promise.resolve()

function phase(work: () => Promise<void>) {
  return () => {
    pending = pending.then(() => {
      lifetime.signal.throwIfAborted()
      return work()
    })
    return pending
  }
}

function account(actor: Actor) {
  const dataKeys: string[] = [], packageKeys: string[] = []
  const { spaceId } = actor
  async function send(path: string, status: number, payload?: object, key = randomUUID()) {
    lifetime.signal.throwIfAborted()
    const binary = Buffer.isBuffer(payload)
    const method = !payload ? 'GET' : binary && path !== validate ? 'PUT' :
      path.startsWith('/records/') ? 'PATCH' : 'POST'
    const write = payload && path !== '/search'
    if (write) {
      const keys = path === '/backups' || path.startsWith('/restores') ? packageKeys : dataKeys
      keys.push(key)
    }
    const reply = await f.app.inject({
      method, url: '/api/v1' + path, ...(payload && { payload }),
      headers: {
        origin: f.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
        ...(write && { 'idempotency-key': key }),
        ...(binary && { 'content-type': 'application/octet-stream', 'content-length': String(payload.length),
          ...(path === validate && { 'x-backup-sha256': digest(payload) }) }),
      },
    })
    expect(reply.statusCode, method + ' ' + path).toBe(status)
    expect(reply.headers['cache-control']).toBe('no-store')
    if (status === 404) expect(reply.json().error.code).toBe('NOT_FOUND')
    return reply
  }

  async function search(query: string, recordId?: string) {
    const result = (await send('/search', 200, { query, mode: 'smart', filters: {}, limit: 10 }))
      .json<{ items: { id: string }[], nextCursor: string | null }>()
    expect(result.nextCursor).toBeNull()
    expect(result.items.map(item => item.id)).toEqual(recordId ? [recordId] : [])
  }

  // Simulate loss only after checking this space's exact issuer grant. The
  // backup catalog, sessions and their authorization are never recreated.
  async function empty(job?: BackupReady) {
    if (job) {
      const grant = await f.owner.query(
        "SELECT 1 FROM private_backups WHERE current_database()='eln_test' AND space_id=$1 AND job_id=$2 AND bytes=$3 AND sha256=$4",
        [spaceId, job.jobId, job.bytes, job.sha256])
      expect(grant.rowCount).toBe(1)
    }
    for (const table of ['workflow_pins', 'workflow_versions', 'measurements', 'runs', 'template_versions', 'field_versions']) {
      await f.owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [spaceId])
    }
    await clearSynthetic({ owner: f.owner, root: f.root, alpha: actor }, dataKeys)
    if (job) return
    // Final teardown only, after both restores and the independent reads.
    const args = [spaceId, packageKeys]
    await f.owner.query('DELETE FROM restore_validations WHERE space_id=$1 AND package_id IN (' +
      'SELECT package_id FROM private_backups WHERE space_id=$1 AND operation_id=ANY($2::uuid[]))', args)
    await f.owner.query('DELETE FROM private_backups WHERE space_id=$1 AND operation_id=ANY($2::uuid[])', args)
    await f.owner.query('DELETE FROM operations WHERE space_id=$1 AND operation_id=ANY($2::uuid[])', args)
  }
  return { actor, send, search, empty }
}

type Account = ReturnType<typeof account>
let alpha: Account, beta: Account

beforeAll(phase(async () => {
  root = await mkdtemp(join(dirname(cluster('test').blobs), 'restore-pair-'))
  root = await realpath(root)
  const backupRoot = join(root, 'backup'), quotaBytes = 4194304
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
    journalRoot: join(root, 'journal'), quotaBytes }
  for (const dir of [backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
  f = await sourceFixture({ backupRoot, limits, quotaBytes, restore })
  expect((await f.owner.query("SELECT 1 WHERE current_database()='eln_test'")).rowCount).toBe(1)
  expect(f.alpha.spaceId).not.toBe(f.beta.spaceId)
  alpha = account(f.alpha)
  beta = account(f.beta)
}))

afterAll(async () => {
  lifetime.abort()
  await Promise.allSettled([pending])
  try {
    try { await alpha?.empty() } finally { await beta?.empty() }
  } finally {
    try { await f?.close() } finally { if (root) await rm(root, { recursive: true }) }
  }
})

async function backup(owner: Account, tag: string, word: string, raw: string) {
  const { send } = owner
  expect((await send('/session', 200)).json()).toMatchObject({ spaceId: owner.actor.spaceId, aiEnabled: false })
  const bytes = Buffer.from([0, 255, tag.charCodeAt(0), 2, 0])
  const file = { localFileId, name: 'sample.bin', mediaType: 'application/octet-stream',
    bytes: bytes.length, sha256: digest(bytes) }
  const source = (await send('/sources', 201, { kind: 'managed', files: [file] })).json<SourceReceipt>()
  const fileId = source.files[0]!.fileId
  await send('/sources/' + source.sourceId + '/files/' + fileId, 200, bytes)
  const external = { kind: 'external', locator: 'synthetic/' + tag + '/sample.bin',
    details: { checkedAt: '2026-06-01T12:00:00Z' } }
  const link = (await send('/sources', 201, external)).json<SourceReceipt>()
  const sourceRefs = [source, link].map(({ sourceId, version }) => ({ sourceId, version }))
  const original = '合成初稿 ' + tag, body = '校订后 ' + word
  const first = (await send('/records', 201, {
    kind: 'experiment', execution: 'ended', confirmExecution: true, body: original, sourceRefs,
  })).json<RecordReceipt>()
  expect(first.runId).toBeTruthy()
  const readings = [{ label: '读数', status: 'quantified', raw, unit: 'mV' }]
  const measured = (await send('/measurements', 201, { label: '初测', record: first, readings,
    assets: [{ role: 'original', ...sourceRefs[0]! }] })).json<Measurement>()
  const step = { id: stepId, order: 1, state: 'done', action: '归档 ' + tag,
    recordRefs: [{ recordId: first.recordId, version: 1 }] }
  const flow = (await send('/workflows', 201, { question: '核对旧版 ' + tag, steps: [step] })).json<WorkflowReceipt>()
  const current = (await send('/records/' + first.recordId, 200, {
    baseVersion: 1, changes: { body }, reason: '校对正文',
  })).json<RecordReceipt>()
  await send('/sources/' + source.sourceId + '/versions', 201, { baseVersion: 1, change: { kind: 'note', note: tag } })
  const definition = { label: '温度', meaning: '温度', subject: '合成浴槽 ' + tag, method: '探头', role: 'planned',
    timepoint: '开始前', input: { kind: 'quantity', unit: '°C' } }
  const field = (await send('/field-definitions', 201, { definition })).json<FieldVersion>()
  const content = { key: 'temperature', title: '条件 ' + tag, modules: [{ key: 'setup', label: '条件', hidden: false,
    fields: [{ key: 'bath', definition, hidden: false, compare: true, archivePrompt: false }] }] }
  const pins = [{ key: 'bath', fieldId: field.fieldId, fieldVersionId: field.fieldVersionId, version: 1 }]
  const template = (await send(templates, 201, { action: 'create', content, pins })).json<TemplateVersion>()
  await owner.search(word, first.recordId)
  const job: unknown = (await send('/backups', 201, {})).json()
  if (!Check(backupReady, job)) throw new Error('Invalid backup receipt')
  const archive = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
  expect(archive.length).toBe(job.bytes)
  expect(digest(archive)).toBe(job.sha256)
  const ids = [source.sourceId, link.sourceId, fileId, localFileId, first.recordId, first.revisionId,
    current.revisionId, first.runId!, measured.measurementId, flow.workflowId, stepId,
    field.fieldId, field.fieldVersionId, template.templateId]
  return { owner, tag, word, original, body, step, readings, file, bytes, external, content, definition, ids, job, archive }
}

type Copy = Awaited<ReturnType<typeof backup>>

async function preflight(copy: Copy, other: Account) {
  const { owner: { send, search }, job, archive, word } = copy
  await other.send('/backups/' + job.jobId + '/download', 404)
  await other.send(validate, 404, archive)
  await search(word)
  const ticket: unknown = (await send(validate, 201, archive)).json()
  if (!Check(restoreValidated, ticket)) throw new Error('Invalid restore preflight')
  // 3 source versions (6 links), 2 record revisions (10), measurement (4),
  // workflow (2), field and template (3). File mappings count separately.
  expect(ticket).toMatchObject({ targetSpaceEmpty: true, targetExistingCount: 0, packageBytes: job.bytes,
    externalCount: 1, warnings: ['EXTERNAL_FILES_NEED_REVIEW'],
    counts: { objects: 11, versions: 13, links: 25, files: 1, external: 1 } })
  expect((await send('/records', 200)).json().items).toEqual([])
  const command = { validationId: ticket.validationId, confirmEmpty: true }
  await other.send('/restores', 404, command)
  return async () => {
    const saved: unknown = (await send('/restores', 201, command, restoreKey)).json()
    if (!Check(restoreCompleted, saved)) throw new Error('Invalid restore receipt')
    expect(saved).toMatchObject({ counts: ticket.counts, verifiedFiles: 1, externalToCheck: 1, remapped: 12 })
    expect((await send('/restores', 201, command, restoreKey)).json()).toEqual(saved)
    return saved.jobId
  }
}

async function verify(copy: Copy, other: Account) {
  const { owner: { actor, send, search }, word, body, original, tag } = copy
  const page = (await send('/records', 200)).json<{ items: RecordDetail[], distinctRunCount: number }>()
  expect(page.distinctRunCount).toBe(1)
  expect(page.items).toHaveLength(1)
  const head = page.items[0]!
  const { recordId, runId, sourceRefs } = head
  expect(head).toMatchObject({ body, version: 2, execution: 'ended', runId: expect.any(String) })
  expect(sourceRefs.map(p => p.version)).toEqual([1, 1])
  await search(word, recordId)
  await other.search(word)
  const path = '/records/' + recordId
  const history = (await send(path + '/revisions', 200)).json<{ items: { snapshot: RecordDetail }[] }>()
  expect(history.items.map(row => row.snapshot.body)).toEqual([original, body])
  const first = history.items[0]!.snapshot
  expect(first).toMatchObject({ recordId, version: 1, runId, sourceRefs })
  expect(history.items[1]!.snapshot).toEqual(head)

  const managed = '/sources/' + sourceRefs[0]!.sourceId
  const fixed = (await send(managed + '?version=1', 200)).json<SourceDetail>()
  const slot = fixed.files[0]!
  expect(fixed).toMatchObject({ version: 1, note: null, files: [{ state: 'verified' }],
    source: { kind: 'managed', files: [{ ...copy.file, localFileId: slot.localFileId }] } })
  expect((await send(managed, 200)).json()).toMatchObject({ version: 2, parentVersion: 1, note: tag, files: fixed.files })
  const download = '/files/' + slot.fileId + '/content'
  const bytes = (await send(download, 200)).rawPayload
  expect(digest(bytes)).toBe(copy.file.sha256)
  expect(bytes).toEqual(copy.bytes)
  const external = '/sources/' + sourceRefs[1]!.sourceId
  expect((await send(external, 200)).json().source).toEqual(copy.external)
  expect(await business(f, actor, ({ db }) => readPendingExternal(db))).toEqual([sourceRefs[1]])

  const measurements = (await send(path + '/measurements', 200)).json<MeasurementPage>()
  expect(measurements.next).toBeNull()
  expect(measurements.items).toHaveLength(1)
  const { measurementId } = measurements.items[0]!
  expect(measurements.items[0]).toEqual({ measurementId, label: '初测', readings: copy.readings,
    assets: [{ role: 'original', ...sourceRefs[0]! }], record: { recordId, runId, version: 1, revisionId: first.revisionId } })
  const flows = (await send('/workflows', 200)).json<WorkflowList>()
  expect(flows.items).toHaveLength(1)
  const flow = '/workflows/' + flows.items[0]!.workflowId
  const detail = (await send(flow, 200)).json<WorkflowDetail>()
  const id = detail.steps[0]!.id
  expect(detail.steps).toEqual([{ ...copy.step, id, recordRefs: [{ recordId, version: 1 }] }])
  expect((await send(flow + '/process?version=1', 200)).json()).toMatchObject({
    distinctRunCount: 1, records: [{ body: original, version: 1 }],
  })
  const catalog = (await send(templates, 200)).json<TemplatePage>()
  expect(catalog.items).toHaveLength(1)
  const template = templates + '/' + catalog.items[0]!.templateId
  const layout = (await send(template + '?version=1', 200)).json<TemplateVersion>()
  const { fieldId, fieldVersionId } = layout.pins[0]!
  expect(layout).toEqual({ templateId: catalog.items[0]!.templateId, version: 1, removed: false,
    content: copy.content, pins: [{ key: 'bath', fieldId, fieldVersionId, version: 1 }] })
  const field = '/field-definitions/' + fieldId + '?version=1'
  expect((await send(field, 200)).json()).toEqual({ fieldId, fieldVersionId, version: 1, definition: copy.definition })
  for (const url of [path, path + '/revisions', managed, external, download,
    '/measurements/' + measurementId, flow, template + '?version=1', field]) {
    await other.send(url, 404)
  }
  return [fixed.sourceId, sourceRefs[1]!.sourceId, slot.fileId, slot.localFileId, recordId, first.revisionId,
    head.revisionId, runId!, measurementId, detail.workflowId, id, fieldId, fieldVersionId, layout.templateId]
}

test('AC31 两个账号分别恢复自己的私有备份，重映射同号步骤和文件，原件、查询与固定版关系不串号', phase(async () => {
  const a = await backup(alpha, 'A', '云杉松针', '0.00')
  const b = await backup(beta, 'B', '翠羽青鸟', '2.50')
  expect(a.job.sha256).not.toBe(b.job.sha256)
  await alpha.empty(a.job)
  await beta.empty(b.job)
  const restoreA = await preflight(a, beta)
  const restoreB = await preflight(b, alpha)
  const jobA = await restoreA()
  await beta.search(a.word)
  await beta.search(b.word)
  expect(await restoreB()).not.toBe(jobA)
  const ids = [...await verify(a, beta), ...await verify(b, alpha)]
  expect(new Set(ids).size).toBe(a.ids.length + b.ids.length)
  for (const id of ids) {
    expect(id).toBeTruthy()
    expect(a.ids).not.toContain(id)
    expect(b.ids).not.toContain(id)
  }
}))
