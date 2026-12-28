import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { Preferences } from '../../contracts/identity.ts'
import type { ModelJob } from '../../contracts/model-job.ts'
import type { ModelPreview, PreviewRequest } from '../../contracts/model-preview.ts'
import type { ModelSuggestions } from '../../contracts/model-suggestions.ts'
import type { BindingDetail, RecordBindings } from '../../contracts/record-bindings.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { BatchAdoption, FieldAdoption, FieldCorrection } from '../../contracts/review-adoption.ts'
import {
  isRejectionReceipt, type RejectionHistory, type RejectionReceipt, type RejectSuggestion, type UndoRejection,
} from '../../contracts/review-rejections.ts'
import { matchesReviewFields, type ReviewFields } from '../../contracts/review-fields.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { createServer } from '../../server/src/app.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { prepareInventory, readInventory } from '../../server/src/recovery/recovery-inventory.ts'
import { ALL_SIX_TIME_PERMUTATIONS, buildTextLineScope } from '../scenarios/c/normalize/fixtures.ts'
import { business, type Actor } from './batch-fixture.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

// Keep the C04-01-T012 source, order and adapter response from review-correction.pg.
const frozen = ALL_SIX_TIME_PERMUTATIONS[0]!
const model = { modelId: frozen.scope.modelId, service: '离线替身', name: '合成时间核对', text: true, vision: false }
const app = createServer()
let f: Awaited<ReturnType<typeof sourceFixture>>
let original: Preferences
let point: string, duration: string, plan: string
let calls = 0
const keys = new Set<string>()
const lifetime = new AbortController()
let pending = Promise.resolve()

// Do not let a late PG request overlap fixture cleanup.
function phase(run: () => Promise<void>) {
  return () => {
    const work = pending.then(() => {
      lifetime.signal.throwIfAborted()
      return run()
    })
    pending = work.catch(() => {})
    return work
  }
}

