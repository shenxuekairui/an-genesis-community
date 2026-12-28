import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { FieldValue } from '../../contracts/field-value.ts'
import type { BindingDetail, RecordBindings } from '../../contracts/record-bindings.ts'
import type { RecordReceipt, SourceRef } from '../../contracts/records.ts'
import type { BackupReady, RestoreCompleted, RestoreValidated } from '../../contracts/recovery.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import type { StructuredPage } from '../../contracts/structured-search.ts'
import type { CreateWorkflow, WorkflowReceipt } from '../../contracts/workflows.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { prepareInventory, readInventory, type Inventory } from '../../server/src/recovery/recovery-inventory.ts'
import type { UpholdInput } from '../../server/src/review/uphold.ts'
import { business, type Actor, type Fixture } from './batch-fixture.ts'
import { checkFieldMenu, checkFieldPackage } from './handoff-field-package.ts'
import { checkHandoffFieldProof } from './handoff-field-proof.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

let fx: Fixture
let root: string
const backupKey = randomUUID(), validationKey = randomUUID(), restoreKey = randomUUID()
const dataKeys = new Set<string>()
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const lifetime = new AbortController()
let pending = Promise.resolve()

// A timed-out phase may still have an open transaction. Serialize the next
// phase behind the actual work and join it before deleting any fixture data.
function phase(work: () => Promise<void>) {
  return () => {
    pending = pending.then(() => {
      lifetime.signal.throwIfAborted()
      return work()
    })
    return pending
  }
}

beforeAll(phase(async () => {
  root = await mkdtemp(join(dirname(cluster('test').blobs), 'review-uphold-'))
  root = await realpath(root)
  const backupRoot = join(root, 'backup'), quotaBytes = 4194304
  const restore = { uploadRoot: join(root, 'upload'), stagingRoot: join(root, 'stage'),
    journalRoot: join(root, 'journal'), quotaBytes }
  for (const dir of [backupRoot, restore.uploadRoot, restore.stagingRoot, restore.journalRoot]) await mkdir(dir)
  lifetime.signal.throwIfAborted()
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 32, maxManifestBytes: 262144 }
  fx = await sourceFixture({ backupRoot, quotaBytes, limits, restore })
}))

async function clearData() {
  const space = [fx.alpha.spaceId]
  // Dispute and uphold each issue a separate K3 child operation. Keep the
  // private package receipt and its operation intact across the empty restore.
  const children = await fx.owner.query<{ operation_id: string }>(
    'SELECT operation_id FROM revisions WHERE space_id=$1', space)
  for (const row of children.rows) dataKeys.add(row.operation_id)
  // The HTTP download cache pins its exact workflow version. Remove only
  // builds made by this fixture before clearing either side of the restore.
  await fx.owner.query('DELETE FROM handoff_exports WHERE space_id=$1 AND operation_id=ANY($2::uuid[])',
    [fx.alpha.spaceId, [...dataKeys]])
  // Drop the fixture's K5 dependencies before the source or remapped K3 history.
  await fx.owner.query('DELETE FROM workflow_pins WHERE space_id=$1', space)
  await fx.owner.query('DELETE FROM workflow_versions WHERE space_id=$1', space)
  await fx.owner.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=$1 AND field_bindings IS NOT NULL',
    space)
  await fx.owner.query('DELETE FROM field_versions WHERE space_id=$1', space)
  await fx.owner.query('DELETE FROM runs WHERE space_id=$1', space)
  await clearSynthetic(fx, [...dataKeys])
}

afterAll(async () => {
  lifetime.abort()
  await Promise.allSettled([pending])
  try {
    if (!fx) return
    await clearData()
    const space = fx.alpha.spaceId
    await fx.owner.query(`DELETE FROM restore_validations WHERE space_id=$1 AND package_id IN (
      SELECT package_id FROM private_backups WHERE space_id=$1 AND operation_id=$2)`, [space, backupKey])
    await fx.owner.query('DELETE FROM private_backups WHERE space_id=$1 AND operation_id=$2', [space, backupKey])
    await fx.owner.query('DELETE FROM operations WHERE space_id=$1 AND operation_id=ANY($2::uuid[])',
      [space, [backupKey, validationKey, restoreKey]])
  } finally {
    try { await fx?.close() } finally { if (root) await rm(root, { recursive: true }) }
  }
})

