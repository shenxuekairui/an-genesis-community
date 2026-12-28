import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { BindingDetail } from '../../contracts/record-bindings.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { BackupReady, RestoreCompleted, RestoreValidated } from '../../contracts/recovery.ts'
import type { TemplatePage } from '../../contracts/template-catalog.ts'
import type { TemplateVersion } from '../../contracts/template-version.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

const fieldPath = '/field-definitions'
const templatePath = '/record-templates'
const records = '/records'
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const locator = { kind: 'text', start: 1, end: 4 }
type Fixture = Awaited<ReturnType<typeof sourceFixture>>

function transport({ app, origin, alpha }: Fixture) {
  return async (url: string, status: number, payload?: object, key = randomUUID(), actor = alpha) => {
    lifetime.signal.throwIfAborted()
    const method = !payload ? 'GET' : url.startsWith(records + '/') ? 'PATCH' : 'POST'
    const reply = await app.inject({
      method, url: '/api/v1' + url, headers: {
        origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, ...(payload && { 'idempotency-key': key }),
        ...(Buffer.isBuffer(payload) && {
          'content-type': 'application/octet-stream', 'content-length': String(payload.length),
          'x-backup-sha256': digest(payload),
        }),
      }, ...(payload && { payload }),
    })
    expect(reply.statusCode, method + ' ' + url).toBe(status)
    expect(reply.headers['cache-control']).toBe('no-store')
    return reply
  }
}

function layout({ fieldId, fieldVersionId, version, definition }: FieldVersion) {
  const key = 'temp'
  return {
    content: { key: 'conditions', title: '模拟条件', modules: [{
      key: 'setup', label: '准备', hidden: false,
      fields: [{ key, definition, hidden: false, compare: true, archivePrompt: true }],
    }] },
    pins: [{ key, fieldId, fieldVersionId, version }],
  }
}

function bindings(templateId: string, definitions: FieldVersion[], sourceId: string, recordId: string,
  raw: string, literal = sourceId) {
  const related = { kind: 'record', id: recordId, version: 1 }
  const source = { kind: 'source', id: sourceId, version: 1 }
  const values = [
    { kind: 'quantity', raw, unit: '°C' },
    { kind: 'reference', raw: related },
    { kind: 'table', rows: [[
      { key: 'trace', value: { kind: 'reference', raw: source } },
      // An identical string in a text cell must not be rewritten as a reference.
      { key: 'literal', value: { kind: 'text', raw: literal } },
    ]] },
  ]
  return {
    template: { templateId, version: 1 },
    fields: definitions.map(({ fieldVersionId, definition }, i) => ({
      fieldVersionId, entry: { fieldVersionId, role: definition.role, status: 'confirmed', disputed: false,
        value: values[i], evidence: [{ sourceId, version: 1, locator }], ...(i === 1 && { subjectRef: source }) },
    })),
  }
}

async function seed(send: ReturnType<typeof transport>, keys: string[]) {
  async function write(path: string, payload: object) {
    const key = randomUUID()
    keys.push(key)
    return send(path, path.startsWith(records + '/') ? 200 : 201, payload, key)
  }
  const related = (await write(records, { kind: 'note', body: '合成参照' })).json<RecordReceipt>()
  const text = '合成来源片段'
  const { sourceId } = (await write('/sources', { kind: 'text', text })).json<SourceReceipt>()
  const common = { subject: '合成对象', method: '合成方法' }
  const definition = { ...common, label: '温度', meaning: '温度', role: 'planned', input: { kind: 'quantity', unit: '°C' } }
  const temperature = (await write(fieldPath, { definition })).json<FieldVersion>()
  const ref = (await write(fieldPath, { definition: { ...common, label: '对照', meaning: '对照', role: 'actual',
    input: { kind: 'reference' } } })).json<FieldVersion>()
  const grid = (await write(fieldPath, { definition: { ...common, label: '来源', meaning: '来源', role: 'observation',
    input: { kind: 'table', columns: [
      { key: 'trace', label: '条目', input: { kind: 'reference' } },
      { key: 'literal', label: '原文', input: { kind: 'text' } },
    ] } } })).json<FieldVersion>()
  const definitions = [temperature, ref, grid]
  const { templateId } = (await write(templatePath, { action: 'create', ...layout(temperature) })).json<TemplateVersion>()
  const record = { kind: 'experiment', body: '合成原文', sourceRefs: [{ sourceId, version: 1, locator }],
    relatedIds: [related.recordId] }
  const bind = (raw: string) => bindings(templateId, definitions, sourceId, related.recordId, raw)
  const first = (await write(records, { record, bindings: bind('0.00') })).json<RecordReceipt>()
  const path = records + '/' + first.recordId
  const second = (await write(path, { baseVersion: 1, reason: '更正精度', bindings: bind('−0.00100') })).json<RecordReceipt>()
  const next = (await write(fieldPath, { fieldId: temperature.fieldId, baseVersion: 1,
    definition: { ...definition, input: { kind: 'quantity', unit: 'K' } } })).json<FieldVersion>()
  await write(templatePath, { action: 'revise', templateId, baseVersion: 1, ...layout(next) })
  await write(templatePath, { action: 'remove', templateId, baseVersion: 2 })
  // A body-only edit must inherit the historical layout even after removal.
  const third = (await write(path, { baseVersion: 2, reason: '补正文', changes: { body: '合成新正文' } })).json<RecordReceipt>()
  for (const revision of [first, second, third]) {
    expect((await send(path + '/fields?version=' + revision.version, 200)).json()).toEqual({
      ...revision, definitions, bindings: bind(revision.version === 1 ? '0.00' : '−0.00100'),
    })
  }
  return { first, second, third, related, sourceId, text, templateId, definitions }
}

