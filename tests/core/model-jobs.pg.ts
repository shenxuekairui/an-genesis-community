import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { Check } from '@sinclair/typebox/value'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Preferences } from '../../contracts/identity.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { modelJob, type ModelJob } from '../../contracts/model-job.ts'
import { modelPreview, type ModelPreview, type PreviewRequest, type RenderedInputs } from '../../contracts/model-preview.ts'
import { isModelSuggestions, type ModelSuggestions } from '../../contracts/model-suggestions.ts'
import { createServer } from '../../server/src/app.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { sourceFixture } from './source-fixture.ts'
import { digest } from '../../server/src/identity/secrets.ts'
import * as materials from '../../server/src/ai/materials.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Call = { input: RenderedInputs, finish: (text: string) => void }
const model = { modelId: 'synthetic.text', service: '合成本地服务', name: '合成文字', text: true, vision: false }
const revision = 'internal-job-revision'
const selected = '观察🧪'
const answer = JSON.stringify({
  transcript: selected,
  suggestions: [{ inputIndices: [0], role: 'observation', value: selected, reason: '原文', uncertain: false }],
})
const app = createServer()
const calls: Call[] = []
let fixture: Fixture
let scope: PreviewRequest

beforeAll(async () => {
  fixture = await sourceFixture()
  const { pool, origin, limits, storage } = fixture
  const deployments = createDeployments([{
    model, revision,
    // An intentionally uncooperative provider. Cancellation and suppression of
    // late results must be enforced by the host even if this promise succeeds.
    adapter: input => new Promise<string>(finish => calls.push({ input: structuredClone(input), finish })),
  }])
  await app.register(identityRoutes, { prefix: '/api/v1', pool, origin, limits, storage, deployments })
  await app.ready()
  expect((await request('GET', '/models', 200)).json()).toStrictEqual({ items: [model] })
  await toggle(true, fixture.beta)
})

beforeEach(async () => {
  calls.length = 0
  await toggle(true)
  const receipt = (await request('POST', '/sources', 201, {
    kind: 'text', text: '甲' + selected + '未选原文',
  })).json<SourceReceipt>()
  scope = {
    modelId: model.modelId, context: '手选上下文', targetVersions: [],
    sourceRefs: [{ sourceId: receipt.sourceId, version: receipt.version, locator: { kind: 'text', start: 1, end: 4 } }],
  }
})

afterEach(() => {
  for (const call of calls) call.finish(answer)
})

afterAll(async () => {
  try {
    await app.close()
    if (fixture) await fixture.owner.query('DELETE FROM model_jobs WHERE space_id IN ($1,$2)',
      [fixture.alpha.spaceId, fixture.beta.spaceId])
  } finally { await fixture?.close() }
})

