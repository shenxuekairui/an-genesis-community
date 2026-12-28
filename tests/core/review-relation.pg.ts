import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { Preferences } from '../../contracts/identity.ts'
import type { ModelJob } from '../../contracts/model-job.ts'
import type { ModelPreview, RenderedInputs } from '../../contracts/model-preview.ts'
import type { ModelSuggestions } from '../../contracts/model-suggestions.ts'
import type { ProcessSnapshot } from '../../contracts/process.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { RelationAdoption } from '../../contracts/review-relation.ts'
import type { CreateWorkflow, WorkflowDetail, WorkflowReceipt } from '../../contracts/workflows.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { createServer } from '../../server/src/app.ts'
import { identityRoutes } from '../../server/src/identity/routes.ts'
import { buildRichRoleAndRelationshipScenario, buildTextLineScope } from '../scenarios/c/normalize/fixtures.ts'
import { clearSynthetic } from './restore-fixture.ts'
import { sourceFixture } from './source-fixture.ts'

// Reuse the frozen C04 text and labels, including a mislabeled retry. Rebase
// only the input positions and the real K3 identities assigned by this fixture.
const scenario = buildRichRoleAndRelationshipScenario()
const relation = scenario.items.find(item => item.value === '依赖步骤 1 退火结果')!
const observation = scenario.items.find(item => item.sourceKind === 'text' && item.expectedRole === 'observation')!
const retry = scenario.items.find(item => item.value === '重试自上次未收敛方案')!
const chosen = [observation, relation, retry]
const lines = chosen.map(item => item.value)
const answer = JSON.stringify({
  transcript: lines.join('\n'),
  suggestions: chosen.map((item, i) => ({
    inputIndices: [i], value: item.value, role: item === retry ? item.adversarialRole : item.expectedRole,
    reason: item.reason, uncertain: false,
  })),
})
const model = { modelId: 'synthetic.review', name: '合成复核', service: '离线替身', text: true, vision: false }
const calls: RenderedInputs[] = []
const app = createServer()
let f: Awaited<ReturnType<typeof sourceFixture>>
let original: Preferences
const keys = new Set<string>()
const lifetime = new AbortController()
let pending = Promise.resolve()

function phase(work: () => Promise<void>) {
  return () => {
    pending = pending.then(work)
    return pending
  }
}

