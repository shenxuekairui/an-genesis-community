import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Preferences } from '../../contracts/identity.ts'
import type { ModelJob } from '../../contracts/model-job.ts'
import type { ModelPreview } from '../../contracts/model-preview.ts'
import type { ModelSuggestions } from '../../contracts/model-suggestions.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { CreateWorkflow, WorkflowDetail, WorkflowReceipt } from '../../contracts/workflows.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { createServer } from '../../server/src/app.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { readBackupWorkflows } from '../../server/src/recovery/restore-workflows.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

const app = createServer()
const model = { modelId: 'synthetic.review', name: '合成复核', service: '离线替身', text: true, vision: false }
const value = '依赖步骤 1 退火结果'
const keys = new Set<string>()
let calls = 0
let f: Awaited<ReturnType<typeof sourceFixture>>
let original: Preferences
let sample: Awaited<ReturnType<typeof prepare>>
const lifetime = new AbortController()
let pending = Promise.resolve()

// A timed-out request must settle before the synthetic workspace is cleared.
function phase(work: () => Promise<void>) {
  return () => {
    pending = pending.then(work)
    return pending
  }
}

async function send(method: 'GET' | 'POST' | 'PATCH', path: string, status: number, payload?: object,
  key: string | null = randomUUID(), actor = f.alpha) {
  lifetime.signal.throwIfAborted()
  // Undo through the ordinary host with no deployed model, even for a replay.
  const host = path.endsWith('/undo') ? f.app : app
  const operation = method === 'GET' ? null : key
  if (operation && actor === f.alpha) keys.add(operation)
  const reply = await host.inject({ method, url: '/api/v1' + path, ...(payload && { payload }),
    headers: { origin: f.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(operation && { 'idempotency-key': operation }) } })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status >= 400) expect(reply.body).not.toMatch(/退火结果|原判断|核对意见/)
  return reply
}

async function prepare() {
  original = (await send('GET', '/preferences', 200)).json<Preferences>()
  const enabled = (await send('PATCH', '/preferences', 200, {
    baseVersion: original.version, aiEnabled: true, textModelId: model.modelId,
  })).json<Preferences>()
  const { sourceId, version } = (await send('POST', '/sources', 201, { kind: 'text', text: value })).json<SourceReceipt>()
  const sourceRefs = [{ sourceId, version, locator: { kind: 'text', start: 0, end: value.length } }]
  const record = (await send('POST', '/records', 201, { kind: 'note', body: '人工记录', sourceRefs })).json<RecordReceipt>()
  const target = { recordId: record.recordId, version: record.version }
  const scope = { modelId: model.modelId, context: '', sourceRefs, targetVersions: [target] }
  const { previewId, scopeDigest } = (await send('POST', '/ai/previews', 200, scope, null)).json<ModelPreview>()
  const { jobId } = (await send('POST', '/ai/jobs', 202, { previewId, scopeDigest })).json<ModelJob>()
  let current: ModelJob
  do {
    await setImmediate()
    current = (await send('GET', '/jobs/' + jobId, 200)).json<ModelJob>()
  } while (current.status === 'queued' || current.status === 'running')
  expect(current.status).toBe('succeeded')
  const path = '/ai/jobs/' + jobId
  const { suggestions } = (await send('POST', path + '/review', 200, scope, null)).json<ModelSuggestions>()
  const suggestionId = suggestions[0]!.id
  const reason = '核对意见与材料一致'
  async function create(rich: boolean, manual = false) {
    const prerequisiteId = randomUUID(), stepId = randomUUID()
    const initial: CreateWorkflow = {
      question: '步骤顺序', gaps: ['待补'], todos: ['留样'],
      steps: [
        { id: prerequisiteId, order: 1, action: '退火', state: 'done', recordRefs: [] },
        { id: randomUUID(), order: 2, action: '取样', state: 'done', recordRefs: [target] },
        { id: stepId, order: 3, action: '核对', state: 'planned', recordRefs: [target],
          ...(rich && { reason: '原判断' }) },
      ],
      ...(rich && { graph: [{ dependsOn: [], outputs: ['样品'] }, { dependsOn: [] },
        { dependsOn: [2], optional: true, inputs: ['样品'] }] }),
    }
    const workflow = (await send('POST', '/workflows', 201, initial)).json<WorkflowReceipt>()
    const url = '/workflows/' + workflow.workflowId
    const read = async (version?: number) => (await send('GET',
      url + (version ? '?version=' + version : ''), 200)).json<WorkflowDetail>()
    const decision = { workflow, stepId, prerequisiteId, target, suggestionId, reason, confirmDependency: true }
    const saved = manual
      ? (await send('PATCH', url, 200, { baseVersion: 1, changes: { ...initial, title: initial.question,
        steps: initial.steps.map(step => step.id !== stepId ? step : { ...step, reason: '前置关系核对意见　' + reason }),
        graph: [{ dependsOn: [] }, { dependsOn: [] }, { dependsOn: [1] }],
      } })).json<WorkflowReceipt>()
      : (await send('POST', path + '/relation', 200, { scope, decision })).json<WorkflowReceipt>()
    return { read, url, body: { saved, suggestionId } }
  }
  const flat = await create(false), rich = await create(true)
  const later = await create(false), manual = await create(false, true)
  await send('PATCH', '/preferences', 200, { baseVersion: enabled.version, aiEnabled: false, textModelId: null })
  return { flat, rich, later, manual, path: path + '/relation/undo', record }
}