async function send(method: 'GET' | 'POST' | 'PATCH', path: string, status: number, payload?: object,
  key: string | null = randomUUID(), user: Actor = f.alpha, host = app) {
  lifetime.signal.throwIfAborted()
  const operation = method === 'GET' ? null : key
  if (operation && user === f.alpha) keys.add(operation)
  const reply = await host.inject({
    method, url: '/api/v1' + path, ...(payload && { payload }),
    headers: { origin: f.origin, cookie: user.cookie, 'x-csrf-token': user.csrf,
      ...(operation && { 'idempotency-key': operation }) },
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status >= 400) expect(reply.body).not.toMatch(/读数时点|第 10 分钟|本次共|下次计划|拒绝合成建议|撤销合成决定/)
  return reply
}

async function create<T>(path: string, payload: object) {
  return (await send('POST', path, 201, payload)).json<T>()
}

beforeAll(phase(async () => { f = await sourceFixture() }))
beforeAll(phase(async () => {
  const { pool, origin, storage, limits } = f
  const deployments = createDeployments([{ model, revision: 'synthetic-time', adapter: async input => {
    calls++
    if (isDeepStrictEqual(input, frozen.renderedInputs)) return frozen.responses.wellLabeledShuffledJson
    throw new Error('Unexpected synthetic selection')
  } }])
  await app.register(identityRoutes, { prefix: '/api/v1', pool, origin, storage, limits, deployments })
  await app.ready()
  original = (await send('GET', '/preferences', 200)).json<Preferences>()
  await send('PATCH', '/preferences', 200, { baseVersion: original.version, aiEnabled: true, textModelId: model.modelId })
  async function define(label: string, role: 'actual' | 'planned') {
    const definition = { label, meaning: label, subject: 'B 组', method: '计时', role, input: { kind: 'quantity', unit: '分钟' } }
    return (await create<FieldVersion>('/field-definitions', { definition })).fieldVersionId
  }
  point = await define('读数时点', 'actual')
  duration = await define('实际时长', 'actual')
  plan = await define('计划时长', 'planned')
}))

afterAll(async () => {
  lifetime.abort()
  await pending
  try {
    await app.close()
    if (!f) return
    const space = [f.alpha.spaceId]
    await f.owner.query('DELETE FROM review_rejection_undos WHERE space_id=$1', space)
    await f.owner.query('DELETE FROM review_rejections WHERE space_id=$1', space)
    await f.owner.query('DELETE FROM model_jobs WHERE space_id=$1', space)
    const children = await f.owner.query<{ operation_id: string }>('SELECT operation_id FROM revisions WHERE space_id=$1', space)
    for (const row of children.rows) keys.add(row.operation_id)
    await f.owner.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=$1 AND field_bindings IS NOT NULL', space)
    await f.owner.query('DELETE FROM field_versions WHERE space_id=$1', space)
    await f.owner.query('DELETE FROM runs WHERE space_id=$1', space)
    if (original) await f.owner.query('UPDATE preferences SET version=$2, ai_enabled=$3, text_model_id=$4, vision_model_id=$5 WHERE space_id=$1',
      [f.alpha.spaceId, original.version, original.aiEnabled, original.textModelId, original.visionModelId])
    await clearSynthetic(f, [...keys])
  } finally { await f?.close() }
})

async function review() {
  const { sourceId } = await create<SourceReceipt>('/sources', { kind: 'text', text: frozen.lines.join('\n') })
  const { version } = await create<SourceReceipt>('/sources/' + sourceId + '/versions',
    { baseVersion: 1, change: { kind: 'note', note: '核对文字版本' } })
  expect(version).toBe(2)
  const selection = buildTextLineScope({ lines: frozen.lines, sourceId, version, modelId: model.modelId })
  const refs = selection.scope.sourceRefs
  const record = { kind: 'experiment', execution: 'ended', confirmExecution: true, body: '合成计时记录', sourceRefs: refs }
  const empty: RecordBindings = { fields: [plan, duration, point].map(fieldVersionId => ({ fieldVersionId })) }
  const target = await create<RecordReceipt>('/records', { record, bindings: empty })
  const scope: PreviewRequest = {
    ...selection.scope, targetVersions: [{ recordId: target.recordId, version: target.version }],
  }
  const preview = (await send('POST', '/ai/previews', 200, scope, null)).json<ModelPreview>()
  expect(preview.renderedInputs).toEqual(frozen.renderedInputs)
  expect(calls).toBe(0)
  let job = (await send('POST', '/ai/jobs', 202, {
    previewId: preview.previewId, scopeDigest: preview.scopeDigest,
  })).json<ModelJob>()
  while (job.status === 'running' || job.status === 'queued') {
    await setImmediate()
    job = (await send('GET', '/jobs/' + job.jobId, 200)).json<ModelJob>()
  }
  expect(job.status).toBe('succeeded')
  const base = '/ai/jobs/' + job.jobId
  const result = (await send('POST', base + '/review', 200, scope, null)).json<ModelSuggestions>()
  const roles = ['timepoint', 'duration', 'plan']
  expect(result.suggestions).toMatchObject(frozen.lines.map((value, i) => ({
    value, role: roles[i], uncertain: false, sourceRefs: [refs[i]],
  })))
  const options = (await send('POST', base + '/fields', 200, scope, null)).json<ReviewFields>()
  expect(matchesReviewFields(options, job.jobId, scope, result)).toBe(true)
  expect(options.target).toEqual(target)
  const time = { suggestionId: result.suggestions[0]!.id, fieldVersionId: point }
  const elapsed = { suggestionId: result.suggestions[1]!.id, fieldVersionId: duration }
  for (const pair of [time, elapsed]) expect(options.pairs).toContainEqual({ ...pair, state: 'new' })
  function reject(i: number, reason: string): RejectSuggestion {
    return { scope, decision: { suggestionId: result.suggestions[i]!.id, reason, confirmed: true } }
  }
  return { base, jobId: job.jobId, scope, time, elapsed, reject, refs, target, empty }
}

async function history(user: Actor = f.alpha) {
  // The fixture's second application has no model deployment.
  return (await send('POST', '/review/rejections/history', 200, {}, null, user, f.app)).json<RejectionHistory>()
}

async function failure(path: string, payload: object, code: string, key: string | null = randomUUID()) {
  const response = await send('POST', path, code === 'INVALID_INPUT' ? 400 : 409, payload, key)
  expect(response.json().error.code).toBe(code)
}

async function checkArchive(decisions: [RejectionReceipt, string][], undoKey: string) {
  const { inventory, author } = await business(f, f.alpha, async ({ db, actor }) => ({
    inventory: await readInventory(db, f.root, lifetime.signal), author: actor.id,
  }))
  const { mapped, plan: ids } = prepareInventory(inventory, new Map())
  const stamp = (iso: string) => expect.stringMatching(new RegExp('^' + iso.slice(0, -1).replace('.', '\\.') + '\\d{3}Z$'))
  for (const current of [inventory, mapped]) {
    const remapped = current === mapped
    const authorId = remapped ? ids.remap('actor', author) : author
    const operation = (id: string) => remapped ? ids.privateId('operation', id) : id
    const rows = current.rejections ?? []
    expect(rows).toHaveLength(decisions.length)
    expect(new Set(rows.map(row => row.rejectionId)).size).toBe(decisions.length)
    for (const [receipt, key] of decisions) {
      const { basis, reason, recordedAt, reversal, rejectionId } = receipt
      const sourceRefs = basis.sourceRefs.map(ref => remapped
        ? { ...ref, sourceId: ids.remap('source', ref.sourceId) } : ref)
      const row = rows.find(item => item.operationId === operation(key))
      // Exact keys on both events exclude job, suggestion, context and generated values.
      expect(row).toStrictEqual({
        rejectionId: remapped ? expect.any(String) : rejectionId, basis: { sourceRefs, targetRef: null },
        reason, authorId, operationId: operation(key), committedAt: stamp(recordedAt),
        reversal: reversal && { authorId, operationId: operation(undoKey),
          reason: reversal.reason, committedAt: stamp(reversal.recordedAt) },
      })
      if (remapped) {
        expect(decisions.map(([item]) => item.rejectionId)).not.toContain(row!.rejectionId)
        const saved = inventory.rejections!.find(item => item.operationId === key)!
        expect(row!.committedAt).toBe(saved.committedAt)
        expect(row!.reversal?.committedAt).toBe(saved.reversal?.committedAt)
      }
    }
  }
}

test('C02 · rejection blocks every field write until reversed, with only human history in K7', phase(async () => {
  const { base, jobId, scope, time, elapsed, reject, refs, target, empty } = await review()
  const path = '/records/' + target.recordId
  const revisions = async () => (await send('GET', path + '/revisions', 200)).json()
  const fields = async () => (await send('GET', path + '/fields', 200)).json<BindingDetail>()
  const before = await revisions()
  expect(before.items).toMatchObject([{ action: 'create', revisionId: target.revisionId }])
  const unchanged = async () => {
    expect(await revisions()).toStrictEqual(before)
    const detail = await fields()
    expect(detail).toMatchObject({ revisionId: target.revisionId, version: target.version })
    expect(detail.bindings).toStrictEqual(empty)
  }

  const url = base + '/reject'
  const first = reject(1, '拒绝合成建议，时长待核实')
  const second = reject(2, '拒绝合成建议，计划另行核对')
  const rejectKey = randomUUID(), secondKey = randomUUID(), undoKey = randomUUID()
  async function save(body: RejectSuggestion, key: string, index: number) {
    const receipt = (await send('POST', url, 200, body, key)).json<RejectionReceipt>()
    expect(isRejectionReceipt(receipt)).toBe(true)
    expect(receipt).toMatchObject({
      origin: { jobId, suggestionId: body.decision.suggestionId }, reason: body.decision.reason, reversal: null,
      basis: { sourceRefs: [refs[index]], targetRef: null },
    })
    return receipt
  }
  await failure(url, first, 'INVALID_INPUT', null)
  for (const patch of [{ confirmed: false }, { reason: ' ' }, { suggestionId: randomUUID() }]) {
    await failure(url, { scope, decision: { ...first.decision, ...patch } }, 'INVALID_INPUT')
  }
  const source = [f.alpha.spaceId, refs[1]!.sourceId, refs[1]!.version]
  const shiftSource = (hours: number) => f.owner.query(`UPDATE source_versions
    SET created_at=created_at+$4::int*interval '1 hour' WHERE space_id=$1 AND source_id=$2 AND version=$3`,
  [...source, hours])
  expect((await shiftSource(24)).rowCount).toBe(1)
  try {
    await failure(url, first, 'STALE_PREVIEW', rejectKey)
    expect(await history()).toStrictEqual({ items: [], next: null })
  } finally { await shiftSource(-24) }
  const rejected = await save(first, rejectKey, 1)
  expect(await save(first, rejectKey, 1)).toStrictEqual(rejected)
  await failure(url, reject(1, '改变拒绝理由'), 'OPERATION_REUSED', rejectKey)
  await failure(url, second, 'OPERATION_REUSED', rejectKey)
  await send('POST', url, 404, first, rejectKey, f.beta)
  await failure(url, first, 'STALE_PREVIEW')
  const accept: FieldAdoption = { scope, decision: { ...elapsed, action: 'accept', reason: '核对实际时长' } }
  const correct: FieldCorrection = { scope, decision: {
    ...elapsed, action: 'correct', raw: '24.0050', reason: '对照计时记录后更正', confirmed: true,
  } }
  const batch: BatchAdoption = { scope, decision: {
    choices: [time, elapsed], reason: '按原文核对读数时点和实际时长', confirmed: true,
  } }
  await failure(base + '/adopt', accept, 'STALE_PREVIEW')
  await failure(base + '/correct', correct, 'STALE_PREVIEW')
  await failure(base + '/adopt-batch', batch, 'STALE_PREVIEW')
  await unchanged()

  const planned = await save(second, secondKey, 2)
  expect(planned.rejectionId).not.toBe(rejected.rejectionId)
  const pref = (await send('GET', '/preferences', 200)).json<Preferences>()
  const disabled = (await send('PATCH', '/preferences', 200, { baseVersion: pref.version, aiEnabled: false })).json<Preferences>()
  expect(disabled.aiEnabled).toBe(false)
  expect(await history()).toStrictEqual({ items: [planned, rejected], next: null })
  const undo = '/review/rejections/' + rejected.rejectionId + '/undo'
  const change: UndoRejection = { reason: '撤销合成决定，已核对原文', confirmed: true }
  await send('POST', undo, 404, change, undoKey, f.beta)
  await failure(undo, { ...change, confirmed: false }, 'INVALID_INPUT')
  const reverse = async () => (await send('POST', undo, 200, change, undoKey, f.alpha, f.app)).json<RejectionReceipt>()
  const shiftRejection = (hours: number) => f.owner.query(`UPDATE review_rejections
    SET committed_at=committed_at+$3::int*interval '1 hour' WHERE space_id=$1 AND id=$2`,
  [f.alpha.spaceId, rejected.rejectionId, hours])
  expect((await shiftRejection(24)).rowCount).toBe(1)
  try { await failure(undo, change, 'STALE_PREVIEW', undoKey) } finally { await shiftRejection(-24) }
  const undone = await reverse()
  expect(isRejectionReceipt(undone)).toBe(true)
  expect(undone).toStrictEqual({ ...rejected, reversal: { reason: change.reason, recordedAt: expect.any(String) } })
  expect(await reverse()).toStrictEqual(undone)
  await failure(undo, { ...change, reason: '改变撤销理由' }, 'OPERATION_REUSED', undoKey)
  await failure(undo, change, 'STALE_PREVIEW')
  expect(await history()).toStrictEqual({ items: [planned, undone], next: null })
  expect(await history(f.beta)).toStrictEqual({ items: [], next: null })
  await unchanged()
  await checkArchive([[undone, rejectKey], [planned, secondKey]], undoKey)

  // Only the rejected duration has been unlocked. The same two-field command can now commit.
  await send('PATCH', '/preferences', 200, { baseVersion: disabled.version, aiEnabled: true })
  await failure(url, first, 'STALE_PREVIEW', rejectKey)
  const saved = (await send('POST', base + '/adopt-batch', 200, batch)).json<RecordReceipt>()
  expect(saved).toMatchObject({ recordId: target.recordId, version: target.version + 1, runId: target.runId })
  const after = await fields()
  expect(after.bindings?.fields[0]).toStrictEqual({ fieldVersionId: plan })
  expect(after.bindings?.fields.slice(1)).toMatchObject([
    { fieldVersionId: duration, entry: { value: { raw: '25' }, evidence: [refs[1]] } },
    { fieldVersionId: point, entry: { value: { raw: '10' }, evidence: [refs[0]] } },
  ])
  expect(await history()).toStrictEqual({ items: [planned, undone], next: null })
  expect(calls).toBe(1)
}))
