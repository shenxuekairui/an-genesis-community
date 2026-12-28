import { expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { PreviewRequest } from '../../../contracts/model-preview.ts'
import type { RelationDecision } from '../../../contracts/review-relation.ts'
import type { WorkflowDetail } from '../../../contracts/workflows.ts'
import { relationRequests } from './relation-requests.ts'
import { createSessionClient } from './session-client.ts'

const id = () => crypto.randomUUID()
const signal = new AbortController().signal
const invalid = { code: 'INVALID_RESPONSE' }

function setup() {
  const job = { jobId: id(), modelId: 'synthetic', status: 'succeeded' as const, elapsedMs: 2, failure: null }
  const target = { recordId: id(), version: 2 }
  const scope: PreviewRequest = {
    modelId: job.modelId, context: '合成记录', targetVersions: [target],
    sourceRefs: [{ sourceId: id(), version: 1, locator: { kind: 'text', start: 3, end: 8 } }],
  }
  const workflow = { workflowId: id(), version: 3 }
  const decision: RelationDecision = {
    workflow, target, suggestionId: id(), stepId: id(), prerequisiteId: id(),
    reason: '已核对制样交接单', confirmDependency: true,
  }
  const flow: WorkflowDetail = {
    ...workflow, code: 'WF-9', question: '何时复核', title: '样品复核', gaps: ['待交接'], todos: ['复核原表'],
    steps: [
      { id: decision.prerequisiteId, order: 1, action: '制样', state: 'done', output: '样品',
        recordRefs: [{ recordId: id(), version: 5 }] },
      { id: id(), order: 2, action: '清点', state: 'done', recordRefs: [] },
      { id: decision.stepId, order: 3, action: '复核', state: 'planned', reason: '原判断', recordRefs: [target] },
    ],
    graph: [{ dependsOn: [], outputs: ['试样'] }, { dependsOn: [] }, { dependsOn: [2], optional: true }],
    method: { kind: 'plan', code: 'WF-2', groups: 1, snapshot: {
      title: '样品复核法', version: 1, scope: 'method', execution: 'planned',
      steps: [{ action: '复核', optional: false, dependsOn: [], inputs: [], outputs: [], fields: [] }],
    } },
  }
  const receipt = { workflowId: workflow.workflowId, version: 4 }
  const saved = structuredClone({ ...flow, ...receipt })
  saved.steps[2]!.reason = '原判断\n前置关系核对意见　已核对制样交接单'
  saved.graph![2]!.dependsOn = [2, 1]
  const summary = { ...workflow, code: flow.code, title: flow.title }
  const path = '/workflows/' + workflow.workflowId
  const fixed = path + '?version=4'
  const post = '/ai/jobs/' + job.jobId + '/relation'
  const send = vi.fn<Parameters<typeof relationRequests>[0]>()
  const client = relationRequests(send)
  const prepare = () => client.prepareRelation(job, scope, flow, decision)
  return { job, scope, decision, flow, summary, receipt, saved, path, fixed, post, send, client, prepare }
}

test('撤销只交原回执和建议编号，失联重用原键并核对恢复的版本和空依赖图', async () => {
  const { job, flow, saved, decision, client, send, path, post } = setup()
  // Plans always carry a graph. Only a standalone workflow may start without one.
  delete flow.method
  delete saved.method
  delete flow.graph
  saved.graph = [{ dependsOn: [] }, { dependsOn: [] }, { dependsOn: [1] }]
  const undo = client.prepareRelationUndo(job, decision.suggestionId, flow, saved)
  const expected = { ...flow, version: 5, graph: flow.steps.map(() => ({ dependsOn: [] })) }
  send.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ workflowId: saved.workflowId, version: 5 })
    .mockResolvedValueOnce({ ...saved, version: 5 }).mockResolvedValueOnce(expected)
  await expect(undo.save(signal)).rejects.toThrow('offline')
  await expect(undo.save(signal)).rejects.toMatchObject(invalid)
  expect(undo.confirmed).toBe(true)
  expect(await undo.save(signal)).toEqual(expected)
  expect(send.mock.calls[0]).toEqual(send.mock.calls[1])
  expect(send.mock.calls[0]).toEqual([post + '/undo', { method: 'POST', signal, operationId: expect.any(String),
    body: { saved: { workflowId: saved.workflowId, version: 4 }, suggestionId: decision.suggestionId } }, 200])
  expect(send.mock.calls.slice(2).map(([url]) => url)).toEqual([path + '?version=5', path + '?version=5'])
})

