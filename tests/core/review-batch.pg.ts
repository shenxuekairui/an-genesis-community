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
import type { BatchAdoption } from '../../contracts/review-adoption.ts'
import { matchesReviewFields, type ReviewFields } from '../../contracts/review-fields.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { createServer } from '../../server/src/app.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { ALL_SIX_TIME_PERMUTATIONS, buildTextLineScope } from '../scenarios/c/normalize/fixtures.ts'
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
  if (operation) keys.add(operation)
  const reply = await app.inject({
    method, url: '/api/v1' + path, ...(payload && { payload }),
    headers: { origin: f.origin, cookie: user.cookie, 'x-csrf-token': user.csrf,
      ...(operation && { 'idempotency-key': operation }) },
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status >= 400) expect(reply.body).not.toMatch(/读数时点|第 10 分钟|本次共|下次计划/)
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
  const target = await create<RecordReceipt>('/records', { record, bindings: empty })
  expect(target.runId).toBeTruthy()
  const path = '/records/' + target.recordId
  async function fields(at: RecordReceipt, history = false) {
    const reply = await send('GET', path + '/fields' + (history ? '?version=' + at.version : ''), 200)
    const detail = reply.json<BindingDetail>()
    expect(detail).toMatchObject({ recordId: at.recordId, version: at.version, revisionId: at.revisionId })
    return detail.bindings
  }
  async function review(at = target) {
    const selection: PreviewRequest = { ...scope, targetVersions: [{ recordId: at.recordId, version: at.version }] }
    const before = calls
    const preview = (await send('POST', '/ai/previews', 200, selection, null)).json<ModelPreview>()
    expect(preview.renderedInputs).toEqual(renderedInputs)
    expect(calls).toBe(before)
    let job = (await send('POST', '/ai/jobs', 202, {
      previewId: preview.previewId, scopeDigest: preview.scopeDigest,
    })).json<ModelJob>()
    while (job.status === 'running' || job.status === 'queued') {
      await setImmediate()
      job = (await send('GET', '/jobs/' + job.jobId, 200)).json<ModelJob>()
    }
    expect(job.status).toBe('succeeded')
    expect(calls).toBe(before + 1)
    const base = '/ai/jobs/' + job.jobId
    const result = (await send('POST', base + '/review', 200, selection, null)).json<ModelSuggestions>()
    const roles = mode === 'competing' ? ['timepoint', 'duration', 'duration'] : ['timepoint', 'duration', 'plan']
    expect(result.suggestions).toMatchObject(lines.map((value, i) => ({
      value, role: roles[i], uncertain: false, sourceRefs: [refs[i]],
    })))
    const options = (await send('POST', base + '/fields', 200, selection, null)).json<ReviewFields>()
    expect(matchesReviewFields(options, job.jobId, selection, result)).toBe(true)
    expect(options.target).toEqual(at)
    const choose = (index: number, fieldVersionId: string) => ({ suggestionId: result.suggestions[index]!.id, fieldVersionId })
    const time = choose(0, point), elapsed = choose(1, duration), third = choose(2, mode === 'competing' ? duration : plan)
    const body: BatchAdoption = { scope: selection, decision: {
      choices: [time, elapsed], reason: '按原文核对读数时点和实际时长', confirmed: true,
    } }
    const change = (patch: object) => ({ scope: selection, decision: { ...body.decision, ...patch } })
    const url = base + '/adopt-batch'
    const adopt = async (key: string) => (await send('POST', url, 200, body, key)).json<RecordReceipt>()
    async function reject(payload: object, code: string, key: string | null = randomUUID()) {
      const response = await send('POST', url, code === 'INVALID_INPUT' ? 400 : 409, payload, key)
      expect(response.json().error.code).toBe(code)
    }
    return { body, change, url, adopt, reject, time, elapsed, third, pairs: options.pairs }
  }
  return { target, empty, path, fields, review, refs }
}