// Each phase returns its own promise to Vitest. If a timeout wins the race,
// stop issuing requests and drain the outstanding phase before touching its data.
const lifetime = new AbortController()
let pending = Promise.resolve()
function phase(run: () => Promise<void>) {
  return () => {
    pending = pending.then(() => {
      lifetime.signal.throwIfAborted()
      return run()
    })
    return pending
  }
}

let root: string
let fixture: Fixture
let send: ReturnType<typeof transport>
let old: Awaited<ReturnType<typeof seed>>
let bytes: Buffer
const dataKeys: string[] = []
const attempt = randomUUID()
const validationKey = randomUUID()
const restoreKey = randomUUID()

async function clear(f: Fixture, keys: string[]) {
  const space = [f.alpha.spaceId]
  await f.owner.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=$1 AND field_bindings IS NOT NULL', space)
  await f.owner.query('DELETE FROM template_versions WHERE space_id=$1', space)
  await f.owner.query('DELETE FROM field_versions WHERE space_id=$1', space)
  await clearSynthetic(f, keys)
}

async function setup() {
  const local = cluster('test')
  root = await mkdtemp(join(dirname(local.blobs), 'record-bindings-restore-'))
  root = await realpath(root)
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
  const quotaBytes = 4194304
  const backupRoot = join(root, 'backup')
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
    journalRoot: join(root, 'journal'), quotaBytes }
  for (const dir of [backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
  lifetime.signal.throwIfAborted()
  fixture = await sourceFixture({ backupRoot, limits, quotaBytes, restore })
  send = transport(fixture)
}

// Retain the keys even if an assertion interrupts seed. Rollback of 016
// must fail atomically, leaving all later migrations in place for the backup.
async function prepareHistory() {
  old = await seed(send, dataKeys)
  lifetime.signal.throwIfAborted()
  await expect(migrate(cluster('test'), 15)).rejects.toThrow('Cannot roll back nonempty record bindings')
}

async function prepareBackup() {
  // Damage only the synthetic revision. Both a missing group and a valid
  // but different decimal must be detected against the local receipt.
  const spaceId = fixture.alpha.spaceId
  for (const revision of [old.first, old.second, old.third]) {
    const where = [spaceId, revision.revisionId]
    const { rows: [saved] } = await fixture.owner.query(
      'SELECT field_bindings AS data FROM revisions WHERE space_id=$1 AND id=$2', where)
    const changed = structuredClone(saved.data)
    changed.fields[0].entry.value.raw = '1.00'
    const replace = (value: object | null) => fixture.owner.query(
      'UPDATE revisions SET field_bindings=$3 WHERE space_id=$1 AND id=$2', [...where, value])
    for (const value of [null, changed]) {
      lifetime.signal.throwIfAborted()
      try {
        await replace(value)
        const rejected = await send('/backups', 503, {}, attempt)
        expect(rejected.json().error.code).toBe('TEMPORARY_FAILURE')
        expect(rejected.body).not.toContain(old.first.recordId)
      } finally { await replace(saved.data) }
    }
  }
  const job = (await send('/backups', 201, {}, attempt)).json<BackupReady>()
  bytes = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
  expect(digest(bytes)).toBe(job.sha256)
  await send('/restores/validate', 404, bytes, randomUUID(), fixture.beta)
}

// Keep the issuing catalog through validation and replay. No new fixture,
// operation or second package may stand in for the repaired history.
async function recover() {
  const { beta } = fixture
  await clear(fixture, dataKeys)
  const probe = (await send('/restores/validate', 201, bytes, validationKey)).json<RestoreValidated>()
  expect((await send(records, 200)).json().items).toEqual([])
  const command = { validationId: probe.validationId, confirmEmpty: true }
  const receipt = (await send('/restores', 201, command, restoreKey)).json<RestoreCompleted>()
  expect(receipt).toMatchObject({ counts: probe.counts, stage: 'verified' })
  expect((await send('/restores', 201, command, restoreKey)).json()).toEqual(receipt)

  const { items } = (await send(records, 200)).json<{ items: RecordDetail[] }>()
  expect(items).toHaveLength(2)
  const record = items.find(row => row.body === '合成新正文')!
  const related = items.find(row => row.body === '合成参照')!
  expect(record.relatedIds).toEqual([related.recordId])
  expect(record.recordId).not.toBe(old.first.recordId)
  expect(related.recordId).not.toBe(old.related.recordId)
  expect(record.sourceRefs).toEqual([{ sourceId: expect.any(String), version: 1, locator }])
  const { sourceId } = record.sourceRefs[0]!
  expect(sourceId).not.toBe(old.sourceId)
  expect((await send('/sources/' + sourceId, 200)).json().source.text).toBe(old.text)
  const path = records + '/' + record.recordId
  await send(records + '/' + old.first.recordId + '/fields', 404)
  await send(path + '/fields', 404, undefined, randomUUID(), beta)
  await send(path + '/fields?version=1', 404, undefined, randomUUID(), beta)
  const page = (await send(templatePath + '?includeRemoved=true', 200)).json<TemplatePage>()
  expect(page.items).toEqual([expect.objectContaining({ version: 3, removed: true })])
  const { templateId } = page.items[0]!
  expect(templateId).not.toBe(old.templateId)
  const template = (await send(templatePath + '/' + templateId + '?version=1', 200)).json<TemplateVersion>()
  const history = (await send(path + '/revisions', 200)).json<{ items: { snapshot: RecordDetail }[] }>().items
  expect(history.map(row => row.snapshot.version)).toEqual([1, 2, 3])
  const current = (await send(path + '/fields', 200)).json<BindingDetail>()
  const { definitions } = current
  expect(definitions.map(d => d.definition)).toEqual(old.definitions.map(d => d.definition))
  for (const field of definitions) {
    expect(old.definitions.map(d => d.fieldId)).not.toContain(field.fieldId)
    expect(old.definitions.map(d => d.fieldVersionId)).not.toContain(field.fieldVersionId)
    expect(field.version).toBe(1)
    expect((await send(fieldPath + '/' + field.fieldId + '?version=1', 200)).json()).toEqual(field)
  }
  expect(template).toEqual({ templateId, version: 1, removed: false, ...layout(definitions[0]!) })
  expect((await send(fieldPath + '/' + definitions[0]!.fieldId, 200)).json().definition.input.unit).toBe('K')
  for (const { snapshot: { version, revisionId, recordId } } of history) {
    expect([old.first.revisionId, old.second.revisionId, old.third.revisionId]).not.toContain(revisionId)
    const expected = { recordId, revisionId, version, definitions,
      bindings: bindings(templateId, definitions, sourceId, related.recordId,
        version === 1 ? '0.00' : '−0.00100', old.sourceId) }
    expect((await send(path + '/fields?version=' + version, 200)).json()).toEqual(expected)
    if (version === 3) expect(current).toEqual(expected)
  }
}

beforeAll(phase(setup))
beforeAll(phase(prepareHistory))
beforeAll(phase(prepareBackup))

test('private recovery reconnects historical bindings to exact template, record and source versions',
  phase(recover))

afterAll(async () => {
  lifetime.abort()
  // Vitest already owns the original rejection. This barrier also covers
  // restoration of the damaged revision in prepareBackup's finally block.
  await Promise.allSettled([pending])
  try {
    if (fixture) {
      await clear(fixture, dataKeys)
      const space = fixture.alpha.spaceId
      await fixture.owner.query(`DELETE FROM restore_validations WHERE space_id=$1 AND package_id IN (
        SELECT package_id FROM private_backups WHERE space_id=$1 AND operation_id=$2)`, [space, attempt])
      await fixture.owner.query('DELETE FROM private_backups WHERE space_id=$1 AND operation_id=$2', [space, attempt])
      await fixture.owner.query('DELETE FROM operations WHERE space_id=$1 AND operation_id=ANY($2::uuid[])',
        [space, [attempt, validationKey, restoreKey]])
    }
  } finally {
    try { await fixture?.close() } finally { if (root) await rm(root, { recursive: true }) }
  }
})
