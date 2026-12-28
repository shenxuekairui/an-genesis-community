import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { Preferences } from '../../contracts/identity.ts'
import type { ModelPreview } from '../../contracts/model-preview.ts'
import type { ModelSuggestions } from '../../contracts/model-suggestions.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { createServer } from '../../server/src/app.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { sourceFixture } from './source-fixture.ts'

const app = createServer()
const model = { modelId: 'synthetic.review', service: '合成本机服务', name: '合成复核', text: true, vision: false }
const value = '试样呈淡蓝色'
let fixture: Awaited<ReturnType<typeof sourceFixture>>
let calls = 0

async function send(method: 'GET' | 'POST' | 'PATCH', path: string, status: number | readonly number[], payload?: object,
  key: string | null = randomUUID(), actor = fixture.alpha) {
  const reply = await app.inject({ method, url: '/api/v1' + path,
    headers: { cookie: actor.cookie, 'x-csrf-token': actor.csrf, origin: fixture.origin,
      ...(method !== 'GET' && key && { 'idempotency-key': key }) },
    ...(payload && { payload }) })
  const expected = typeof status === 'number' ? [status] : status
  const code = reply.statusCode >= 400 ? reply.json().error.code : ''
  expect(expected, method + ' ' + path + ' ' + code).toContain(reply.statusCode)
  if (reply.statusCode >= 400) expect(reply.body).not.toContain(value)
  return reply
}

beforeAll(async () => {
  fixture = await sourceFixture()
  const { pool, origin, limits, storage } = fixture
  const deployments = createDeployments([{ model, revision: 'local-v1', adapter: async () => {
    calls++
    return JSON.stringify({ transcript: value,
      suggestions: [{ inputIndices: [0], role: 'observation', value, reason: '观察原文', uncertain: false }] })
  } }])
  await app.register(identityRoutes, { prefix: '/api/v1', pool, origin, limits, storage, deployments })
  await app.ready()
  const pref = (await send('GET', '/preferences', 200)).json<Preferences>()
  await send('PATCH', '/preferences', 200, { baseVersion: pref.version, aiEnabled: true, textModelId: model.modelId })
})

afterAll(async () => {
  try {
    await app.close()
    if (fixture) {
      const space = [fixture.alpha.spaceId]
      await fixture.owner.query('DELETE FROM model_jobs WHERE space_id=$1', space)
      await fixture.owner.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=$1 AND field_bindings IS NOT NULL', space)
      await fixture.owner.query('DELETE FROM field_versions WHERE space_id=$1', space)
    }
  } finally { await fixture?.close() }
})

async function prepare(kind: 'new' | 'conflict' | 'unlinked' | 'same') {
  const before = calls
  const { sourceId, version } = (await send('POST', '/sources', 201, {
    kind: 'text', text: '🧪' + value + '另一段',
  })).json<SourceReceipt>()
  const ref = { sourceId, version, locator: { kind: 'text', start: 1, end: 1 + Array.from(value).length } }
  const { fieldVersionId } = (await send('POST', '/field-definitions', 201, { definition: {
    label: '试样颜色', subject: '合成试样', method: '目视', meaning: '观察时的颜色',
    role: 'observation', input: { kind: 'text' },
  } })).json<FieldVersion>()
  const entry = { fieldVersionId, role: 'observation', status: 'confirmed', disputed: false,
    value: { kind: 'text', raw: kind === 'same' ? value : '无色' }, evidence: [ref] }
  const target = (await send('POST', '/records', 201, {
    record: { kind: 'note', body: '人工正文', sourceRefs: kind === 'unlinked' ? [{ sourceId, version }] : [ref] },
    bindings: { fields: [{ fieldVersionId, ...((kind === 'conflict' || kind === 'same') && { entry }) }] },
  })).json<RecordReceipt>()
  const scope = { modelId: model.modelId, context: '仅作本轮授权，不留存', sourceRefs: [ref],
    targetVersions: [{ recordId: target.recordId, version: target.version }] }
  const { previewId, scopeDigest } = (await send('POST', '/ai/previews', 200, scope, null)).json<ModelPreview>()
  const { jobId } = (await send('POST', '/ai/jobs', 202, { previewId, scopeDigest })).json<{ jobId: string }>()
  await expect.poll(async () => (await send('GET', '/jobs/' + jobId, 200)).json().status).toBe('succeeded')
  const path = '/ai/jobs/' + jobId
  const review = (await send('POST', path + '/review', 200, scope)).json<ModelSuggestions>()
  expect(review.suggestions[0]?.value).toBe(value)
  const decision = { suggestionId: review.suggestions[0]!.id, fieldVersionId,
    action: kind === 'conflict' ? 'flag' : 'accept', reason: '核对原始观察' }
  const fields = (await send('POST', path + '/fields', 200, scope)).json()
  expect(fields.pairs).toEqual([{ suggestionId: decision.suggestionId, fieldVersionId,
    state: kind === 'unlinked' ? 'new' : kind }])
  expect(calls).toBe(before + 1)
  return { target, path: path + '/adopt', body: { scope, decision }, entry, ref }
}