async function send(method: 'GET' | 'POST' | 'PATCH', path: string, status: number,
  { actor = fx.alpha, payload, key = randomUUID() }: { actor?: Actor, payload?: object, key?: string | null } = {}) {
  lifetime.signal.throwIfAborted()
  if (actor === fx.alpha && key && method !== 'GET' && path !== '/backups' && !path.startsWith('/restores')) {
    dataKeys.add(key)
  }
  const response = await fx.app.inject({
    method, url: '/api/v1' + path, headers: {
      origin: fx.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(method !== 'GET' && key !== null && { 'idempotency-key': key }),
      ...(Buffer.isBuffer(payload) && { 'content-type': 'application/octet-stream',
        'content-length': String(payload.length), 'x-backup-sha256': digest(payload) }),
    }, ...(payload && { payload }),
  })
  expect(response.statusCode, method + ' ' + path).toBe(status)
  expect(response.headers['cache-control']).toBe('no-store')
  if (status === 400) expect(response.json().error.code).toBe('INVALID_INPUT')
  return response
}

async function material(text: string) {
  const payload = { kind: 'text', text }
  const { sourceId, version } = (await send('POST', '/sources', 201, { payload })).json<SourceReceipt>()
  return (fragment: string): SourceRef => {
    const offset = text.indexOf(fragment)
    if (offset < 0 || offset !== text.lastIndexOf(fragment)) throw new Error('Expected a unique excerpt')
    const start = Array.from(text.slice(0, offset)).length
    return { sourceId, version, locator: { kind: 'text', start, end: start + Array.from(fragment).length } }
  }
}

// Ordinary K3 entry has no disputed field or field-level evidence for the
// potential. Only the two human review routes can change them in this test.
async function confirmedReading() {
  const stirring = '下次计划调整搅拌条件'
  const paper = await material('S2 🧪 B 组纸本，3 h，−1.40 V，Ag/AgCl。')
  const discussion = await material('S4 B 组讨论摘要，−1.50 V。下次计划调整搅拌条件。')
  const log = await material('S5 人工复核。核对原始日志，B 组维持 −1.40 V。')
  const s2 = paper('−1.40 V'), s4 = discussion('−1.50 V'), s5 = log('核对原始日志，B 组维持 −1.40 V')
  const plan = discussion(stirring)
  const whole = { sourceId: s5.sourceId, version: s5.version }
  const first = (await send('POST', '/records', 201, { payload: {
    kind: 'experiment', execution: 'ended', confirmExecution: true, body: 'B 组合成试验', sourceRefs: [s2, s4, plan, whole],
  } })).json<RecordReceipt>()
  expect(first.runId).toBeTruthy()
  const define = async (definition: FieldVersion['definition']) =>
    (await send('POST', '/field-definitions', 201, { payload: { definition } })).json<FieldVersion>()
  const common = { subject: 'B 组', method: '纸本与日志核对' }
  const { fieldVersionId } = await define({ ...common, label: '电位', meaning: '电位', role: 'actual',
    input: { kind: 'quantity', unit: 'V' }, reference: 'Ag/AgCl' })
  const planned = await define({ ...common, label: '搅拌', meaning: '搅拌条件', role: 'planned', input: { kind: 'text' } })
  const actual: FieldValue = {
    fieldVersionId, role: 'actual', status: 'confirmed', disputed: false, runId: first.runId!, reference: 'Ag/AgCl',
    value: { kind: 'quantity', raw: '−1.40', unit: 'V' }, evidence: [],
  }
  const confirmed: RecordBindings = { fields: [
    { fieldVersionId: planned.fieldVersionId, entry: {
      fieldVersionId: planned.fieldVersionId, role: 'planned', status: 'confirmed', disputed: false,
      value: { kind: 'text', raw: stirring }, evidence: [plan],
    } },
    { fieldVersionId, entry: actual },
  ] }
  const reading = (await send('PATCH', '/records/' + first.recordId, 200, { payload: {
    baseVersion: first.version, reason: '登记 B 组已确认电位和下次计划', bindings: confirmed,
  } })).json<RecordReceipt>()
  const before: RecordBindings = { fields: [
    confirmed.fields[0]!, { fieldVersionId, entry: { ...actual, disputed: true, evidence: [s2, s4] } },
  ] }
  const after: RecordBindings = { fields: [
    before.fields[0]!, { fieldVersionId, entry: { ...actual, disputed: false, evidence: [s2, s4, s5] } },
  ] }
  return { reading, fieldVersionId, confirmed, before, after, s2, s4, s5, plan, adjacent: paper('B 组纸本') }
}