test('绑定的模型客户端通过 K5 读列表和头版，采纳只交原范围与人工决定，换号后旧入口失效', async () => {
  const { job, scope, decision, summary, flow, receipt, saved, path, post, fixed } = setup()
  const session = (user = exampleSession) => Response.json(user, { headers: { 'X-CSRF-Token': 'synthetic' } })
  const queue = [session(), Response.json({ items: [summary] }), Response.json(flow), Response.json(receipt),
    Response.json(saved), session({ ...exampleSession, userId: id(), spaceId: id() })]
  const fetcher = vi.fn<typeof fetch>(async () => queue.shift()!)
  const host = createSessionClient(fetcher)
  const models = host.bindModels(await host.current())
  expect(await models.listWorkflows(signal)).toEqual({ items: [summary] })
  const selected = await models.readWorkflow(summary.workflowId, signal)
  const attempt = models.prepareRelation(job, scope, selected, decision)
  expect(attempt.confirmed).toBe(false)
  expect(fetcher).toHaveBeenCalledTimes(3)
  expect(await attempt.save(signal)).toEqual(saved)
  expect(attempt.confirmed).toBe(true)
  const calls = fetcher.mock.calls
  expect(calls.map(([url, init]) => [url, init?.method])).toEqual([
    ['/api/v1/session', 'GET'], ['/api/v1/workflows', 'GET'], ['/api/v1' + path, 'GET'],
    ['/api/v1' + post, 'POST'], ['/api/v1' + fixed, 'GET'],
  ])
  expect(JSON.parse(String(calls[3]![1]?.body))).toEqual({ scope, decision })
  expect(new Headers(calls[3]![1]?.headers).has('Idempotency-Key')).toBe(true)
  expect(new Headers(calls[4]![1]?.headers).has('Idempotency-Key')).toBe(false)
  await host.current()
  await expect(attempt.save(signal)).rejects.toMatchObject({ code: 'STALE_SESSION' })
  await expect(models.listWorkflows(signal)).rejects.toMatchObject({ code: 'STALE_SESSION' })
  await expect(models.readWorkflow(summary.workflowId, signal)).rejects.toMatchObject({ code: 'STALE_SESSION' })
  expect(fetcher).toHaveBeenCalledTimes(6)
})