test('AC24 two chosen new cells append one K3 revision, replay once and undo as a unit', phase(async () => {
  const { target, empty, path, fields, review, refs } = await experiment('linked')
  const { body, change, url, adopt, reject, time, elapsed, third, pairs } = await review()
  const dispatched = calls
  for (const pair of [time, elapsed, third]) expect(pairs).toContainEqual({ ...pair, state: 'new' })
  await send('POST', url, 404, body, randomUUID(), f.beta)
  await reject(body, 'INVALID_INPUT', null)
  for (const patch of [
    { confirmed: false }, { reason: ' ' }, { choices: [time, time] },
    { choices: [time, { ...elapsed, fieldVersionId: point }] },
    { choices: [time, { ...elapsed, suggestionId: time.suggestionId }] },
    { choices: [time, { ...elapsed, value: '25' }] },
  ]) await reject(change(patch), 'INVALID_INPUT')
  await reject(change({ choices: [time, third] }), 'STALE_PREVIEW')
  await reject(change({ choices: [{ ...time, fieldVersionId: duration }, { ...elapsed, fieldVersionId: point }] }),
    'STALE_PREVIEW')
  expect(await fields(target)).toEqual(empty)

  const key = randomUUID()
  const deliveries = await Promise.allSettled([adopt(key), adopt(key)])
  const successful = deliveries.map(result => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
  const saved = successful[0]!
  expect(saved).toMatchObject({ recordId: target.recordId, runId: target.runId, version: target.version + 1 })
  expect(successful[1]).toStrictEqual(saved)
  await reject(change({ reason: '修改理由' }), 'OPERATION_REUSED', key)
  await reject(body, 'VERSION_CONFLICT')
  const entry = (fieldVersionId: string, raw: string, i: number) => ({
    fieldVersionId, role: 'actual' as const, status: 'confirmed' as const, disputed: false, runId: target.runId!,
    evidence: [refs[i]!], value: { kind: 'quantity' as const, raw, unit: '分钟' },
  })
  const expected: RecordBindings = { fields: [
    { fieldVersionId: plan }, { fieldVersionId: duration, entry: entry(duration, '25', 1) },
    { fieldVersionId: point, entry: entry(point, '10', 0) },
  ] }
  expect(await fields(target, true)).toEqual(empty)
  expect(await fields(saved)).toStrictEqual(expected)
  const { rows } = await f.owner.query(
    'SELECT a.payload, a.result, r.operation_id AS child, c.payload AS edit, c.result AS receipt FROM operations a ' +
    'JOIN revisions r ON r.space_id=a.space_id AND r.id=$3 JOIN operations c ON (r.space_id,r.operation_id)=(c.space_id,c.operation_id) ' +
    'WHERE a.space_id=$1 AND a.operation_id=$2', [f.alpha.spaceId, key, saved.revisionId])
  expect(rows).toHaveLength(1)
  expect(rows[0].child).not.toBe(key)
  expect(rows[0]).toEqual({
    child: rows[0].child, result: { record: saved, childOperationId: rows[0].child },
    payload: { scopeHash: expect.stringMatching(/^[a-f0-9]{64}$/), choices: [time, elapsed], confirmed: true,
      reasonHash: createHash('sha256').update(body.decision.reason).digest('hex') },
    edit: { baseVersion: target.version, reason: body.decision.reason, bindings: expected }, receipt: saved,
  })
  const revision = '/revisions/' + saved.revisionId
  const impact = (await send('GET', revision + '/impact', 200)).json()
  expect(impact).toMatchObject({ blocked: null, compensationRequired: false })
  const undo = (await send('POST', revision + '/undo', 200, {
    preview: impact.preview, baseVersion: saved.version, reason: '撤销整组时间核对',
  })).json<{ items: RecordReceipt[] }>()
  expect(undo.items).toMatchObject([{ recordId: target.recordId, version: 3, runId: target.runId }])
  expect(await fields(undo.items[0]!)).toEqual(empty)
  expect(await adopt(key)).toStrictEqual(saved)
  expect(await fields(saved, true)).toStrictEqual(expected)
  expect((await send('GET', path + '/revisions', 200)).json().items).toMatchObject([
    { action: 'create' }, { action: 'edit', reason: body.decision.reason },
    { action: 'undo', undoes: saved.revisionId, snapshot: { body: '合成计时记录', sourceRefs: refs } },
  ])
  expect(calls).toBe(dispatched)
}))

test('a missing precise link rolls back both choices, linking requires a fresh targeted review', phase(async () => {
  const { target, empty, fields, review, refs } = await experiment('partial')
  const prior = await review()
  await prior.reject(prior.body, 'REVIEW_LINK_REQUIRED')
  expect(await fields(target)).toEqual(empty)
  const linked = (await send('POST', '/record-commands', 200, {
    action: 'reference', targets: [{ id: target.recordId, baseVersion: target.version }], sourceRefs: [refs[1]],
  })).json<{ items: RecordReceipt[] }>().items[0]!
  await prior.reject(prior.body, 'VERSION_CONFLICT')
  const fresh = await review(linked)
  const saved = await fresh.adopt(randomUUID())
  expect(saved.version).toBe(linked.version + 1)
  const bindings = await fields(saved)
  expect(bindings?.fields[1]?.entry?.evidence).toEqual([refs[1]])
  expect(bindings?.fields[2]?.entry?.evidence).toEqual([refs[0]])
}))

test('a matching confirmed duration is not a new cell and does not permit a partial batch', phase(async () => {
  const { path, target, fields, review, refs } = await experiment('linked')
  const retained: RecordBindings = { fields: [
    { fieldVersionId: plan },
    { fieldVersionId: duration, entry: {
      fieldVersionId: duration, role: 'actual', status: 'confirmed', disputed: false, runId: target.runId!,
      value: { kind: 'quantity', raw: '25.00', unit: '分钟' }, evidence: [refs[1]!],
    } },
    { fieldVersionId: point },
  ] }
  const current = (await send('PATCH', path, 200, { baseVersion: 1, reason: '保留人工精度', bindings: retained })).json<RecordReceipt>()
  const { pairs, elapsed, reject, body } = await review(current)
  expect(pairs).toContainEqual({ ...elapsed, state: 'same' })
  await reject(body, 'STALE_PREVIEW')
  expect(await fields(current)).toEqual(retained)
}))

test('G22 an unselected competing duration blocks either attempted pair on the full column', phase(async () => {
  const { target, empty, fields, review } = await experiment('competing')
  const { pairs, time, elapsed, third, reject, change, body } = await review()
  expect(pairs).toContainEqual({ ...time, state: 'new' })
  for (const cell of [elapsed, third]) expect(pairs).toContainEqual({ ...cell, state: 'conflict' })
  await reject(body, 'STALE_PREVIEW')
  await reject(change({ choices: [time, third] }), 'STALE_PREVIEW')
  expect(await fields(target)).toEqual(empty)
}))