async function fields(receipt: RecordReceipt, historical = false) {
  const { recordId, revisionId, version } = receipt
  const path = '/records/' + recordId + '/fields' + (historical ? '?version=' + version : '')
  const detail = (await send('GET', path, 200)).json<BindingDetail>()
  expect(detail).toMatchObject({ recordId, revisionId, version })
  return detail.bindings
}

function inventory(actor: Actor) {
  lifetime.signal.throwIfAborted()
  return business(fx, actor, ({ db }) => readInventory(db, fx.root, lifetime.signal))
}

async function checkComparison(target: RecordReceipt, status: 'confirmed' | 'disputed') {
  async function search(mode: 'confirmed' | 'original', raw = '-1.4', actor = fx.alpha) {
    const field = { label: '电位', unit: 'V', min: raw, max: raw }
    return (await send('POST', '/search/structured', 200, { actor,
      payload: { mode, criteria: { field } },
    })).json<StructuredPage>()
  }
  const empty = { items: [], totalMatched: 0, distinctRunCount: 0 }
  const reading = { totalMatched: 1, distinctRunCount: 1, items: [{
    recordId: target.recordId, runId: target.runId, version: target.version,
    value: { raw: '−1.40', unit: 'V', reference: 'Ag/AgCl', status },
  }] }
  expect(await search('confirmed')).toMatchObject(status === 'confirmed' ? reading : empty)
  expect(await search('original')).toMatchObject(reading)
  expect(await search('confirmed', '-1.50')).toMatchObject(empty)
  expect(await search('original', '-1.4', fx.beta)).toMatchObject(empty)
}