test('拒绝错误编号、重复列表项、串流程或无效步骤顺序', async () => {
  const { send, client, summary, flow } = setup()
  await expect(client.readWorkflow('bad', signal)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(client.listWorkflows(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce({ items: [summary, { ...summary, version: 4 }] })
    .mockResolvedValueOnce({ ...flow, workflowId: id() })
    .mockResolvedValueOnce({ ...flow, steps: flow.steps.toReversed() })
  await expect(client.listWorkflows(signal)).rejects.toMatchObject(invalid)
  await expect(client.readWorkflow(summary.workflowId, signal)).rejects.toMatchObject(invalid)
  await expect(client.readWorkflow(summary.workflowId, signal)).rejects.toMatchObject(invalid)
})

test('任务、确认、来源范围、流程版次或步骤钉住的记录不匹配时不准备写入', () => {
  const { job, scope, flow, decision, client, prepare, send } = setup()
  const wrong = { ...decision, target: { ...decision.target, version: 3 } }
  const injected = { ...decision, graph: [] }
  expect(() => client.prepareRelation({ ...job, status: 'running' }, scope, flow, decision)).toThrow('INVALID_INPUT')
  expect(() => client.prepareRelation(job, { ...scope, modelId: 'other' }, flow, decision)).toThrow('INVALID_INPUT')
  expect(() => client.prepareRelation(job, { ...scope, sourceRefs: [] }, flow, decision)).toThrow('INVALID_INPUT')
  expect(() => client.prepareRelation(job, scope, flow, wrong)).toThrow('INVALID_INPUT')
  expect(() => client.prepareRelation(job, { ...scope, targetVersions: [wrong.target] }, flow, wrong)).toThrow('INVALID_INPUT')
  expect(() => client.prepareRelation(job, scope, flow, injected)).toThrow('INVALID_INPUT')
  expect(() => client.prepareRelation(job, scope, { ...flow, version: 4 }, decision)).toThrow('INVALID_INPUT')
  expect(() => client.prepareRelation(job, scope, flow, { ...decision, reason: ' ' })).toThrow('INVALID_INPUT')
  Reflect.deleteProperty(decision, 'confirmDependency')
  expect(prepare).toThrow('INVALID_INPUT')
  decision.confirmDependency = true
  flow.graph![0]!.dependsOn.push(3)
  expect(prepare).toThrow('INVALID_INPUT')
  flow.graph![0]!.dependsOn = []
  flow.graph![2]!.dependsOn.push(1)
  expect(prepare).toThrow('INVALID_INPUT')
  expect(send).not.toHaveBeenCalled()
})

test('断线或错误回执后仅重试原路径、原体和原键，外部修改不能替换待核查内容', async () => {
  const { job, scope, flow, decision, receipt, saved, post, fixed, send, prepare } = setup()
  const original = structuredClone({ scope, decision })
  const attempt = prepare()
  job.jobId = id()
  scope.context = '另一范围'
  scope.sourceRefs.length = 0
  decision.reason = '另一个理由'
  decision.workflow.version++
  flow.gaps.length = 0
  flow.steps[0]!.action = '替换原动作'
  flow.method!.snapshot.title = '替换原方法'
  send.mockRejectedValueOnce(new Error('断线')).mockResolvedValueOnce({ ...receipt, workflowId: id() })
    .mockResolvedValueOnce({ ...receipt, version: 3 }).mockResolvedValueOnce({ ...receipt, version: 5 })
    .mockResolvedValueOnce(receipt).mockResolvedValueOnce(saved)
  await expect(attempt.save(signal)).rejects.toThrow('断线')
  for (let i = 0; i < 3; i++) {
    await expect(attempt.save(signal)).rejects.toMatchObject(invalid)
    expect(attempt.confirmed).toBe(false)
  }
  expect(await attempt.save(signal)).toEqual(saved)
  const operationId = send.mock.calls[0]![1].operationId
  expect(operationId).toBeTruthy()
  expect(send).toHaveBeenCalledTimes(6)
  for (const call of send.mock.calls.slice(0, 5)) {
    expect(call).toEqual([post, { method: 'POST', operationId, signal, body: original }, 200])
  }
  expect(send.mock.calls[5]).toEqual([fixed, { signal }, 200])
})

test('有效回执后只重读固定版，拒绝缺少依赖、改写原判断或修改未选步骤、方法与范围', async () => {
  const { send, prepare, receipt, saved, fixed } = setup()
  const attempt = prepare()
  send.mockResolvedValueOnce(receipt).mockRejectedValueOnce(new Error('未读回'))
  await expect(attempt.save(signal)).rejects.toThrow('未读回')
  expect(attempt.confirmed).toBe(true)
  const changes: ((row: WorkflowDetail) => void)[] = [
    row => { row.version++ },
    row => { row.workflowId = id() },
    row => { row.graph![2]!.dependsOn = [2] },
    row => { row.graph![2]!.dependsOn = [1] },
    row => { row.steps[2]!.reason = '前置关系核对意见　已核对制样交接单' },
    row => { row.steps[2]!.reason = '原判断' },
    row => { row.steps[0]!.action = '修改了制样' },
    row => { row.steps[0]!.recordRefs[0]!.version++ },
    row => { row.steps[2]!.recordRefs.length = 0 },
    row => { row.question = '无关问题' },
    row => { row.gaps.length = 0 },
    row => { row.todos.push('另一个待办') },
    row => { delete row.method },
  ]
  for (const change of changes) {
    const altered = structuredClone(saved)
    change(altered)
    send.mockResolvedValueOnce(altered)
    await expect(attempt.save(signal)).rejects.toMatchObject(invalid)
  }
  send.mockResolvedValueOnce(saved)
  expect(await attempt.save(signal)).toEqual(saved)
  expect(send.mock.calls.slice(1).every(([path, options]) =>
    path === fixed && !options.method && !options.operationId && !options.body)).toBe(true)
})

test('并发点击只发一笔，取消回读不丢确认，另一次准备独立取键', async () => {
  const { prepare, send, saved, receipt, fixed } = setup()
  const first = prepare()
  const controller = new AbortController()
  await expect(first.save(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValueOnce(receipt).mockImplementationOnce(async () => {
    controller.abort()
    return saved
  }).mockResolvedValueOnce(saved).mockRejectedValueOnce(new Error('其他请求'))
  const pending = first.save(controller.signal)
  await Promise.all([
    expect(first.save(signal)).rejects.toMatchObject({ code: 'BUSY' }),
    expect(pending).rejects.toMatchObject({ name: 'AbortError' }),
  ])
  expect(first.confirmed).toBe(true)
  expect(await first.save(signal)).toEqual(saved)
  expect(send.mock.calls[2]).toEqual([fixed, { signal }, 200])
  await expect(prepare().save(signal)).rejects.toThrow('其他请求')
  expect(send.mock.calls[3]![1].operationId).not.toBe(send.mock.calls[0]![1].operationId)
})