beforeAll(phase(async () => {
  f = await sourceFixture()
  const { pool, origin, limits, storage } = f
  const deployments = createDeployments([{ model, revision: 'local-v1', adapter: async () => {
    calls++
    return JSON.stringify({ transcript: value, suggestions: [
      { inputIndices: [0], value, role: 'relationship', reason: '显式表达前驱步骤依赖关系', uncertain: false },
    ] })
  } }])
  await app.register(identityRoutes, { prefix: '/api/v1', pool, origin, limits, storage, deployments })
  await app.ready()
  sample = await prepare()
}))

afterAll(async () => {
  lifetime.abort()
  await Promise.allSettled([pending])
  try {
    await app.close()
    if (!f) return
    const space = [f.alpha.spaceId]
    await f.owner.query('DELETE FROM model_jobs WHERE space_id=$1', space)
    await f.owner.query('DELETE FROM workflow_pins WHERE space_id=$1', space)
    const { rows } = await f.owner.query<{ operation_id: string }>(
      'DELETE FROM workflow_versions WHERE space_id=$1 RETURNING operation_id', space)
    for (const row of rows) keys.add(row.operation_id)
    if (original) await f.owner.query(`UPDATE preferences SET version=$2,ai_enabled=$3,text_model_id=$4,
      vision_model_id=$5 WHERE space_id=$1`, [f.alpha.spaceId, original.version, original.aiEnabled,
      original.textModelId, original.visionModelId])
    await clearSynthetic(f, [...keys])
  } finally { await f?.close() }
})