async function reviewHistory() {
  const { reading, fieldVersionId, confirmed, before, after, s2, s4, s5, plan, adjacent } = await confirmedReading()
  const { recordId, runId } = reading
  expect(reading.version).toBe(2)
  expect(await fields(reading)).toEqual(confirmed)
  await checkComparison(reading, 'confirmed')
  const markPath = '/review/dispute'
  const mark: UpholdInput = { target: reading, fieldVersionId, evidence: [s2, s4], reason: 'S4 与 S2 纸本电位不符' }
  await send('POST', markPath, 400, { payload: mark, key: null })
  for (const edit of [{ evidence: [s2] }, { evidence: [s4, plan] }, { reason: ' ' }, { value: '−1.50 V' }]) {
    await send('POST', markPath, 400, { payload: { ...mark, ...edit } })
  }
  const missing = await send('POST', markPath, 409, { payload: { ...mark, evidence: [adjacent, s4] } })
  expect(missing.json().error.code).toBe('REVIEW_LINK_REQUIRED')
  expect(await fields(reading)).toEqual(confirmed)
  const markKey = randomUUID()
  const dispute = async () => (await send('POST', markPath, 200, { key: markKey, payload: mark })).json<RecordReceipt>()
  const target = await dispute()
  expect(target).toEqual({ recordId, runId, version: 3, revisionId: expect.any(String) })
  expect(await dispute()).toEqual(target)
  const denied = await send('POST', markPath, 404, { actor: fx.beta, payload: mark, key: markKey })
  expect(denied.json().error.code).toBe('NOT_FOUND')
  expect(denied.body).not.toContain(target.revisionId)
  expect((await send('POST', markPath, 409, { payload: mark })).json().error.code).toBe('STALE_PREVIEW')
  expect(await fields(target)).toEqual(before)
  await checkComparison(target, 'disputed')
  const path = '/review/uphold'
  expect((await send('POST', path, 409, { payload: mark, key: markKey })).json().error.code).toBe('OPERATION_REUSED')
  const initial: UpholdInput = { target, fieldVersionId, evidence: [s5], reason: '核对 S5 日志后维持纸本电位' }
  // The whole S5 source is already linked, but not the selected range.
  expect((await send('POST', path, 409, { payload: initial })).json().error.code).toBe('REVIEW_LINK_REQUIRED')
  expect(await fields(target)).toEqual(before)
  const linked = (await send('POST', '/record-commands', 200, { payload: {
    action: 'reference', targets: [{ id: recordId, baseVersion: target.version }], sourceRefs: [s5],
  } })).json<{ items: RecordReceipt[] }>().items[0]!
  expect(linked).toMatchObject({ recordId, runId, version: 4 })
  expect((await send('POST', path, 409, { payload: initial })).json().error.code).toBe('STALE_PREVIEW')
  const payload: UpholdInput = { ...initial, target: linked }
  await send('POST', path, 400, { payload, key: null })
  await send('POST', path, 400, { payload: { ...payload, value: '−1.50 V' } })
  // Another linked range on S4 is not an independent new source.
  await send('POST', path, 400, { payload: { ...payload, evidence: [plan] } })
  expect(await fields(linked)).toEqual(before)

  const key = randomUUID()
  const uphold = async () => (await send('POST', path, 200, { payload, key })).json<RecordReceipt>()
  const requests = [uphold(), uphold()] as const
  await Promise.allSettled(requests)
  const [saved, replay] = await Promise.all(requests)
  expect(saved).toEqual({ recordId, runId, version: 5, revisionId: expect.any(String) })
  expect(replay).toEqual(saved)
  const changed = await send('POST', path, 409, { payload: { ...payload, reason: '换理由' }, key })
  expect(changed.json().error.code).toBe('OPERATION_REUSED')
  const foreign = await send('POST', path, 404, { actor: fx.beta, payload, key })
  expect(foreign.json().error.code).toBe('NOT_FOUND')
  expect(foreign.body).not.toContain(saved.revisionId)
  expect(await fields(saved)).toEqual(after)
  await checkComparison(saved, 'confirmed')

  const revision = '/revisions/' + saved.revisionId
  const impact = (await send('GET', revision + '/impact', 200)).json()
  expect(impact).toMatchObject({
    blocked: null, compensationRequired: false, targets: [{ id: recordId, baseVersion: 5 }],
  })
  const undo = (await send('POST', revision + '/undo', 200, { payload: {
    baseVersion: saved.version, reason: '撤销本次人工核准', preview: impact.preview,
  } })).json<{ items: RecordReceipt[] }>()
  expect(undo.items).toMatchObject([{ recordId, runId, version: 6 }])
  expect(await uphold()).toEqual(saved)
  expect(await dispute()).toEqual(target)
  expect((await send('POST', path, 409, { payload })).json().error.code).toBe('STALE_PREVIEW')
  expect(await fields(undo.items[0]!)).toEqual(before)
  await checkComparison(undo.items[0]!, 'disputed')
  expect(await fields(reading, true)).toEqual(confirmed)
  expect(await fields(target, true)).toEqual(before)
  expect(await fields(saved, true)).toEqual(after)

  const other = await inventory(fx.beta)
  expect(other.records.revisions).toEqual([])
  expect(other.sources.versions).toEqual([])
  expect(other.fields).toBeUndefined()
  const original = await inventory(fx.alpha)
  const history = original.records.revisions
  expect(history.map(row => row.action)).toEqual(['create', 'edit', 'edit', 'reference', 'edit', 'undo'])
  expect(history[1]).toMatchObject({ snapshot: reading, bindings: confirmed })
  expect(history[2]!.operationId).not.toBe(markKey)
  expect(history[2]).toMatchObject({ snapshot: target, reason: mark.reason, bindings: before, evidence: [] })
  expect(history[2]!.snapshot.sourceRefs).toEqual(history[1]!.snapshot.sourceRefs)
  expect(history[3]!.snapshot.sourceRefs).toEqual([...history[2]!.snapshot.sourceRefs, s5])
  expect(history[4]!.operationId).not.toBe(key)
  expect(history[4]).toMatchObject({ snapshot: saved, reason: payload.reason, bindings: after, evidence: [] })
  expect(history[4]!.snapshot.sourceRefs).toEqual(history[3]!.snapshot.sourceRefs)
  expect(history[5]).toMatchObject({ undoes: saved.revisionId, bindings: before })
  const { mapped, plan: ids } = prepareInventory(original, new Map())
  const restored = mapped.records.revisions
  expect(restored[5]!.undoes).toBe(ids.remap('revision', saved.revisionId))
  // Undo the field decision only. The earlier K3 reference remains at the head.
  const remap = (ref: SourceRef) => ({ ...ref, sourceId: ids.remap('source', ref.sourceId) })
  expect(mapped.records.heads[0]!.sourceRefs).toEqual(history[3]!.snapshot.sourceRefs.map(remap))
  for (const [row, expected] of [[restored[1]!, confirmed], [restored[2]!, before], [restored[3]!, before],
    [restored[4]!, after], [restored[5]!, before]] as const) {
    const slots = expected.fields.map(slot => {
      const entry = slot.entry!
      const id = ids.privateId('fieldVersion', slot.fieldVersionId)
      return { fieldVersionId: id, entry: {
        ...entry, fieldVersionId: id, ...(entry.runId && { runId: ids.remap('run', entry.runId) }),
        evidence: entry.evidence.map(remap),
      } }
    })
    expect(row.bindings).toEqual({ fields: slots })
  }
  const excerpts = restored[4]!.bindings!.fields[1]!.entry!.evidence.map(({ sourceId, version, locator }) => {
    const row = mapped.sources.versions.find(s => s.detail.sourceId === sourceId && s.detail.version === version)
    if (row?.detail.source.kind !== 'text' || locator?.kind !== 'text') throw new Error('Lost K7 text location')
    return Array.from(row.detail.source.text).slice(locator.start, locator.end).join('')
  })
  expect(excerpts).toEqual(['−1.40 V', '−1.50 V', '核对原始日志，B 组维持 −1.40 V'])
  return original
}

