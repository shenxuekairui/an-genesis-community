import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import {
  isExecutePlansReceipt, type ExecutePlansReceipt, type ExecutePlansRequest,
} from '../../contracts/execute-plans.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { BindingDetail } from '../../contracts/record-bindings.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { BackupReady, RestoreCompleted, RestoreValidated } from '../../contracts/recovery.ts'
import type { TemplateVersion } from '../../contracts/template-version.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Actor = Fixture['alpha']
type Pin = ExecutePlansRequest['plans'][number]
const endpoint = '/batches/execute-plans'
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
let f: Fixture
let root: string

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(dirname(cluster('test').blobs), 'execute-plans-')))
  const backupRoot = join(root, 'backup')
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 65536 }
  const quotaBytes = 4194304
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
    journalRoot: join(root, 'journal'), quotaBytes }
  for (const dir of [backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
  f = await sourceFixture({ backupRoot, limits, quotaBytes, restore })
})

// Only the synthetic account's data is cleared. Retain the issuing host's backup catalog.
async function empty(keys: string[]) {
  const space = [f.alpha.spaceId]
  await f.owner.query('DELETE FROM trash_entries WHERE space_id=$1', space)
  await f.owner.query('DELETE FROM runs WHERE space_id=$1', space)
  await f.owner.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=$1 AND field_bindings IS NOT NULL', space)
  await f.owner.query('DELETE FROM template_versions WHERE space_id=$1', space)
  await f.owner.query('DELETE FROM field_versions WHERE space_id=$1', space)
  await clearSynthetic(f, keys)
}

afterAll(async () => {
  try { if (f) await empty([]) } finally {
    try { await f?.close() } finally { if (root) await rm(root, { recursive: true }) }
  }
})

async function send(path: string, status: number | number[], payload?: object, options: {
  key?: string | null, actor?: Actor | null, code?: string
} = {}) {
  const { actor = f.alpha, key = randomUUID(), code } = options
  const method = !payload ? 'GET' : path.startsWith('/records/') ? 'PATCH'
    : Buffer.isBuffer(payload) && path.startsWith('/sources/') ? 'PUT' : 'POST'
  const reply = await f.app.inject({
    method, url: '/api/v1' + path, ...(payload && { payload }),
    headers: { origin: f.origin, ...(actor && { cookie: actor.cookie, 'x-csrf-token': actor.csrf }),
      ...(payload && key && { 'idempotency-key': key }),
      ...(Buffer.isBuffer(payload) && { 'content-type': 'application/octet-stream',
        'content-length': String(payload.length), ...(method === 'POST' && { 'x-backup-sha256': digest(payload) }) }) },
  })
  expect(Array.isArray(status) ? status : [status], method + ' ' + path).toContain(reply.statusCode)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (code) expect(reply.json()).toMatchObject({ error: { code } })
  return reply
}

function pin({ recordId, version, revisionId }: RecordReceipt): Pin {
  return { recordId, version, revisionId }
}

async function plan(body: string, actor = f.alpha) {
  return (await send('/records', 201, { kind: 'plan', execution: 'planned', body }, { actor })).json<Pin>()
}

function execute(plans: Pin[], state: ExecutePlansRequest['state'] = 'ended'): ExecutePlansRequest {
  return { plans, state, confirmedRecordIds: plans.map(p => p.recordId) }
}

const path = (p: Pin) => '/records/' + p.recordId
const detail = async (p: Pin, actor = f.alpha) => (await send(path(p), 200, undefined, { actor })).json<RecordDetail>()
const history = async (p: Pin) => (await send(path(p) + '/revisions', 200)).json<{ items: { snapshot: RecordDetail }[] }>()
async function totals(actor = f.alpha) {
  const page = (await send('/records?limit=100', 200, undefined, { actor }))
    .json<{ items: RecordDetail[], distinctRunCount: number }>()
  return { records: page.items.length, runs: page.distinctRunCount }
}