test('关闭模型后仅可撤销本次确认，原本无图的步骤保留空图，同键并发和迟到重试仅追加一版', phase(async () => {
  const { flat: { read, body, url }, path } = sample
  const before = await read(1), adopted = await read(2)
  expect(before.graph).toBeUndefined()
  expect(adopted.graph?.[2]?.dependsOn).toEqual([1])
  expect(adopted.steps[2]?.reason).toContain('核对意见')
  const key = randomUUID()
  await send('POST', path, 400, body, null)
  await send('POST', path, 400, { ...body, changes: {} })
  await send('POST', path, 404, body, key, f.beta)
  await send('POST', path, 403, body, key, { ...f.alpha, csrf: f.beta.csrf })
  const wrong = { ...body, suggestionId: randomUUID() }
  for (const [endpoint, input] of [[path, wrong], ['/ai/jobs/' + randomUUID() + '/relation/undo', body]] as const) {
    expect((await send('POST', endpoint, 409, input)).json().error.code).toBe('STALE_PREVIEW')
  }
  expect(await read()).toStrictEqual(adopted)
  const undo = async () => (await send('POST', path, 200, body, key)).json<WorkflowReceipt>()
  const saved = { workflowId: body.saved.workflowId, version: 3 }
  for (const attempt of await Promise.allSettled([undo(), undo()])) {
    if (attempt.status === 'rejected') throw attempt.reason
    expect(attempt.value).toStrictEqual(saved)
  }
  const restored = { ...before, ...saved, graph: before.steps.map(() => ({ dependsOn: [] })) }
  expect(await read()).toStrictEqual(restored)
  expect(await read(2)).toStrictEqual(adopted)
  expect(await read(1)).toStrictEqual(before)
  expect((await send('POST', path, 409, body)).json().error.code).toBe('STALE_PREVIEW')
  expect((await send('POST', path, 409, wrong, key)).json().error.code).toBe('OPERATION_REUSED')
  await send('POST', path, 404, body, key, f.beta)
  const { question, steps, graph, gaps, todos } = restored
  await send('PATCH', url, 200, { baseVersion: 3, changes: { question, title: '后续记录', steps, graph, gaps, todos } })
  expect(await undo()).toStrictEqual(saved)
  expect(await read()).toStrictEqual({ ...restored, version: 4, title: '后续记录' })
  expect(await read(3)).toStrictEqual(restored)
  expect(calls).toBe(1)
}))

test('原有依赖、输入输出、旧理由及记录引用精确恢复，K7 读回完整 K5 历史', phase(async () => {
  const { rich: { read, body }, path, record } = sample
  const before = await read(1), adopted = await read(2)
  expect(adopted.graph?.[2]?.dependsOn).toEqual([2, 1])
  const key = randomUUID()
  const saved = (await send('POST', path, 200, body, key)).json<WorkflowReceipt>()
  expect(saved).toStrictEqual({ workflowId: body.saved.workflowId, version: 3 })
  expect(await read()).toStrictEqual({ ...before, version: 3 })
  const { rows } = await f.owner.query(`SELECT a.result,c.route,c.payload,c.result AS receipt,v.operation_id AS child
    FROM operations a JOIN workflow_versions v ON v.space_id=a.space_id AND v.workflow_id=$3 AND v.version=3
    JOIN operations c ON (v.space_id,v.operation_id)=(c.space_id,c.operation_id)
    WHERE a.space_id=$1 AND a.operation_id=$2`, [f.alpha.spaceId, key, saved.workflowId])
  const { question, title, steps, graph, gaps, todos } = before
  expect(rows).toEqual([{ child: expect.any(String), result: { saved, childOperationId: rows[0]?.child },
    route: 'PATCH /workflows/' + saved.workflowId, receipt: saved,
    payload: { baseVersion: 2, changes: { question, title, steps, graph, gaps, todos } } }])
  expect(rows[0]?.child).not.toBe(key)
  const history = await authorized(f.pool, f.alpha.cookie.split('=')[1]!, 'web', async db => {
    await enterBusiness(db)
    return readBackupWorkflows(db)
  })
  const versions = history.filter(item => item.snapshot.workflowId === saved.workflowId)
  expect(versions.map(item => item.snapshot)).toStrictEqual([before, adopted, { ...before, version: 3 }])
  expect(versions[2]?.operationId).toBe(rows[0]?.child)
  expect((await send('GET', '/records/' + record.recordId, 200)).json()).toMatchObject(record)
}))

test('相同图和理由的普通编辑或已有后续修订均不能撤销', phase(async () => {
  const { manual, later, path } = sample
  const { question, title, steps, graph, gaps, todos } = await later.read()
  await send('PATCH', later.url, 200, { baseVersion: 2, changes: { question, title, steps, graph, gaps, todos: [...todos, '补测'] } })
  for (const { read, body } of [manual, later]) {
    const head = await read()
    expect(head.graph?.[2]?.dependsOn).toEqual([1])
    expect((await send('POST', path, 409, body)).json().error.code).toBe('STALE_PREVIEW')
    expect(await read()).toStrictEqual(head)
  }
}))