let original: Inventory | undefined
test('AC23 · 人工标争议排除正式比较，关联 S5 核准，重放、撤销与 K7 保留各版依据', phase(async () => {
  original ??= await reviewHistory()
}))

// Create the workflow after the real undo, when v5 is already historical.
// Keep the same pins for K7, even when the restore test runs on its own.
let pinned: Inventory | undefined
async function pinReviewedHistory() {
  if (pinned) return pinned
  original ??= await reviewHistory()
  expect(original.workflows).toStrictEqual([])
  const flow: CreateWorkflow = {
    question: '核对两次人工判断的依据',
    steps: original.records.revisions.slice(4, 6).map(({ snapshot: { recordId, version } }, i) => ({
      id: randomUUID(), order: i + 1, state: 'done', action: i ? '撤销核准' : '维持原值',
      recordRefs: [{ recordId, version }],
    })),
  }
  const target = (await send('POST', '/workflows', 201, { payload: flow })).json<WorkflowReceipt>()
  expect(target.version).toBe(1)
  const saved = await inventory(fx.alpha)
  expect(saved.workflows).toMatchObject([{ snapshot: { ...target, ...flow } }])
  expect(saved).toStrictEqual({ ...original, workflows: saved.workflows })
  pinned = saved
  return saved
}

test('AC29 · 工作流固定核准和撤销两版，按选区和字段授权交接，异号拒绝', phase(async () => {
  await checkHandoffFieldProof(fx, await pinReviewedHistory(), 'live', lifetime.signal)
}))

test('AC29 · 交接菜单按原槽位授权，错误版本、重复授权及未核实量值拒绝', phase(async () => {
  await checkFieldMenu(send, await pinReviewedHistory(), 'live', fx.beta)
}))