async function request(method: 'GET' | 'POST' | 'PATCH', path: string, status: number,
  payload?: object, actor = fixture.alpha, key: string | null = randomUUID()) {
  const reply = await app.inject({
    method, url: '/api/v1' + path,
    headers: { origin: fixture.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(method !== 'GET' && path !== '/ai/previews' && key && { 'idempotency-key': key }) },
    ...(payload && { payload }),
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  const hidden = [revision, actor.cookie.split('=')[1], actor.csrf, fixture.admin.password, '未选原文']
  expect(hidden.some(v => v && reply.body.includes(v))).toBe(false)
  if (status >= 400) {
    expect(reply.body.includes(selected)).toBe(false)
    expect(reply.json()).toMatchObject({ error: { code: expect.any(String) } })
  }
  return reply
}

async function toggle(aiEnabled: boolean, actor = fixture.alpha) {
  const { version } = (await request('GET', '/preferences', 200, undefined, actor)).json<Preferences>()
  const patch = { baseVersion: version, aiEnabled, textModelId: model.modelId }
  const saved = await request('PATCH', '/preferences', 200, patch, actor)
  expect(saved.json()).toMatchObject({ aiEnabled, textModelId: model.modelId })
}

async function proof(input = scope) {
  const preview = (await request('POST', '/ai/previews', 200, input)).json<ModelPreview>()
  expect(Check(modelPreview, preview)).toBe(true)
  expect(preview.modelId).toBe(input.modelId)
  expect(preview.renderedInputs).toStrictEqual({ context: input.context, items: [{ kind: 'text', text: selected }] })
  return { previewId: preview.previewId, scopeDigest: preview.scopeDigest }
}

const path = (id: string) => '/jobs/' + id
const suggestions = (id: string) => '/ai/jobs/' + id + '/suggestions'
async function job(method: 'POST' | 'GET', url: string, status: number, body?: object, key = randomUUID()) {
  const value = (await request(method, url, status, body, fixture.alpha, key)).json<ModelJob>()
  expect(Check(modelJob, value)).toBe(true)
  expect(value.modelId).toBe(model.modelId)
  return value
}

async function delivered(index = 0) {
  await expect.poll(() => calls.length).toBe(index + 1)
  const call = calls[index]!
  expect(call.input).toStrictEqual({ context: scope.context, items: [{ kind: 'text', text: selected }] })
  return call
}

async function terminal(id: string) {
  await expect.poll(async () => (await job('GET', path(id), 200)).status)
    .toMatch(/^(failed|succeeded|cancelled)$/)
  const result = await job('GET', path(id), 200)
  expect(result.jobId).toBe(id)
  return result
}

async function published(id: string) {
  const value = (await request('GET', suggestions(id), 200)).json<ModelSuggestions>()
  expect(isModelSuggestions(value, scope)).toBe(true)
  expect(value).toStrictEqual({
    transcript: selected, suggestions: [{ id: expect.any(String), role: 'observation',
      value: selected, reason: '原文', uncertain: false, sourceRefs: scope.sourceRefs }],
  })
}

test('one confirmed selection dispatches once despite concurrent delivery and remains private', async () => {
  await request('POST', '/ai/jobs', 400, await proof(), fixture.alpha, null)
  const invalid = await proof()
  const changed = (invalid.scopeDigest.startsWith('0') ? '1' : '0') + invalid.scopeDigest.slice(1)
  await request('POST', '/ai/jobs', 400, { ...invalid, scopeDigest: changed })
  const ticket = await proof()
  expect(calls).toHaveLength(0)
  const key = randomUUID()
  const submit = () => job('POST', '/ai/jobs', 202, ticket, key)
  const [created, replay] = await Promise.all([submit(), submit()])
  const { jobId } = created
  expect(replay.jobId).toBe(jobId)
  const call = await delivered()
  await request('POST', '/ai/jobs', 400, ticket)
  await request('POST', '/ai/jobs', 409, { ...ticket, previewId: randomUUID() }, fixture.alpha, key)
  await request('GET', suggestions(jobId), 409)
  await request('GET', path(jobId), 404, undefined, fixture.beta)
  await request('POST', path(jobId) + '/cancel', 404, undefined, fixture.beta)
  call.finish(answer)
  expect((await terminal(jobId)).status).toBe('succeeded')
  await published(jobId)
  const review = '/ai/jobs/' + jobId + '/review'
  await request('POST', review, 404, scope, fixture.beta)
  await request('POST', review, 409, { ...scope, context: scope.context + '改' })
  const approved = (await request('POST', review, 200, scope)).json<ModelSuggestions>()
  expect(isModelSuggestions(approved, scope)).toBe(true)
  expect(approved.suggestions).toMatchObject([{ sourceRefs: scope.sourceRefs, value: selected, uncertain: false }])
  expect((await request('POST', review, 200, scope)).json()).toStrictEqual(approved)
  await published(jobId)
  await request('GET', suggestions(jobId), 404, undefined, fixture.beta)
  expect((await submit()).jobId).toBe(jobId)
  expect(calls).toHaveLength(1)
})

test('a completed receipt survives trash, but its suggestions require visible, unchanged targets', async () => {
  const { recordId, version } = (await request('POST', '/records', 201, {
    kind: 'note', body: '合成目标',
  })).json<RecordReceipt>()
  scope.targetVersions = [{ recordId, version }]
  const { jobId } = await job('POST', '/ai/jobs', 202, await proof())
  const call = await delivered()
  call.finish(answer)
  expect((await terminal(jobId)).status).toBe('succeeded')
  await published(jobId)
  const options = '/ai/jobs/' + jobId + '/fields'
  const before = (await request('POST', options, 200, scope)).json()
  expect(before).toMatchObject({ jobId, target: { recordId, version }, fields: [], pairs: [] })
  await request('POST', options, 404, scope, fixture.beta)
  await request('POST', options, 409, { ...scope, targetVersions: [] })
  const preview = (await request('POST', '/trash/preview', 200, { kind: 'record', id: recordId, version })).json()
  const { trashId } = (await request('POST', '/trash', 201, { preview, confirm: true })).json<{ trashId: string }>()
  try {
    await request('GET', suggestions(jobId), 409)
    await request('POST', options, 409, scope)
    expect((await job('GET', path(jobId), 200)).status).toBe('succeeded')
  } finally {
    await request('POST', '/trash/' + trashId + '/restore', 200, { confirm: true })
  }
  await published(jobId)
  await request('PATCH', '/records/' + recordId, 200, { baseVersion: version, changes: { body: '目标修订' } })
  await request('GET', suggestions(jobId), 409)
  await request('POST', options, 409, scope)
  expect(calls).toHaveLength(1)
})

test('cancel commits while the adapter is pending and a late valid answer cannot publish', async () => {
  const { jobId } = await job('POST', '/ai/jobs', 202, await proof())
  const call = await delivered()
  const cancel = path(jobId) + '/cancel'
  await request('POST', cancel, 400, undefined, fixture.alpha, null)
  const key = randomUUID()
  const cancelled = await job('POST', cancel, 200, undefined, key)
  expect(cancelled).toMatchObject({ jobId, status: 'cancelled' })
  call.finish(answer)
  await setImmediate()
  expect(await job('POST', cancel, 200, undefined, key)).toEqual(cancelled)
  expect(await terminal(jobId)).toEqual(cancelled)
  await request('GET', suggestions(jobId), 409)
  expect(calls).toHaveLength(1)
})

test('disabling the selected model during an attempt prevents publication even after re-enabling', async () => {
  const { jobId } = await job('POST', '/ai/jobs', 202, await proof())
  const call = await delivered()
  await toggle(false)
  call.finish(answer)
  expect(await terminal(jobId)).toMatchObject({ status: 'failed', failure: 'scope_changed' })
  await request('GET', suggestions(jobId), 409)
  await request('POST', '/ai/previews', 400, scope)
  await toggle(true)
  await request('GET', suggestions(jobId), 409)
  expect(calls).toHaveLength(1)
})

test('split Unicode in a reply fails promptly without persisting a malformed suggestion', async () => {
  const { jobId } = await job('POST', '/ai/jobs', 202, await proof())
  const call = await delivered()
  call.finish(JSON.stringify({
    transcript: selected, suggestions: [{
      inputIndices: [0], role: 'observation', value: '\uddea观察', reason: '原文\ud83e', uncertain: false,
    }],
  }))
  expect(await terminal(jobId)).toMatchObject({ status: 'failed', failure: 'invalid_response' })
  await request('GET', suggestions(jobId), 409)
  expect(calls).toHaveLength(1)
})

test('failed job retry requires a fresh preview of exactly the same scope and has its own operation key', async () => {
  const first = await proof()
  const { jobId } = await job('POST', '/ai/jobs', 202, first)
  const bad = await delivered()
  bad.finish('{"action":"delete"}')
  expect(await terminal(jobId)).toMatchObject({ status: 'failed', failure: 'invalid_response' })
  await request('GET', suggestions(jobId), 409)
  const retry = path(jobId) + '/retry'
  await request('POST', retry, 400, first)
  await request('POST', retry, 400, await proof(), fixture.alpha, null)
  await request('POST', retry, 400, await proof({ ...scope, context: '其他上下文' }))
  expect(calls).toHaveLength(1)
  const fresh = await proof()
  expect(fresh.previewId).not.toBe(first.previewId)
  const key = randomUUID()
  const second = await job('POST', retry, 202, fresh, key)
  expect(second.retryOf).toBe(jobId)
  expect(second.jobId).not.toBe(jobId)
  const call = await delivered(1)
  expect((await job('POST', retry, 202, fresh, key)).jobId).toBe(second.jobId)
  call.finish(answer)
  expect((await terminal(second.jobId)).status).toBe('succeeded')
  await published(second.jobId)
  await request('GET', suggestions(jobId), 409)
  expect(calls).toHaveLength(2)
})

test('a new source version invalidates pending approval and late results without touching the original', async () => {
  const ref = scope.sourceRefs[0]!
  const revise = (version: number) => request('POST', '/sources/' + ref.sourceId + '/versions', 201, {
    baseVersion: version, change: { kind: 'derive', source: { kind: 'text', text: '丙' + selected + '新版本' } },
  })
  const old = await proof()
  await revise(1)
  await request('POST', '/ai/jobs', 400, old)
  expect(calls).toHaveLength(0)
  ref.version = 2
  const { jobId } = await job('POST', '/ai/jobs', 202, await proof())
  const call = await delivered()
  await revise(2)
  call.finish(answer)
  expect(await terminal(jobId)).toMatchObject({ status: 'failed', failure: 'scope_changed' })
  await request('GET', suggestions(jobId), 409)
})

test('revocation commits failure before a late reply and a fresh session cannot receive it', async () => {
  const response = await app.inject({ method: 'POST', url: '/api/v1/sessions',
    headers: { origin: fixture.origin }, payload: fixture.admin })
  expect(response.statusCode).toBe(200)
  const cookie = response.cookies[0]!
  const other = { ...fixture.alpha, cookie: cookie.name + '=' + cookie.value, csrf: String(response.headers['x-csrf-token']) }
  const grant = (await request('POST', '/ai/previews', 200, scope, other)).json<ModelPreview>()
  const { previewId, scopeDigest } = grant
  const { jobId } = (await request('POST', '/ai/jobs', 202, { previewId, scopeDigest }, other)).json<ModelJob>()
  const call = await delivered()
  await request('POST', '/sessions/logout', 204, undefined, other)
  expect(await terminal(jobId)).toMatchObject({ status: 'failed', failure: 'scope_changed' })
  call.finish(answer)
  await request('GET', path(jobId), 401, undefined, other)
  await request('GET', suggestions(jobId), 409)
})

test('expiry during the last locked source read forbids the first dispatch', async () => {
  const login = await app.inject({ method: 'POST', url: '/api/v1/sessions',
    headers: { origin: fixture.origin }, payload: fixture.admin })
  expect(login.statusCode).toBe(200)
  const cookie = login.cookies[0]!
  const other = { ...fixture.alpha, cookie: cookie.name + '=' + cookie.value, csrf: String(login.headers['x-csrf-token']) }
  const { previewId, scopeDigest } = (await request('POST', '/ai/previews', 200, scope, other)).json<ModelPreview>()
  const hash = digest(cookie.value)
  const read = materials.selectedMaterials
  let reads = 0
  const gate = vi.spyOn(materials, 'selectedMaterials').mockImplementation(async (...args) => {
    // Read 1 verifies the confirmation. Read 2 is after the job was committed
    // and the original session reauthenticated. Wait for the real DB expiry.
    if (++reads === 2) {
      await fixture.owner.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM expires_at-clock_timestamp()))+0.05)
        FROM sessions WHERE token_hash=$1`, [hash])
    }
    return read(...args)
  })
  try {
    const update = await fixture.owner.query(`UPDATE sessions SET expires_at=clock_timestamp()+interval '1 second'
      WHERE token_hash=$1`, [hash])
    expect(update.rowCount).toBe(1)
    const sent = await request('POST', '/ai/jobs', 202, { previewId, scopeDigest }, other)
    const { jobId } = sent.json<ModelJob>()
    await expect.poll(() => reads).toBe(2)
    // Another account-locked status read can only finish after the gate above.
    await job('GET', path(jobId), 200)
    await request('GET', path(jobId), 401, undefined, other)
    expect(calls).toHaveLength(0)
    await request('GET', suggestions(jobId), 409)
  } finally { gate.mockRestore() }
})

test('per-account quota and a non-cooperative adapter timeout never trigger a duplicate dispatch', async () => {
  const { pool, limits, origin, storage, beta } = fixture
  const limited = createServer()
  let attempts = 0
  let finish!: (answer: string) => void
  let aborted = false
  const deployments = createDeployments([{ model, revision, adapter: (_input, signal) => {
    attempts++
    signal.addEventListener('abort', () => { aborted = true }, { once: true })
    return new Promise<string>(resolve => { finish = resolve })
  } }])
  async function post(path: string, payload: object, status: number, key = randomUUID()) {
    const reply = await limited.inject({ method: 'POST', url: '/api/v1' + path,
      headers: { origin, cookie: beta.cookie, 'x-csrf-token': beta.csrf, 'idempotency-key': key }, payload })
    expect(reply.statusCode, path).toBe(status)
    return reply
  }
  try {
    await limited.register(identityRoutes, { prefix: '/api/v1', pool, limits, origin, storage, deployments,
      modelLimits: { perMinute: 1, timeoutMs: 500 } })
    const src = (await post('/sources', { kind: 'text', text: '甲' + selected }, 201)).json<SourceReceipt>()
    const input = { ...scope, sourceRefs: [{ ...scope.sourceRefs[0], sourceId: src.sourceId }] }
    const grant = async () => {
      const { previewId, scopeDigest } = (await post('/ai/previews', input, 200)).json<ModelPreview>()
      return { previewId, scopeDigest }
    }
    const key = randomUUID()
    const ticket = await grant()
    const submit = () => post('/ai/jobs', ticket, 202, key)
    const { jobId } = (await submit()).json<ModelJob>()
    await expect.poll(() => attempts).toBe(1)
    expect((await submit()).json<ModelJob>().jobId).toBe(jobId)
    await post('/ai/jobs', await grant(), 429)
    await expect.poll(() => aborted).toBe(true)
    finish(answer)
    const status = async () => (await request('GET', path(jobId), 200, undefined, beta)).json<ModelJob>()
    await expect.poll(status).toMatchObject({ status: 'failed', failure: 'timeout' })
    await request('GET', suggestions(jobId), 409, undefined, beta)
    expect(attempts).toBe(1)
  } finally { await limited.close() }
})