test('精确授权的单条采纳同键并发只写一次，回应丢失可重放，旧版与异号均拒绝', async () => {
  const { target, path, body, ref } = await prepare('new')
  const sent = calls
  const key = randomUUID()
  await send('POST', path, 400, body, null)
  await send('POST', path, 400, { ...body, decision: { ...body.decision, value: '替换' } })
  await send('POST', path, 409, { ...body, scope: { ...body.scope, context: '异文' } })
  await send('POST', path, 404, body, key, fixture.beta)
  const post = async () => (await send('POST', path, 200, body, key)).json<RecordReceipt>()
  const [saved, replay] = await Promise.all([post(), post()])
  expect(saved).toStrictEqual(replay)
  expect(saved).toMatchObject({ recordId: target.recordId, version: 2 })
  const record = '/records/' + target.recordId
  const fields = (await send('GET', record + '/fields', 200)).json()
  expect(fields.bindings.fields[0].entry).toMatchObject({ status: 'confirmed', disputed: false,
    evidence: [ref], value: { kind: 'text', raw: value } })
  await send('POST', path, 409, body)
  await send('POST', path, 409, { ...body, decision: { ...body.decision, reason: '改动理由' } }, key)
  await send('POST', path, 409, { ...body, scope: { ...body.scope, context: '更换范围' } }, key)
  const { rows: [row] } = await fixture.owner.query('SELECT payload, result FROM operations WHERE space_id=$1 AND operation_id=$2',
    [fixture.alpha.spaceId, key])
  for (const token of [body.scope.context, body.decision.reason, value]) expect(JSON.stringify(row)).not.toContain(token)
  expect(row.result.childOperationId).toBeTruthy()
  const revision = '/revisions/' + saved.revisionId
  const impact = (await send('GET', revision + '/impact', 200)).json()
  const inverse = { baseVersion: 2, reason: '本次撤销', preview: impact.preview }
  const undoId = randomUUID()
  const undo = async () => (await send('POST', revision + '/undo', 200, inverse, undoId)).json()
  expect((await undo()).items).toEqual((await undo()).items)
  expect(await post()).toEqual(saved)
  const restored = (await send('GET', record + '/fields', 200)).json()
  expect(restored.version).toBe(3)
  expect(restored.bindings.fields).toEqual([{ fieldVersionId: body.decision.fieldVersionId }])
  expect(calls).toBe(sent)
})

test('同一建议异键并发采纳只留胜方一版，分别重试不改理由和精确依据', async () => {
  const { target, path, body, ref } = await prepare('new')
  const sent = calls
  const attempts = ['核对观察记录后采纳', '对照试样颜色后采纳'].map(reason => ({
    key: randomUUID(), payload: { ...body, decision: { ...body.decision, reason } },
  }))
  const deliveries = await Promise.allSettled(attempts.map(({ key, payload }) =>
    send('POST', path, [200, 409], payload, key)))
  const replies = deliveries.map(result => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
  expect(replies.map(reply => reply.statusCode).sort()).toEqual([200, 409])
  const index = replies.findIndex(reply => reply.statusCode === 200)
  const winner = attempts[index]!, loser = attempts[1 - index]!
  const saved = replies[index]!.json<RecordReceipt>()
  expect(saved).toMatchObject({ recordId: target.recordId, version: 2 })
  expect(replies[1 - index]!.json().error.code).toBe('VERSION_CONFLICT')

  const record = '/records/' + target.recordId
  async function checkRevision() {
    const history = (await send('GET', record + '/revisions', 200)).json()
    expect(history.items).toHaveLength(2)
    expect(history.items).toMatchObject([
      { action: 'create', snapshot: { ...target, sourceRefs: [ref] } },
      { action: 'edit', reason: winner.payload.decision.reason, snapshot: { ...saved, sourceRefs: [ref] } },
    ])
    const fields = (await send('GET', record + '/fields', 200)).json()
    expect(fields).toMatchObject(saved)
    const { fieldVersionId } = body.decision
    expect(fields.bindings).toStrictEqual({ fields: [{ fieldVersionId, entry: {
      fieldVersionId, role: 'observation', status: 'confirmed', disputed: false,
      evidence: [ref], value: { kind: 'text', raw: value },
    } }] })
  }
  await checkRevision()
  expect((await send('POST', path, 200, winner.payload, winner.key)).json()).toStrictEqual(saved)
  expect((await send('POST', path, 409, loser.payload, loser.key)).json().error.code).toBe('VERSION_CONFLICT')
  await checkRevision()
  expect(calls).toBe(sent)
})

test('不同观察不能覆盖确认值，明确标记争议保留原值', async () => {
  const { target, path, body, entry } = await prepare('conflict')
  await send('POST', path, 409, { ...body, decision: { ...body.decision, action: 'accept' } })
  await send('POST', path, 200, body)
  const result = (await send('GET', '/records/' + target.recordId + '/fields', 200)).json()
  expect(result.bindings.fields[0].entry).toEqual({ ...entry, disputed: true })
})

test('只关联整份来源不能代替精确片段，失败不产生修订', async () => {
  const { target, path, body } = await prepare('unlinked')
  expect((await send('POST', path, 409, body)).json().error.code).toBe('REVIEW_LINK_REQUIRED')
  expect((await send('GET', '/records/' + target.recordId + '/fields', 200)).json().version).toBe(1)
})

test('已含相同观察与证据只留决定回执，不创建空修订', async () => {
  const { target, path, body } = await prepare('same')
  const id = randomUUID()
  for (let i = 0; i < 2; i++) expect((await send('POST', path, 200, body, id)).json()).toEqual(target)
  expect((await send('GET', '/records/' + target.recordId + '/fields', 200)).json().version).toBe(1)
})