test('AC29 · 不选字段保留旧包，选择摘要不带量值，确认时不可追加授权', phase(async () => {
  const source = await pinReviewedHistory()
  await checkFieldPackage(send, source, 'omitted', fx.beta)
  await checkFieldPackage(send, source, 'summary', fx.beta)
}))

test('AC29 · 明确授权仅公开第五版核准量值，只选第六版时按完整菜单号定位', phase(async () => {
  const source = await pinReviewedHistory()
  await checkFieldPackage(send, source, 'quantity', fx.beta)
  await checkFieldPackage(send, source, 'last', fx.beta)
}))

test('AC29 · 排除 S5 后交接包仅保留争议摘要和公开摘录，去除两步判断', phase(async () => {
  const source = await pinReviewedHistory()
  await checkFieldPackage(send, source, 'cut', fx.beta)
  expect(await inventory(fx.alpha)).toStrictEqual(source)
}))

async function privateRestore(source: Inventory) {
  const job = (await send('POST', '/backups', 201, { key: backupKey, payload: {} })).json<BackupReady>()
  expect(job).toMatchObject({ state: 'succeeded', stage: 'ready', downloadReady: true })
  const path = '/backups/' + job.jobId + '/download'
  await send('GET', path, 404, { actor: fx.beta })
  const bytes = (await send('GET', path, 200)).rawPayload
  expect(bytes.length).toBe(job.bytes)
  expect(digest(bytes)).toBe(job.sha256)
  const validate = '/restores/validate'
  await send('POST', validate, 404, { payload: bytes, actor: fx.beta })
  const busy = await send('POST', validate, 409, { payload: bytes })
  expect(busy.json().error.code).toBe('TARGET_NOT_EMPTY')
  expect(await inventory(fx.alpha)).toStrictEqual(source)

  // Simulate loss of only this fixture's research data. Ownership, session
  // and the original server receipt remain prerequisites for the upload.
  lifetime.signal.throwIfAborted()
  await clearData()
  const empty = await inventory(fx.alpha)
  expect(empty).toStrictEqual(await inventory(fx.beta))
  expect(empty.records).toEqual({ heads: [], revisions: [] })
  expect(empty.sources.versions).toEqual([])
  expect(empty.workflows).toEqual([])
  expect(empty.fields).toBeUndefined()
  const probe = (await send('POST', validate, 201, { payload: bytes, key: validationKey })).json<RestoreValidated>()
  expect(probe).toMatchObject({
    valid: true, targetSpaceEmpty: true, targetExistingCount: 0, formatVersion: 'eln-backup/1',
    packageBytes: bytes.length, warnings: [], errors: [], counts: { files: 0, external: 0 },
  })
  expect(probe.counts.versions).toBeGreaterThanOrEqual(6)
  expect(await readdir(join(root, 'stage'))).toEqual([])
  expect(await inventory(fx.alpha)).toStrictEqual(empty)
  // The validation ticket is allowed. No provisional historical author or
  // child operation from the six edits may have survived the savepoint.
  await business(fx, fx.alpha, async ({ db }) => {
    expect((await db.query('SELECT 1 FROM space_authors WHERE account_id IS NULL')).rowCount).toBe(0)
    expect((await db.query('SELECT 1 FROM operations WHERE operation_id=ANY($1::uuid[])', [[...dataKeys]])).rowCount).toBe(0)
  })
  const payload = { validationId: probe.validationId, confirmEmpty: true }
  await send('POST', '/restores', 404, { actor: fx.beta, payload })
  expect(await inventory(fx.beta)).toStrictEqual(empty)
  const publish = async () => (await send('POST', '/restores', 201, { key: restoreKey, payload })).json<RestoreCompleted>()
  const receipt = await publish()
  expect(receipt).toMatchObject({ state: 'succeeded', stage: 'verified', counts: probe.counts,
    verifiedFiles: 0, externalToCheck: 0 })
  expect(receipt.remapped).toBeGreaterThan(0)
  expect(await publish()).toEqual(receipt)
  expect(await readdir(join(root, 'stage'))).toEqual([])
}