async function executeOnce(input: ExecutePlansRequest, key: string = randomUUID()) {
  const saved = (await send(endpoint, 201, input, { key })).json<ExecutePlansReceipt>()
  expect(isExecutePlansReceipt(saved, input)).toBe(true)
  expect(saved).toEqual({ state: input.state, addedRuns: input.plans.length,
    rows: input.plans.map(p => ({ recordId: p.recordId, version: p.version + 1,
      revisionId: expect.any(String), runId: expect.any(String) })) })
  expect(new Set(saved.rows.map(row => row.runId)).size).toBe(input.plans.length)
  return saved
}

async function restoreExecutedPlans(command: ExecutePlansRequest, key: string, originals: RecordDetail[],
  saved: ExecutePlansReceipt, field: FieldVersion) {
  const { rows } = await f.owner.query<{ operation_id: string }>(
    'SELECT operation_id FROM operations WHERE space_id=$1', [f.alpha.spaceId])
  const job = (await send('/backups', 201, {})).json<BackupReady>()
  const bytes = (await send('/backups/' + job.jobId + '/download', 200)).rawPayload
  expect(digest(bytes)).toBe(job.sha256)
  await empty(rows.map(row => row.operation_id))
  const probe = (await send('/restores/validate', 201, bytes)).json<RestoreValidated>()
  expect(await totals()).toEqual({ records: 0, runs: 0 })
  const restored = (await send('/restores', 201, { validationId: probe.validationId, confirmEmpty: true }))
    .json<RestoreCompleted>()
  expect(restored).toMatchObject({ stage: 'verified', counts: probe.counts })
  const { items } = (await send('/records?limit=100', 200)).json<{ items: RecordDetail[] }>()
  const heads = originals.map(old => items.find(p => p.body === old.body)!)
  expect(new Set(heads.map(row => row.runId)).size).toBe(2)
  for (const [i, head] of heads.entries()) {
    const old = originals[i]!
    expect(head).toMatchObject({ kind: 'plan', version: old.version + 1, execution: 'ended', runId: expect.any(String) })
    expect(head.recordId).not.toBe(old.recordId)
    expect(head.runId).not.toBe(saved.rows[i]!.runId)
    expect(head.revisionId).not.toBe(saved.rows[i]!.revisionId)
    const revisions = (await history(head)).items
    expect(revisions).toHaveLength(head.version)
    const prior = revisions.at(-2)!.snapshot
    expect(prior).toMatchObject({ recordId: head.recordId, version: old.version, execution: 'planned', body: old.body })
    expect(prior).not.toHaveProperty('runId')
    expect(revisions.at(-1)!.snapshot).toEqual(head)
  }
  const bound = heads[1]!
  const fields = path(bound) + '/fields'
  const originalFields = (await send(fields + '?version=1', 200)).json<BindingDetail>()
  const currentFields = (await send(fields, 200)).json<BindingDetail>()
  expect(currentFields).toEqual({ ...originalFields, ...pin(bound) })
  const mapped = currentFields.definitions[0]!
  expect(mapped.definition).toEqual(field.definition)
  expect(mapped.fieldVersionId).not.toBe(field.fieldVersionId)
  expect(bound.sourceRefs[0]!.sourceId).not.toBe(originals[1]!.sourceRefs[0]!.sourceId)
  expect(currentFields.bindings).toMatchObject({
    template: { version: 1 }, fields: [{ fieldVersionId: mapped.fieldVersionId, entry: {
      role: 'planned', value: { raw: '0.00', unit: '°C' }, evidence: bound.sourceRefs,
    } }],
  })
  const counts = await totals()
  await send(endpoint, 409, command, { key, code: 'STALE_PREVIEW' })
  expect(await totals()).toEqual(counts)
  await send('/backups', 201, {})
}

