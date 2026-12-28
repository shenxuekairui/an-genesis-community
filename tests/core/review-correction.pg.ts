import { createHash, randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { Preferences } from '../../contracts/identity.ts'
import { modelExample } from '../../contracts/model-fixture.ts'
import type { ModelJob } from '../../contracts/model-job.ts'
import type { ModelPreview, PreviewRequest } from '../../contracts/model-preview.ts'
import type { ModelSuggestions } from '../../contracts/model-suggestions.ts'
import type { BindingDetail, RecordBindings } from '../../contracts/record-bindings.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { FieldCorrection } from '../../contracts/review-adoption.ts'
import { matchesReviewFields, type ReviewFields } from '../../contracts/review-fields.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { createServer } from '../../server/src/app.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { prepareInventory, readInventory } from '../../server/src/recovery/recovery-inventory.ts'
import { ALL_SIX_TIME_PERMUTATIONS, buildTextLineScope } from '../scenarios/c/normalize/fixtures.ts'
import { business } from './batch-fixture.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

// C04-01-T012, including its original shuffled adapter response. The only
// other input is G22's existing competing-duration case in field-options.test.
const frozen = ALL_SIX_TIME_PERMUTATIONS[0]!
const competing = [...frozen.lines.slice(0, 2), '本次共 30 分钟']
const competingAnswer = JSON.stringify({
  transcript: competing.join('\n'),
  suggestions: modelExample().result.suggestions.map(({ role, reason }, index) => ({
    inputIndices: [index], role: index === 2 ? 'duration' : role, value: competing[index], reason, uncertain: false,
  })),
})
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
  key: string | null = randomUUID(), user = f.alpha) {
  lifetime.signal.throwIfAborted()
  const operation = method === 'GET' ? null : key
  if (operation && user === f.alpha) keys.add(operation)
  const reply = await app.inject({
    method, url: '/api/v1' + path, ...(payload && { payload }),
    headers: { origin: f.origin, cookie: user.cookie, 'x-csrf-token': user.csrf,
      ...(operation && { 'idempotency-key': operation }) },
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status >= 400) expect(reply.body).not.toMatch(/读数时点|第 10 分钟|本次共|下次计划|24\.0050|对照计时记录/)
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
    if (isDeepStrictEqual(input, { context: '', items: competing.map(text => ({ kind: 'text', text })) })) {
      return competingAnswer
    }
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

async function experiment(mode: 'linked' | 'partial' | 'competing') {
  const lines = mode === 'competing' ? competing : frozen.lines
  const { sourceId } = await create<SourceReceipt>('/sources', { kind: 'text', text: lines.join('\n') })
  const { version } = await create<SourceReceipt>('/sources/' + sourceId + '/versions',
    { baseVersion: 1, change: { kind: 'note', note: '核对文字版本' } })
  expect(version).toBe(2)
  const { scope, renderedInputs } = buildTextLineScope({ lines, sourceId, version, modelId: model.modelId })
  const refs = scope.sourceRefs
  // Whole v2, another v2 range and the exact range on v1 must not suffice.
  const sourceRefs = mode === 'partial'
    ? [refs[0]!, { sourceId, version }, { ...refs[1]!, version: 1 }, refs[2]!] : refs
  const record = { kind: 'experiment', execution: 'ended', confirmExecution: true, body: '合成计时记录', sourceRefs }
  const empty: RecordBindings = { fields: [plan, duration, point].map(fieldVersionId => ({ fieldVersionId })) }
  const first = await create<RecordReceipt>('/records', { record, bindings: empty })
  expect(first.runId).toBeTruthy()
  const path = '/records/' + first.recordId
  const before = structuredClone(empty)
  before.fields[2]!.entry = {
    fieldVersionId: point, role: 'actual', status: 'confirmed', disputed: false, runId: first.runId!,
    value: { kind: 'quantity', raw: '10.00', unit: '分钟' }, evidence: [refs[0]!],
  }
  const target = (await send('PATCH', path, 200, {
    baseVersion: first.version, reason: '保留人工精度', bindings: before,
  })).json<RecordReceipt>()
  async function fields(at: RecordReceipt, history = false) {
    const reply = await send('GET', path + '/fields' + (history ? '?version=' + at.version : ''), 200)
    const detail = reply.json<BindingDetail>()
    expect(detail).toMatchObject({ recordId: at.recordId, version: at.version, revisionId: at.revisionId })
    return detail.bindings
  }
  async function review() {
    const selection: PreviewRequest = { ...scope, targetVersions: [{ recordId: target.recordId, version: target.version }] }
    const priorCalls = calls
    const preview = (await send('POST', '/ai/previews', 200, selection, null)).json<ModelPreview>()
    expect(preview.renderedInputs).toEqual(renderedInputs)
    expect(calls).toBe(priorCalls)
    let job = (await send('POST', '/ai/jobs', 202, {
      previewId: preview.previewId, scopeDigest: preview.scopeDigest,
    })).json<ModelJob>()
    while (job.status === 'running' || job.status === 'queued') {
      await setImmediate()
      job = (await send('GET', '/jobs/' + job.jobId, 200)).json<ModelJob>()
    }
    expect(job.status).toBe('succeeded')
    expect(calls).toBe(priorCalls + 1)
    const base = '/ai/jobs/' + job.jobId
    const result = (await send('POST', base + '/review', 200, selection, null)).json<ModelSuggestions>()
    const roles = mode === 'competing' ? ['timepoint', 'duration', 'duration'] : ['timepoint', 'duration', 'plan']
    expect(result.suggestions).toMatchObject(lines.map((value, i) => ({
      value, role: roles[i], uncertain: false, sourceRefs: [refs[i]],
    })))
    const options = (await send('POST', base + '/fields', 200, selection, null)).json<ReviewFields>()
    expect(matchesReviewFields(options, job.jobId, selection, result)).toBe(true)
    expect(options.target).toEqual(target)
    const durationCell = (i: number) => ({ suggestionId: result.suggestions[i]!.id, fieldVersionId: duration })
    const body: FieldCorrection = { scope: selection, decision: {
      action: 'correct', ...durationCell(1), raw: '24.0050', reason: '对照计时记录后更正', confirmed: true,
    } }
    const url = base + '/correct'
    const correct = async (key: string) => (await send('POST', url, 200, body, key)).json<RecordReceipt>()
    async function reject(change: object, code: string, key: string | null = randomUUID()) {
      const payload = { scope: selection, decision: { ...body.decision, ...change } }
      const response = await send('POST', url, code === 'INVALID_INPUT' ? 400 : 409, payload, key)
      expect(response.json().error.code).toBe(code)
    }
    return { body, url, correct, reject, pairs: options.pairs, durationCell, result, base, jobId: job.jobId }
  }
  return { target, before, path, fields, review, refs }
}

test('AC24 · only the explicit human duration is committed once, undo and restore keep the exact quote in K7', phase(async () => {
  const { target, before, fields, review, refs, path } = await experiment('linked')
  const { body, url, correct, reject, pairs, durationCell, base, result, jobId } = await review()
  const dispatched = calls
  const timing = { suggestionId: result.suggestions[0]!.id, fieldVersionId: point }
  expect(pairs).toContainEqual({ ...durationCell(1), state: 'new' })
  expect(pairs).toContainEqual({ ...timing, state: 'same' })
  await send('POST', url, 404, body, randomUUID(), f.beta)
  await reject({}, 'INVALID_INPUT', null)
  for (const patch of [
    { confirmed: false }, { reason: ' ' }, { raw: '' }, { raw: '25' }, { raw: '25.000' },
    { raw: '+2.5e1' }, { raw: '25 分钟' }, { raw: '未读清' }, { evidence: [refs[0]] },
  ]) await reject(patch, 'INVALID_INPUT')
  await reject({ fieldVersionId: point }, 'STALE_PREVIEW')
  await reject(timing, 'STALE_PREVIEW')
  expect(await fields(target)).toStrictEqual(before)
  const raw = (await send('GET', base + '/suggestions', 200)).json<ModelSuggestions>()
  expect(raw.suggestions).toContainEqual(expect.objectContaining({ value: frozen.lines[1], sourceRefs: [refs[1]] }))

  const key = randomUUID()
  const saved = await correct(key)
  expect(saved).toMatchObject({ recordId: target.recordId, runId: target.runId, version: target.version + 1 })
  expect(await correct(key)).toStrictEqual(saved)
  await reject({ raw: '24.005' }, 'OPERATION_REUSED', key)
  await reject({ reason: '修改理由' }, 'OPERATION_REUSED', key)
  await reject({}, 'VERSION_CONFLICT')
  const corrected = structuredClone(before)
  corrected.fields[1]!.entry = {
    fieldVersionId: duration, role: 'actual', status: 'confirmed', disputed: false, runId: target.runId!,
    value: { kind: 'quantity', raw: '24.0050', unit: '分钟' }, evidence: [refs[1]!],
  }
  expect(await fields(saved)).toStrictEqual(corrected)
  expect(await fields(target, true)).toStrictEqual(before)
  const reason = '人工更正：对照计时记录后更正'
  const { rows } = await f.owner.query(
    'SELECT a.payload,a.result,r.operation_id AS child,c.payload AS edit,c.result AS receipt FROM operations a ' +
    'JOIN revisions r ON r.space_id=a.space_id AND r.id=$3 JOIN operations c ON (r.space_id,r.operation_id)=(c.space_id,c.operation_id) ' +
    'WHERE a.space_id=$1 AND a.operation_id=$2', [f.alpha.spaceId, key, saved.revisionId])
  expect(rows).toHaveLength(1)
  expect(rows[0].child).not.toBe(key)
  const digest = (text: string) => createHash('sha256').update(text).digest('hex')
  expect(rows[0]).toEqual({
    child: rows[0].child, result: { record: saved, childOperationId: rows[0].child },
    payload: { scopeHash: expect.stringMatching(/^[a-f0-9]{64}$/), ...durationCell(1), action: 'correct', confirmed: true,
      rawHash: digest(body.decision.raw), reasonHash: digest(body.decision.reason) },
    edit: { baseVersion: target.version, reason, bindings: corrected }, receipt: saved,
  })
  // The old job is no longer current. The original quote must remain unchanged in storage.
  await send('GET', base + '/suggestions', 409)
  const stored = await f.owner.query('SELECT suggestions FROM model_jobs WHERE space_id=$1 AND id=$2',
    [f.alpha.spaceId, jobId])
  expect(stored.rows).toEqual([{ suggestions: raw }])

  const revision = '/revisions/' + saved.revisionId
  const impact = (await send('GET', revision + '/impact', 200)).json()
  expect(impact).toMatchObject({ blocked: null, compensationRequired: false })
  const undone = (await send('POST', revision + '/undo', 200, {
    preview: impact.preview, baseVersion: saved.version, reason: '撤销本次核对',
  })).json<{ items: RecordReceipt[] }>().items[0]!
  expect(undone).toMatchObject({ version: saved.version + 1, runId: target.runId })
  expect(await correct(key)).toStrictEqual(saved)
  expect(await fields(undone)).toStrictEqual(before)
  expect(await fields(saved, true)).toStrictEqual(corrected)
  const restored = (await send('POST', revision + '/restore', 200, {
    baseVersion: undone.version, reason: '按已核对的修订恢复',
  })).json<RecordReceipt>()
  expect(restored).toMatchObject({ version: undone.version + 1, runId: target.runId })
  expect(await fields(restored)).toStrictEqual(corrected)
  expect((await send('GET', path + '/revisions', 200)).json().items).toMatchObject([
    { action: 'create' }, { action: 'edit' }, { action: 'edit', reason, revisionId: saved.revisionId },
    { action: 'undo', undoes: saved.revisionId }, { action: 'restore', restores: saved.revisionId,
      snapshot: { body: '合成计时记录', sourceRefs: refs } },
  ])
  expect(calls).toBe(dispatched)

  const inventory = await business(f, f.alpha, ({ db }) => readInventory(db, f.root, lifetime.signal))
  const { mapped, plan: ids } = prepareInventory(inventory, new Map())
  const history = mapped.records.revisions.filter(r => r.snapshot.recordId === ids.remap('record', target.recordId))
  const revisionId = ids.remap('revision', saved.revisionId)
  expect(history).toMatchObject([
    { action: 'create' }, { action: 'edit' }, { action: 'edit', reason, snapshot: { revisionId } },
    { action: 'undo', undoes: revisionId }, { action: 'restore', restores: revisionId },
  ])
  const expected = { fields: corrected.fields.map(({ fieldVersionId, entry }) => {
    const id = ids.privateId('fieldVersion', fieldVersionId)
    if (!entry) return { fieldVersionId: id }
    return { fieldVersionId: id, entry: {
      ...entry, fieldVersionId: id, runId: ids.remap('run', target.runId!),
      evidence: entry.evidence.map(ref => ({ ...ref, sourceId: ids.remap('source', ref.sourceId) })),
    } }
  }) }
  expect(history[2]!.bindings).toEqual(expected)
  expect(history[3]!.bindings).toEqual(history[1]!.bindings)
  expect(history[4]!.bindings).toEqual(expected)
  const ref = history[4]!.bindings!.fields[1]!.entry!.evidence[0]!
  const source = mapped.sources.versions.find(row => row.detail.sourceId === ref.sourceId && row.detail.version === ref.version)
  const original = source?.detail.source
  if (original?.kind !== 'text' || ref.locator?.kind !== 'text') throw new Error('Lost K7 original text')
  expect(Array.from(original.text).slice(ref.locator.start, ref.locator.end).join('')).toBe('本次共 25 分钟')
}))

test('correction rejects a whole source, a different v2 range and the same excerpt on v1', phase(async () => {
  const { target, before, fields, review } = await experiment('partial')
  const { pairs, durationCell, reject } = await review()
  expect(pairs).toContainEqual({ ...durationCell(1), state: 'new' })
  await reject({}, 'REVIEW_LINK_REQUIRED')
  expect(await fields(target)).toStrictEqual(before)
}))

test('G22 · neither competing duration becomes writable through an explicit human correction', phase(async () => {
  const { target, before, fields, review } = await experiment('competing')
  const { pairs, durationCell, reject } = await review()
  for (const i of [1, 2]) {
    const cell = durationCell(i)
    expect(pairs).toContainEqual({ ...cell, state: 'conflict' })
    await reject(cell, 'STALE_PREVIEW')
  }
  expect(await fields(target)).toStrictEqual(before)
}))