async function checkPublished(source: Inventory) {
  // A fresh authorized transaction reads committed data, not the preflight
  // map. Resolve the fresh keys independently using the unique synthetic
  // text sources and field definitions, without replaying prepareInventory.
  const restored = await inventory(fx.alpha)
  expect(restored.records.heads).toHaveLength(1)
  const head = restored.records.heads[0]!
  const history = restored.records.revisions
  expect(history.map(row => row.snapshot.version)).toEqual([1, 2, 3, 4, 5, 6])
  expect(head).toStrictEqual(history[5]!.snapshot)
  expect(head.recordId).not.toBe(source.records.heads[0]!.recordId)
  expect(head.runId).toBeTruthy()
  expect(head.runId).not.toBe(source.records.heads[0]!.runId)
  expect(new Set(history.map(row => row.snapshot.revisionId)).size).toBe(6)
  const oldRevisions = source.records.revisions.map(row => row.snapshot.revisionId)
  const oldOperations = source.records.revisions.map(row => row.operationId)
  const sourceIds = new Map<string, string>(), texts = new Map<string, string>()
  expect(restored.sources.versions).toHaveLength(3)
  for (const { detail: old } of source.sources.versions) {
    if (old.source.kind !== 'text') throw new Error('Expected synthetic text')
    const text = old.source.text
    const match = restored.sources.versions.find(({ detail }) =>
      detail.source.kind === 'text' && detail.source.text === text)
    if (!match) throw new Error('Missing source after private restore')
    const { sourceId, version } = match.detail
    expect(source.sources.heads.map(h => h.sourceId)).not.toContain(sourceId)
    expect(match.detail).toStrictEqual({ ...old, sourceId })
    sourceIds.set(old.sourceId, sourceId)
    const path = '/sources/' + sourceId + '?version=' + version
    const live = (await send('GET', path, 200)).json<SourceDetail>()
    expect(live).toMatchObject({ sourceId, version, source: old.source })
    if (live.source.kind !== 'text') throw new Error('Unexpected source type')
    texts.set(sourceId, live.source.text)
    await send('GET', path, 404, { actor: fx.beta })
  }
  const definitions = new Map<string, FieldVersion>()
  expect(restored.fields).toHaveLength(2)
  for (const { snapshot: old } of source.fields!) {
    const field = restored.fields!.find(({ snapshot }) => snapshot.definition.label === old.definition.label)!.snapshot
    expect(field.definition).toStrictEqual(old.definition)
    expect(field.version).toBe(old.version)
    expect(source.fields!.map(row => row.snapshot.fieldId)).not.toContain(field.fieldId)
    expect(source.fields!.map(row => row.snapshot.fieldVersionId)).not.toContain(field.fieldVersionId)
    definitions.set(old.fieldVersionId, field)
  }
  const remap = (ref: SourceRef) => ({ ...ref, sourceId: sourceIds.get(ref.sourceId)! })
  const excerpt = ({ sourceId, locator }: SourceRef) => {
    if (locator?.kind !== 'text' || !texts.has(sourceId)) throw new Error('Lost published evidence locator')
    return Array.from(texts.get(sourceId)!).slice(locator.start, locator.end).join('')
  }
  const recordPath = '/records/' + head.recordId
  await send('GET', '/records/' + source.records.heads[0]!.recordId + '/fields', 404)
  for (const [i, row] of history.entries()) {
    const old = source.records.revisions[i]!
    const { version, revisionId, recordId } = row.snapshot
    expect(oldRevisions).not.toContain(revisionId)
    expect(oldOperations).not.toContain(row.operationId)
    expect(row.authorId).not.toBe(old.authorId)
    expect(row.snapshot).toStrictEqual({ ...old.snapshot, recordId: head.recordId, runId: head.runId,
      revisionId, sourceRefs: old.snapshot.sourceRefs.map(remap) })
    expect(row).toMatchObject({
      action: old.action, createdAt: old.createdAt, reason: old.reason, evidence: [],
      undoes: version === 6 ? history[4]!.snapshot.revisionId : null, restores: null,
    })
    const path = recordPath + '/fields?version=' + version
    const detail = (await send('GET', path, 200)).json<BindingDetail>()
    expect(detail).toMatchObject({ recordId, revisionId, version })
    if (version === 1) {
      expect(row.bindings).toBeUndefined()
      expect(detail).toMatchObject({ bindings: null, definitions: [] })
      continue
    }
    const originalFields = old.bindings!.fields
    expect(detail.definitions).toStrictEqual(originalFields.map(slot => definitions.get(slot.fieldVersionId)))
    const expected = originalFields.map(slot => {
      const fieldVersionId = definitions.get(slot.fieldVersionId)!.fieldVersionId
      const entry = slot.entry!
      return { fieldVersionId, entry: {
        ...entry, fieldVersionId, ...(entry.runId && { runId: head.runId }), evidence: entry.evidence.map(remap),
      } }
    })
    expect(detail.bindings).toStrictEqual({ fields: expected })
    expect(row.bindings).toStrictEqual(detail.bindings)
    const [planned, actual] = detail.bindings!.fields.map(slot => slot.entry!)
    expect(planned).toMatchObject({ role: 'planned', disputed: false, status: 'confirmed',
      value: { kind: 'text', raw: '下次计划调整搅拌条件' } })
    expect(planned!.evidence.map(excerpt)).toEqual(['下次计划调整搅拌条件'])
    expect(actual).toMatchObject({ role: 'actual', status: 'confirmed', disputed: [3, 4, 6].includes(version),
      runId: head.runId, reference: 'Ag/AgCl', value: { kind: 'quantity', raw: '−1.40', unit: 'V' } })
    const expectedText = version === 2 ? [] : ['−1.40 V', '−1.50 V']
    if (version === 5) expectedText.push('核对原始日志，B 组维持 −1.40 V')
    expect(actual!.evidence.map(excerpt)).toEqual(expectedText)
  }
  // Undo removes the S5 field citation, not the separate v4 record link.
  expect(history[5]!.bindings).toStrictEqual(history[3]!.bindings)
  const s5 = history[4]!.bindings!.fields[1]!.entry!.evidence[2]!
  expect(head.sourceRefs.at(-1)).toEqual(s5)
  expect(excerpt(s5)).toBe('核对原始日志，B 组维持 −1.40 V')
  expect(await fields(head)).toStrictEqual(history[5]!.bindings)
  await checkComparison(head, 'disputed')
  for (const suffix of ['/fields', '/fields?version=5', '/revisions']) {
    const denied = await send('GET', recordPath + suffix, 404, { actor: fx.beta })
    expect(denied.json().error.code).toBe('NOT_FOUND')
    expect(denied.body).not.toMatch(/纸本|Ag\/AgCl|−1\.[45]0|搅拌/)
    expect(denied.body).not.toContain(s5.sourceId)
  }
  expect(restored.workflows).toHaveLength(1)
  expect(restored.workflows[0]!.snapshot.workflowId).not.toBe(source.workflows[0]!.snapshot.workflowId)
  expect(restored.workflows[0]!.committedAt).toBe(source.workflows[0]!.committedAt)
  await checkHandoffFieldProof(fx, restored, 'restored', lifetime.signal)
  expect(await inventory(fx.alpha)).toStrictEqual(restored)
  return restored
}

let published: Inventory | undefined
async function restoredHistory() {
  if (published) return published
  const source = await pinReviewedHistory()
  await privateRestore(source)
  published = await checkPublished(source)
  return published
}

test('AC23 · 真实私有包只读预演、空空间发布与新事务逐版核对人工复核 · AC29 恢复后固定依据', phase(async () => {
  await restoredHistory()
}))

test('AC29 · K7 还原后无原核准回执，拒绝量值并按新编号重新授权摘要', phase(async () => {
  const restored = await restoredHistory()
  await checkFieldMenu(send, restored, 'restored', fx.beta)
  await checkFieldPackage(send, restored, 'restored', fx.beta)
  expect(await inventory(fx.alpha)).toStrictEqual(restored)
}))