test('executes reviewed versions once and preserves the original plans, bindings and sources through K7', async () => {
  const input = { kind: 'quantity', unit: '°C' }
  const field = (await send('/field-definitions', 201, { definition: {
    label: '温度', meaning: '合成目标温度', subject: '合成对象', method: '合成方法', role: 'planned', input,
  } })).json<FieldVersion>()
  const { fieldId, fieldVersionId, definition, version } = field
  const { templateId } = (await send('/record-templates', 201, {
    action: 'create', content: { key: 'synthetic', title: '合成条件', modules: [{
      key: 'conditions', label: '条件', hidden: false,
      fields: [{ key: 'target', definition, hidden: false, archivePrompt: true, compare: true }],
    }] }, pins: [{ key: 'target', fieldId, fieldVersionId, version }],
  })).json<TemplateVersion>()
  const source = (await send('/sources', 201, { kind: 'text', text: '合成计划来源' })).json<SourceReceipt>()
  const sourceRefs = [{ sourceId: source.sourceId, version: 1 }]
  const bindings = { template: { templateId, version: 1 }, fields: [{ fieldVersionId, entry: {
    fieldVersionId, role: 'planned', disputed: false, status: 'confirmed', evidence: sourceRefs,
    value: { ...input, raw: '0.00' },
  } }] }
  const bound = (await send('/records', 201, {
    record: { kind: 'plan', execution: 'planned', body: '合成温度计划', sourceRefs,
      occurred: { precision: 'day', localDate: '2026-12-20' }, sections: { purpose: '合成目的', plan: '合成方案' } },
    bindings,
  })).json<Pin>()
  await send('/field-definitions', 201, { fieldId, baseVersion: 1,
    definition: { ...definition, input: { ...input, unit: 'K' } } })
  const other = await plan('待复核方案')
  const revised = (await send(path(other), 200, { baseVersion: 1, changes: { body: '已复核方案' } })).json<Pin>()
  const before = await totals()
  const command = execute([revised, bound])
  command.confirmedRecordIds.reverse()
  const originals = await Promise.all(command.plans.map(p => detail(p)))
  const key = randomUUID()
  const [saved, replay] = await Promise.all([executeOnce(command, key), executeOnce(command, key)])
  expect(replay).toEqual(saved)
  for (const [i, row] of saved.rows.entries()) {
    const old = originals[i]!
    const current = await detail(row)
    expect(row.revisionId).not.toBe(old.revisionId)
    expect(current).toEqual({ ...old, ...row, execution: 'ended', modifiedAt: expect.any(String) })
    const { items } = await history(row)
    expect(items).toHaveLength(old.version + 1)
    expect(items.at(-2)!.snapshot).toEqual(old)
    expect(items.at(-1)!.snapshot).toEqual(current)
  }
  const fields = path(bound) + '/fields'
  expect((await send(fields + '?version=1', 200)).json()).toEqual({ ...bound, bindings, definitions: [field] })
  expect((await send(fields, 200)).json()).toEqual({ ...pin(saved.rows[1]!), bindings, definitions: [field] })
  await send(endpoint, 409, command, { actor: f.beta, key, code: 'STALE_PREVIEW' })
  await send(endpoint, 409, { ...command, state: 'running' }, { key, code: 'OPERATION_REUSED' })
  await send(endpoint, 409, command, { code: 'STALE_PREVIEW' })
  await send(endpoint, 409, execute(saved.rows.map(pin)), { code: 'STALE_PREVIEW' })
  expect(await executeOnce(command, key)).toEqual(saved)
  expect(await totals()).toEqual({ records: before.records, runs: before.runs + 2 })
  await restoreExecutedPlans(command, key, originals, saved, field)
})