async function send(method: 'GET' | 'POST' | 'PATCH', path: string, status: number, payload?: object,
  key: string | null = randomUUID(), user = f.alpha) {
  lifetime.signal.throwIfAborted()
  const operation = method === 'GET' ? null : key
  if (operation && user === f.alpha) keys.add(operation)
  const reply = await app.inject({
    method, url: '/api/v1' + path, ...(payload && { payload }),
    headers: { cookie: user.cookie, origin: f.origin, 'x-csrf-token': user.csrf,
      ...(operation && { 'idempotency-key': operation }) },
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  expect(reply.headers['cache-control']).toBe('no-store')
  if (status >= 400) {
    expect(reply.body).not.toContain(relation.value)
    expect(reply.body).not.toContain(scenario.scope.context)
  }
  return reply
}

beforeAll(phase(async () => {
  f = await sourceFixture()
  const { pool, origin, limits, storage } = f
  const deployments = createDeployments([{ model, revision: 'local-v1', adapter: async input => {
    calls.push(structuredClone(input))
    return answer
  } }])
  await app.register(identityRoutes, { prefix: '/api/v1', pool, origin, limits, storage, deployments })
  await app.ready()
  original = (await send('GET', '/preferences', 200)).json<Preferences>()
  await send('PATCH', '/preferences', 200, { baseVersion: original.version, aiEnabled: true, textModelId: model.modelId })
}))

afterAll(async () => {
  lifetime.abort()
  await Promise.allSettled([pending])
  try {
    await app.close()
    if (!f) return
    const space = [f.alpha.spaceId]
    await f.owner.query('DELETE FROM review_rejection_undos WHERE space_id=$1', space)
    await f.owner.query('DELETE FROM review_rejections WHERE space_id=$1', space)
    await f.owner.query('DELETE FROM model_jobs WHERE space_id=$1', space)
    await f.owner.query('DELETE FROM workflow_pins WHERE space_id=$1', space)
    // Collect the child even if an assertion failed before we read its receipt.
    const { rows } = await f.owner.query<{ operation_id: string }>(
      'DELETE FROM workflow_versions WHERE space_id=$1 RETURNING operation_id', space)
    for (const row of rows) keys.add(row.operation_id)
    if (original) await f.owner.query(`UPDATE preferences SET version=$2, ai_enabled=$3, text_model_id=$4,
      vision_model_id=$5 WHERE space_id=$1`, [f.alpha.spaceId, original.version, original.aiEnabled,
      original.textModelId, original.visionModelId])
    await clearSynthetic(f, [...keys])
  } finally { await f?.close() }
})

async function create<T>(path: string, payload: object) {
  return (await send('POST', path, 201, payload)).json<T>()
}

const pin = ({ recordId, version }: RecordReceipt) => ({ recordId, version })

async function prepare(retold = false) {
  const text = lines.join('\n')
  const originalSource = retold ? await create<SourceReceipt>('/sources', { kind: 'text', text: '原始记录：' + text }) : null
  const { sourceId } = await create<SourceReceipt>('/sources', {
    kind: 'text', text, ...(originalSource && { derivedFrom: { sourceId: originalSource.sourceId, version: originalSource.version,
      locator: { kind: 'text', start: 5, end: 5 + Array.from(text).length } } }),
  })
  const { version } = await create<SourceReceipt>('/sources/' + sourceId + '/versions',
    { baseVersion: 1, change: { kind: 'note', note: '核对文字版本' } })
  expect(version).toBe(2)
  const { scope, renderedInputs } = buildTextLineScope({
    lines, sourceId, version, context: scenario.scope.context, modelId: model.modelId,
  })
  const evidence = scope.sourceRefs[1]!
  const before = await create<RecordReceipt>('/records', {
    kind: 'note', body: '旧记录', sourceRefs: scope.sourceRefs,
  })
  const recordPath = '/records/' + before.recordId
  const exact = (await send('PATCH', recordPath, 200, {
    baseVersion: 1, changes: { body: '人工正文' },
  })).json<RecordReceipt>()
  expect(exact.version).toBe(2)
  // Whole source, right version but wrong range, right range but old
  // version. None authorizes the relationship, even on the selected step.
  const other = await create<RecordReceipt>('/records', {
    kind: 'note', body: '旁证', sourceRefs: [{ sourceId, version }, scope.sourceRefs[0], { ...evidence, version: 1 }],
  })
  const target = pin(exact)
  scope.targetVersions = [target, pin(other)]
  const oldStep = randomUUID(), parent = randomUUID(), child = randomUUID()
  const flow: CreateWorkflow = {
    question: '追溯退火与复核', title: '合成流程', gaps: ['待核对'], todos: ['归档'],
    steps: [
      { id: oldStep, order: 1, action: '预处理', state: 'done', recordRefs: [pin(before)] },
      { id: parent, order: 2, action: '退火', state: 'done', recordRefs: [target] },
      { id: child, order: 3, action: '复核', state: 'planned', reason: '原判断', recordRefs: [target, pin(other)] },
    ],
    graph: [{ dependsOn: [] }, { dependsOn: [1], outputs: ['处理产物'] }, { dependsOn: [], inputs: ['处理产物'] }],
  }
  const workflow = await create<WorkflowReceipt>('/workflows', flow)
  const workflowPath = '/workflows/' + workflow.workflowId
  const read = async (suffix = '') => (await send('GET', workflowPath + suffix, 200)).json<WorkflowDetail>()
  const initial = await read()
  expect(initial).toMatchObject({ ...flow, ...workflow, version: 1 })
  const history = async () => (await send('GET', recordPath + '/revisions', 200)).json().items
  const prior = await history()
  expect(prior).toMatchObject([{ revisionId: before.revisionId }, { revisionId: exact.revisionId,
    snapshot: { body: '人工正文', sourceRefs: scope.sourceRefs } }])

  const preview = (await send('POST', '/ai/previews', 200, scope, null)).json<ModelPreview>()
  expect(preview.renderedInputs).toEqual(renderedInputs)
  const job = (await send('POST', '/ai/jobs', 202, {
    previewId: preview.previewId, scopeDigest: preview.scopeDigest,
  })).json<ModelJob>()
  let current = job
  while (current.status === 'running' || current.status === 'queued') {
    await setImmediate()
    current = (await send('GET', '/jobs/' + job.jobId, 200)).json<ModelJob>()
  }
  expect(current.status).toBe('succeeded')
  expect(calls).toEqual([renderedInputs])
  const path = '/ai/jobs/' + job.jobId
  const raw = (await send('GET', path + '/suggestions', 200)).json<ModelSuggestions>()
  const review = async () => (await send('POST', path + '/review', 200, scope, null)).json<ModelSuggestions>()
  const reviewed = await review()
  expect(await review()).toEqual(reviewed)
  expect(reviewed.suggestions).toMatchObject([
    { role: 'observation', uncertain: false, sourceRefs: [scope.sourceRefs[0]] },
    { role: 'relationship', uncertain: retold, ...(!retold && { value: relation.value }), sourceRefs: [evidence] },
    { role: 'relationship', uncertain: true, sourceRefs: [scope.sourceRefs[2]] },
  ])
  expect(reviewed.suggestions[2]).not.toHaveProperty('value')
  const suggestionId = reviewed.suggestions[1]!.id
  expect(raw.suggestions[1]!.id).not.toBe(suggestionId)
  const body: RelationAdoption = { scope, decision: {
    workflow, target, stepId: child, prerequisiteId: parent, suggestionId,
    confirmDependency: true, reason: '原文的步骤一在当前流程对应第二步退火',
  } }
  return { path, body, initial, read, history, prior, oldStep, exact, evidence, other, raw, reviewed, recordPath }
}

test('C02 adopts only a reviewed dependency into one K5 revision and retains the exact K3 evidence', phase(async () => {
  const { path, body, initial, read, history, prior, oldStep, exact, evidence, other, raw, reviewed, recordPath } = await prepare()
  const { decision, scope } = body
  const { workflowId } = decision.workflow
  const url = path + '/relation', key = randomUUID()
  const change = (patch: object) => ({ scope, decision: { ...decision, ...patch } })
  const reject = async (payload: object, status: number, code: string, operation: string | null = randomUUID()) => {
    const response = await send('POST', url, status, payload, operation)
    expect(response.json().error.code).toBe(code)
  }
  await send('POST', path + '/review', 404, scope, null, f.beta)
  await send('POST', url, 404, body, key, f.beta)
  await send('POST', url, 403, body, key, { ...f.alpha, csrf: f.beta.csrf })
  await reject(body, 400, 'INVALID_INPUT', null)
  for (const patch of [
    { confirmDependency: false }, { reason: ' ' }, { graph: [] }, { stepId: decision.prerequisiteId },
    // Step 1 could depend on step 3 without a cycle, but pins the older K3 record.
    { stepId: oldStep, prerequisiteId: decision.stepId },
    { prerequisiteId: randomUUID() }, { target: { ...decision.target, version: 1 } },
    { suggestionId: raw.suggestions[1]!.id }, { suggestionId: reviewed.suggestions[0]!.id },
    { suggestionId: reviewed.suggestions[2]!.id },
  ]) await reject(change(patch), 400, 'INVALID_INPUT')
  await reject(change({ target: pin(other) }), 409, 'REVIEW_LINK_REQUIRED')
  await reject({ decision, scope: { ...scope, context: '' } }, 409, 'VERSION_CONFLICT')
  await reject({ decision, scope: { ...scope, sourceRefs: [evidence] } }, 409, 'VERSION_CONFLICT')
  expect(await read()).toStrictEqual(initial)
  expect(await history()).toStrictEqual(prior)

  const decline = { scope, decision: { suggestionId: decision.suggestionId, confirmed: true, reason: '先核对依赖' } }
  const { rejectionId } = (await send('POST', path + '/reject', 200, decline)).json<{ rejectionId: string }>()
  await reject(body, 409, 'STALE_PREVIEW')
  expect(await read()).toStrictEqual(initial)
  expect(await history()).toStrictEqual(prior)
  await send('POST', '/review/rejections/' + rejectionId + '/undo', 200, { confirmed: true, reason: '已核对依赖' })

  // The text names step 1. The human chose step 2 as prerequisite for step 3.
  // Two deliveries of the same operation must share a single K5 child.
  const adopt = async () => (await send('POST', url, 200, body, key)).json<WorkflowReceipt>()
  const saved = { workflowId, version: 2 }
  const deliveries = await Promise.allSettled([adopt(), adopt()])
  for (const result of deliveries) {
    if (result.status === 'rejected') throw result.reason
    expect(result.value).toStrictEqual(saved)
  }
  const changes = {
    title: initial.title, question: initial.question, gaps: initial.gaps, todos: initial.todos,
    steps: [initial.steps[0]!, initial.steps[1]!, { ...initial.steps[2]!, reason: '原判断\n前置关系核对意见　' + decision.reason }],
    graph: [initial.graph![0]!, initial.graph![1]!, { dependsOn: [2], inputs: ['处理产物'] }],
  }
  const latest = { ...initial, ...changes, ...saved }
  expect(await read('?version=1')).toStrictEqual(initial)
  expect(await read()).toStrictEqual(latest)
  expect(await history()).toStrictEqual(prior)
  // K5 changed but the K3 preview versions did not. The adopted relation
  // must still block a contradictory rejection of this same candidate.
  expect((await send('POST', path + '/reject', 409, decline)).json().error.code).toBe('STALE_PREVIEW')
  await send('GET', '/workflows/' + workflowId + '?version=2', 404, undefined, null, f.beta)
  await send('POST', url, 404, body, key, f.beta)
  await reject(body, 409, 'STALE_PREVIEW')
  await reject(change({ reason: '改写意见' }), 409, 'OPERATION_REUSED', key)
  await reject({ decision, scope: { ...scope, context: '' } }, 409, 'OPERATION_REUSED', key)
  await reject(change({ workflow: saved }), 400, 'INVALID_INPUT')
  // Both steps cite the reviewed version, so the reverse edge fails on the cycle.
  await reject(change({ workflow: saved, stepId: decision.prerequisiteId, prerequisiteId: decision.stepId }),
    400, 'INVALID_INPUT')

  const { rows } = await f.owner.query(`SELECT a.route, a.payload, a.result, c.route AS child_route,
      c.payload AS edit, c.result AS receipt, v.operation_id AS child
    FROM operations a JOIN workflow_versions v ON v.space_id=a.space_id AND v.workflow_id=$3 AND v.version=2
    JOIN operations c ON c.space_id=v.space_id AND c.operation_id=v.operation_id
    WHERE a.space_id=$1 AND a.operation_id=$2`, [f.alpha.spaceId, key, workflowId])
  expect(rows).toHaveLength(1)
  expect(rows[0].child).not.toBe(key)
  expect(rows[0]).toEqual({
    route: 'POST /api/v1' + url, payload: { scopeHash: expect.stringMatching(/^[0-9a-f]{64}$/), decision },
    result: { saved, childOperationId: rows[0].child }, child: rows[0].child,
    child_route: 'PATCH /workflows/' + workflowId, edit: { baseVersion: 1, changes }, receipt: saved,
  })
  for (const text of [scope.context, ...lines]) expect(JSON.stringify(rows)).not.toContain(text)

  // A later manual edit removes the citation from the head. It invalidates
  // fresh decisions, while the acknowledged version and its evidence survive.
  const moved = (await send('PATCH', recordPath, 200, {
    baseVersion: 2, changes: { body: '另一次人工编辑', sourceRefs: [] },
  })).json<RecordReceipt>()
  expect(moved.version).toBe(3)
  await send('POST', path + '/review', 409, scope, null)
  await reject(change({ workflow: saved, prerequisiteId: oldStep }), 409, 'VERSION_CONFLICT')
  expect(await adopt()).toStrictEqual(saved)
  expect(await read('?version=1')).toStrictEqual(initial)
  expect(await read('?version=2')).toStrictEqual(latest)
  expect(await read()).toStrictEqual(latest)
  expect((await send('GET', recordPath, 200)).json()).toMatchObject({ ...moved, sourceRefs: [] })
  const process = (await send('GET', '/workflows/' + workflowId + '/process?version=2', 200))
    .json<Extract<ProcessSnapshot, { scope: 'workflow' }>>()
  const step = process.steps[2]!
  expect(step.action).toContain('前置步骤 2')
  expect(step.reason).toBe(changes.steps[2]!.reason)
  const pinned = process.records.find(record => record.code === step.records[0])!
  expect(pinned).toMatchObject({ version: 2, body: '人工正文' })
  expect(pinned.evidence[1]).toMatchObject({ status: 'text', version: 2, excerpt: relation.value })
  const pins = await f.owner.query(`SELECT p.version, r.id AS revision, s.source_id AS "sourceId",
      s.source_version, s.locator
    FROM workflow_pins p JOIN revisions r
      ON (r.space_id,r.record_id,r.version)=(p.space_id,p.record_id,p.record_version)
    JOIN record_sources s ON s.space_id=r.space_id AND s.revision_id=r.id AND s.usage='record'
    WHERE p.space_id=$1 AND p.workflow_id=$2 AND p.step_order=3 AND p.ref_order=1 AND s.position=1
    ORDER BY p.version`, [f.alpha.spaceId, workflowId])
  expect(pins.rows).toEqual([1, 2].map(version => ({
    version, revision: exact.revisionId, sourceId: evidence.sourceId, source_version: evidence.version, locator: evidence.locator,
  })))
  expect(calls).toHaveLength(1)
}))

test('a relationship quoted from a pinned source stays uncertain and cannot write K5', phase(async () => {
  calls.length = 0
  const { path, body, initial, read, history, prior, reviewed } = await prepare(true)
  expect(reviewed.suggestions[1]).not.toHaveProperty('value')
  expect(reviewed.suggestions[1]!.reason).toContain('仅供引用')
  expect((await send('POST', path + '/relation', 400, body)).json().error.code).toBe('INVALID_INPUT')
  expect(await read()).toStrictEqual(initial)
  expect(await history()).toStrictEqual(prior)
  expect(calls).toHaveLength(1)
}))