test('requires an authenticated write and exactly one confirmation per distinct plan, up to twenty', async () => {
  const rows: Pin[] = []
  for (let i = 0; i < 20; i++) rows.push(await plan('合成上限计划' + i))
  const one = rows[0]!, two = rows[1]!
  const valid = execute([one, two])
  const before = await totals()
  await send(endpoint, 401, valid, { actor: null, code: 'SESSION_EXPIRED' })
  await send(endpoint, 403, valid, { actor: { ...f.alpha, csrf: f.beta.csrf }, code: 'FORBIDDEN' })
  await send(endpoint, 400, valid, { key: null, code: 'INVALID_INPUT' })
  for (const invalid of [
    execute([]), execute([...rows, { recordId: randomUUID(), revisionId: randomUUID(), version: 1 }]),
    { ...valid, state: 'planned' }, { ...valid, plans: [one, { ...two, revisionId: 'invalid' }] },
    { ...valid, plans: [one, { ...two, version: 0 }] }, { ...valid, plans: [one, one] },
    { plans: [one, two], state: 'ended' }, { ...valid, confirmedRecordIds: [one.recordId] },
    { ...valid, confirmedRecordIds: [one.recordId, one.recordId] },
    { ...valid, confirmedRecordIds: [one.recordId, randomUUID()] },
    { ...valid, confirmedRecordIds: [...valid.confirmedRecordIds, randomUUID()] },
  ]) await send(endpoint, 400, invalid, { code: 'INVALID_INPUT' })
  expect(await totals()).toEqual(before)
  await executeOnce(execute(rows, 'running'))
  expect(await totals()).toEqual({ records: before.records, runs: before.runs + 20 })
  for (const p of [one, rows.at(-1)!]) expect(await detail(p)).toMatchObject({ version: 2, execution: 'running' })
})

test('one invalid target rejects the entire selection without modifying a preceding valid plan', async () => {
  const first = await plan('合成正常计划')
  const old = await plan('合成已修订计划')
  const revised = (await send(path(old), 200, { baseVersion: 1, changes: { body: '新版' } })).json<Pin>()
  const foreign = await plan('合成乙计划', f.beta)
  const experiment = (await send('/records', 201, {
    kind: 'experiment', execution: 'planned', body: '合成非计划记录',
  })).json<Pin>()
  const started = await plan('已开始的计划')
  const current = (await send(path(started), 200, { baseVersion: 1,
    changes: { execution: 'running', confirmExecution: true } })).json<RecordReceipt>()
  const hidden = await plan('合成待恢复计划')
  const preview = (await send('/trash/preview', 200, { kind: 'record', id: hidden.recordId, version: 1 })).json()
  await send('/trash', 201, { preview, confirm: true })
  const before = await totals(), otherBefore = await totals(f.beta)
  const original = await history(first), other = await detail(foreign, f.beta)
  for (const bad of [
    old, { ...revised, revisionId: old.revisionId }, experiment, pin(current), hidden, foreign,
  ]) {
    await send(endpoint, 409, execute([first, bad]), { code: 'STALE_PREVIEW' })
    expect(await history(first)).toEqual(original)
    expect(await totals()).toEqual(before)
  }
  await send(endpoint, 409, execute([foreign, first]), { actor: f.beta, code: 'STALE_PREVIEW' })
  expect(await totals(f.beta)).toEqual(otherBefore)
  expect(await detail(foreign, f.beta)).toEqual(other)
  expect(await detail(first)).toEqual(original.items[0]!.snapshot)
  await send(path(hidden), 404, undefined, { code: 'NOT_FOUND' })
  await executeOnce(execute([first, revised]))
  expect(await totals()).toEqual({ records: before.records, runs: before.runs + 2 })
})

test('a missing original discovered during the second edit rolls back the first edit and both runs', async () => {
  const bytes = Buffer.from('synthetic,1\n')
  const source = (await send('/sources', 201, { kind: 'managed', files: [{
    localFileId: randomUUID(), name: 'synthetic.csv', mediaType: 'text/csv', bytes: bytes.length, sha256: digest(bytes),
  }] })).json<SourceReceipt>()
  const fileId = source.files[0]!.fileId
  await send('/sources/' + source.sourceId + '/files/' + fileId, 200, bytes)
  const first = await plan('合成前行')
  const second = (await send('/records', 201, {
    kind: 'plan', execution: 'planned', body: '合成后行', sourceRefs: [{ sourceId: source.sourceId, version: 1 }],
  })).json<Pin>()
  const key = randomUUID(), command = execute([first, second])
  const before = await totals()
  const prior = await Promise.all(command.plans.map(history))
  // Both version pins pass the set check. Only the second PATCH reopens the synthetic original.
  const file = join(f.root, f.alpha.spaceId, fileId), held = join(f.root, f.alpha.spaceId, randomUUID())
  await rename(file, held)
  try {
    await send(endpoint, 409, command, { key, code: 'STALE_PREVIEW' })
    expect(await totals()).toEqual(before)
    expect(await Promise.all(command.plans.map(history))).toEqual(prior)
  } finally { await rename(held, file) }
  await executeOnce(command, key)
  expect(await totals()).toEqual({ records: before.records, runs: before.runs + 2 })
})

test('an execution receipt survives later edits but cannot report success for a permanently purged member', async () => {
  const kept = await plan('合成留存计划'), removed = await plan('合成可清除计划')
  const command = execute([kept, removed]), key = randomUUID()
  const saved = await executeOnce(command, key)
  const target = saved.rows[1]!
  await send(path(kept), 200, { baseVersion: saved.rows[0]!.version, changes: { body: '合成事后修订' } })
  const current = await detail(kept)
  expect(current.runId).toBe(saved.rows[0]!.runId)
  expect(await executeOnce(command, key)).toEqual(saved)
  const before = await totals()
  const impact = (await send('/trash/preview', 200, {
    kind: 'record', id: target.recordId, version: target.version,
  })).json()
  const { trashId } = (await send('/trash', 201, { preview: impact, confirm: true })).json()
  const trash = '/trash/' + trashId
  const preview = (await send(trash + '/holds', 200)).json()
  expect(preview.holds).toEqual([])
  await send(trash + '/purge', 200, { preview, confirmPermanent: true, acknowledgeCopies: true })
  await send(endpoint, 409, command, { key, code: 'OPERATION_REUSED' })
  await send(path(removed), 404, undefined, { code: 'NOT_FOUND' })
  expect(await detail(kept)).toEqual(current)
  expect(await totals()).toEqual({ records: before.records - 1, runs: before.runs - 1 })
})

test('two overlapping requests cannot both execute the shared plan or leak an unshared run', async () => {
  const shared = await plan('合成共同计划')
  const left = await plan('合成甲组'), right = await plan('合成乙组')
  const before = await totals()
  const attempts = [
    { input: execute([left, shared], 'running'), key: randomUUID() },
    { input: execute([right, shared], 'ended'), key: randomUUID() },
  ]
  const results = await Promise.all(attempts.map(({ input, key }) => send(endpoint, [201, 409], input, { key })))
  expect(results.map(reply => reply.statusCode).sort()).toEqual([201, 409])
  const won = results.findIndex(reply => reply.statusCode === 201)
  const winner = attempts[won]!, loser = attempts[1 - won]!
  expect(results[1 - won]!.json()).toMatchObject({ error: { code: 'STALE_PREVIEW' } })
  const saved = await executeOnce(winner.input, winner.key)
  expect(saved).toEqual(results[won]!.json())
  for (const row of saved.rows) expect(await detail(row)).toMatchObject({ ...row, execution: winner.input.state })
  const remaining = loser.input.plans[0]!
  expect((await history(remaining)).items).toHaveLength(1)
  expect(await detail(remaining)).toMatchObject({ ...remaining, execution: 'planned' })
  expect(await totals()).toEqual({ records: before.records, runs: before.runs + 2 })
  await executeOnce(execute([remaining], loser.input.state))
  expect(await totals()).toEqual({ records: before.records, runs: before.runs + 3 })
})
