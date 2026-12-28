// @vitest-environment jsdom
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { CreateWorkflow, EditWorkflow, WorkflowDetail } from '../../../contracts/workflows.ts'
import type { MethodBinding } from '../../../contracts/workflow-method.ts'
import { createSessionClient } from './session-client.ts'
import { WorkflowDesk } from './WorkflowDesk.tsx'
import * as workflow from './workflow-client.ts'
import { processStepFields } from '../../../contracts/workflow-graph.ts'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const stamp = '2026-12-24T17:00:00.000Z'
const records = ['合成实验甲', '合成实验乙', '合成讨论'].map((body, index) => ({
  recordId: crypto.randomUUID(), revisionId: crypto.randomUUID(), version: index + 1,
  kind: index < 2 ? 'experiment' : 'discussion', body, execution: index < 2 ? 'ended' : 'draft',
  ...(index < 2 ? { runId: crypto.randomUUID() } : {}),
  createdAt: stamp, modifiedAt: stamp, sourceRefs: [], occurred: { localDate: null, precision: 'unknown' },
  sections: {}, relatedIds: [], events: [], filing: 'unfiled', mergedInto: null, mergedIds: [],
}))

async function fixture(drop = false, confirmDiscussion = true, onPatch: 'ok' | 'conflict' | 'lostRead' = 'ok') {
  const writes: { body: CreateWorkflow, key: string | null }[] = []
  const patches: { body: EditWorkflow, key: string | null }[] = []
  const receipt = { workflowId: crypto.randomUUID(), version: 1 }
  const path = '/api/v1/workflows/' + receipt.workflowId
  const client = createSessionClient(async (url, init) => {
    if (url === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
    if (url === '/api/v1/catalog/records?limit=30') return Response.json({
      items: records.map(record => ({ record, title: record.body, summary: '', folderIds: [], folderLabels: [],
        countsAsRun: !!record.runId, hasUntranscribedImage: false, hasExternalOnly: false })),
      scope: { folderId: null, sort: 'occurred_desc', kind: null, execution: null, filing: null },
      distinctRunCount: 2, totalMatched: records.length, nextCursor: null, asOf: stamp,
    })
    if (url === '/api/v1/workflows') {
      if (init?.method !== 'POST') return Response.json({ items: [] })
      writes.push({ body: JSON.parse(String(init.body)), key: new Headers(init.headers).get('Idempotency-Key') })
      if (drop && writes.length === 1) throw new TypeError('interrupted')
      return Response.json(receipt, { status: 201 })
    }
    if (url === path && init?.method === 'PATCH') {
      patches.push({ body: JSON.parse(String(init.body)), key: new Headers(init.headers).get('Idempotency-Key') })
      if (onPatch === 'conflict') return Response.json({ error: { code: 'VERSION_CONFLICT', retryable: false } }, { status: 409 })
      return Response.json({ ...receipt, version: 2 })
    }
    const version = String(url).endsWith('?version=2') ? 2 : 1
    const body = version === 1 ? writes[0]!.body : patches[0]!.body.changes
    const content = { code: 'WF-1', title: body.title ?? body.question, question: body.question,
      gaps: body.gaps ?? [], todos: body.todos ?? [], version }
    if (url === path + '?version=' + version) {
      if (version === 2 && onPatch === 'lostRead' && patches.length === 1) {
        return Response.json({ error: { code: 'NOT_FOUND', retryable: false } }, { status: 404 })
      }
      return Response.json({ ...receipt, ...content, steps: body.steps, graph: body.graph })
    }
    const codes = new Map(body.steps.flatMap(step => step.recordRefs.map(ref =>
      [ref.recordId, 'R-0' + (records.findIndex(row => row.recordId === ref.recordId) + 1)] as const)))
    if (url === path + '/process?version=' + version) return Response.json({
      ...content, asOf: stamp, scope: 'workflow', distinctRunCount: records.filter(r => r.runId && codes.has(r.recordId)).length,
      gaps: [...content.gaps, 'R-01 发生日期未知'],
      steps: body.steps.map(({ recordRefs }, i) =>
        ({ ...processStepFields(body, i), records: recordRefs.map(ref => codes.get(ref.recordId)) })),
      records: records.filter(row => codes.has(row.recordId)).map(({ recordId, version, kind, occurred, execution, body }) => {
        return { code: codes.get(recordId), version, kind, occurred, execution, body, sections: {}, events: [], evidence: [] }
      }),
    })
    throw new Error('Unexpected workflow request')
  })
  const account = await client.current()
  const owner = { ...account, instanceId: crypto.randomUUID(), generation: crypto.randomUUID() }
  const access = { account, client, owner, signal: new AbortController().signal }
  const onDirtyChange = vi.fn()
  const element = (active = true) => createElement(WorkflowDesk, { access, active, offline: false, onDirtyChange })
  const { rerender } = render(element())
  await screen.findByText('还没有保存的工作流。')
  fireEvent.change(screen.getByLabelText('研究问题'), { target: { value: '两个实验有何差异？' } })
  for (const name of [/^实验 · 合成实验乙/, /^实验 · 合成实验甲/, /^讨论 · 合成讨论/]) {
    fireEvent.click(screen.getByRole('checkbox', { name }))
  }
  if (confirmDiscussion) fireEvent.change(screen.getByLabelText('第 3 步状态'), { target: { value: 'done' } })
  return { writes, patches, onDirtyChange, rerender, element }
}

test('a discussion requires the author’s decision, and a planned action needs confirmation', async () => {
  const { writes } = await fixture(false, false)
  const state = screen.getByLabelText<HTMLSelectElement>('第 3 步状态')
  const save = screen.getByRole<HTMLButtonElement>('button', { name: '保存工作流' })
  expect(state.value).toBe('')
  expect(save.disabled).toBe(true)
  fireEvent.change(state, { target: { value: 'planned' } })
  expect(save.disabled).toBe(true)
  fireEvent.click(screen.getByLabelText('我已确认行动项'))
  expect(save.disabled).toBe(false)
  fireEvent.change(screen.getByLabelText('行动项'), { target: { value: '核对合成纸页' } })
  expect(save.disabled).toBe(true)
  expect(writes).toHaveLength(0)
})

test('ordered selection pins exactly the chosen revisions and opens the saved G07 timeline', async () => {
  const { writes, onDirtyChange } = await fixture()
  expect(onDirtyChange).toHaveBeenLastCalledWith(true)
  fireEvent.click(screen.getByRole('button', { name: '保存工作流' }))
  expect((await screen.findByTestId('workflow-run-count-value')).textContent).toBe('2')
  expect(writes).toHaveLength(1)
  expect(writes[0]!.body.steps.map(step => [step.order, step.recordRefs[0]])).toEqual(
    [1, 0, 2].map((index, i) => [i + 1, { recordId: records[index]!.recordId, version: index + 1 }]))
  expect(onDirtyChange).toHaveBeenLastCalledWith(false)
  const exports = within(screen.getByRole('region', { name: '导出选择' }))
  expect(exports.getByText('本次经过 · Markdown')).toBeTruthy()
  expect(exports.getByText(/本版含讨论，分享前请核对正文/)).toBeTruthy()
  expect(exports.getByRole('button', { name: '预览导出' })).toBeTruthy()
  expect(exports.getByRole('button', { name: '完整交接包' })).toBeTruthy()
  expect(exports.getByText(/本版未绑定方法模板/)).toBeTruthy()
  expect(exports.queryByRole('button', { name: '下载方法模板包' })).toBeNull()
})

test('a lost receipt and navigation preserve the original key, order and step identities', async () => {
  const { writes, rerender, element } = await fixture(true)
  fireEvent.click(screen.getByRole('button', { name: '保存工作流' }))
  await screen.findByText(/保存结果尚未核实/)
  rerender(element(false))
  expect(screen.queryByLabelText('研究问题')).toBeNull()
  rerender(element())
  await screen.findByText('还没有保存的工作流。')
  fireEvent.click(screen.getByRole('button', { name: '核实保存结果' }))
  await screen.findByTestId('workflow-view')
  expect(writes).toHaveLength(2)
  expect(writes[0]!.key).toBeTruthy()
  expect(writes[1]).toEqual(writes[0])
})

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const fill = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })

async function pinnedPlan(mismatch?: 'snapshot' | 'experiment') {
  const templateId = crypto.randomUUID(), planId = crypto.randomUUID()
  const snapshot: MethodBinding['snapshot'] = {
    scope: 'method', execution: 'planned', version: 1, title: '合成校验法',
    steps: [{ action: '核对输入', dependsOn: [], optional: false, inputs: [], outputs: [], fields: [],
      experiment: { title: '数值复核', version: 1 } }],
  }
  const experiments = [{ templateId: crypto.randomUUID(), version: 1 }]
  const method: MethodBinding = { kind: 'plan', code: 'WF-1', groups: 1, snapshot, experiments }
  const step = { id: crypto.randomUUID(), order: 1, action: '核对输入', recordRefs: [], state: 'planned' as const }
  const plan: WorkflowDetail = {
    workflowId: planId, code: 'WF-2', version: 1, title: '合成校验法 · 新计划', question: '合成校验法 · 新计划',
    method, steps: [step], graph: [{ dependsOn: [] }], gaps: [], todos: [],
  }
  const title = mismatch === 'snapshot' ? '另一方法' : snapshot.title
  const original: WorkflowDetail = {
    ...plan, title, question: title, workflowId: templateId, code: method.code,
    method: { kind: 'template', snapshot: { ...snapshot, title }, experiments: mismatch === 'experiment'
      ? [{ templateId: crypto.randomUUID(), version: 1 }] : experiments },
  }
  const reads: string[] = []
  const client = createSessionClient(async url => {
    if (url === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
    if (url === '/api/v1/catalog/records?limit=30') return Response.json({
      items: [], scope: { folderId: null, sort: 'occurred_desc', kind: null, execution: null, filing: null },
      distinctRunCount: 0, totalMatched: 0, nextCursor: null, asOf: stamp,
    })
    if (url === '/api/v1/workflows') return Response.json({ items: [
      { workflowId: planId, version: 2, title: '已执行的组合流程', code: plan.code },
      { workflowId: templateId, version: 3, title: '修订后的方法', code: method.code },
    ] })
    reads.push(String(url))
    const detail = String(url).includes(templateId) ? original : String(url).endsWith('version=2')
      ? { ...plan, version: 2, title: '已执行的组合流程', steps: [{ ...step, state: 'done' as const }] } : plan
    if (!String(url).includes('/process?')) return Response.json(detail)
    return Response.json({
      code: detail.code, version: detail.version, title: detail.title, question: detail.question,
      gaps: [], todos: [], scope: 'workflow', asOf: stamp, distinctRunCount: 0,
      records: [], steps: [{ ...processStepFields(detail, 0), records: [] }],
    })
  })
  const account = await client.current()
  const owner = { ...account, instanceId: crypto.randomUUID(), generation: crypto.randomUUID() }
  const access = { account, client, owner, signal: new AbortController().signal }
  const port = workflow.workflowClient(client, account, access.signal)
  const download = vi.spyOn(port, 'downloadMethod').mockResolvedValue(undefined)
  vi.spyOn(workflow, 'workflowClient').mockReturnValue(port)
  render(createElement(WorkflowDesk, { access, active: true, offline: false }))
  fireEvent.click(await screen.findByRole('button', { name: /已执行的组合流程/ }))
  await screen.findByRole('region', { name: '导出选择' })
  return { reads, templateId, download, snapshot }
}

test('a plan downloads only the pinned template package, even on returning to a historical workflow version', async () => {
  const { reads, templateId, download, snapshot } = await pinnedPlan()
  expect(download).not.toHaveBeenCalled()
  const group = screen.getByRole('region', { name: '导出选择' })
  for (const name of ['预览导出', '下载方法模板包', '完整交接包']) {
    expect(within(group).getByRole('button', { name })).toBeTruthy()
  }
  click('上一版')
  await screen.findByText(/正在查看历史版本/)
  click('下载方法模板包')
  await waitFor(() => expect(download).toHaveBeenCalledOnce())
  expect(reads.filter(path => path.includes(templateId))).toEqual([
    '/api/v1/workflows/' + templateId + '?version=1', '/api/v1/workflows/' + templateId + '/process?version=1',
  ])
  expect(download.mock.calls[0]![0].detail.method).toMatchObject({ kind: 'template', snapshot })
  expect(download.mock.calls[0]![1]).toBe('package')
  expect(screen.getByText(/正在查看历史版本/)).toBeTruthy()
})

test.each(['snapshot', 'experiment'] as const)('refuses a mismatched pinned %s instead of falling back to the latest method', async mismatch => {
  const { reads, download } = await pinnedPlan(mismatch)
  click('下载方法模板包')
  expect(await screen.findByText(/下载方法模板包未完成/)).toBeTruthy()
  expect(download).not.toHaveBeenCalled()
  expect(reads.some(path => path.endsWith('version=3'))).toBe(false)
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '下载方法模板包' }).disabled).toBe(false)
})

test('editor prevents cycles, keeps the aborted attempt and remaps the join on reorder and reload', async () => {
  const { writes } = await fixture()
  fill('第 3 步状态', 'aborted')
  fill('第 3 步原因', '计算中止')
  const move = (name: string) => fireEvent.click(screen.getByLabelText(name))
  move('第 3 步依赖第 1 步')
  move('第 3 步依赖第 2 步')
  move('第 1 步依赖第 3 步')
  expect(screen.getByText(/这条关系会形成循环/)).toBeTruthy()
  expect(screen.getByLabelText<HTMLButtonElement>('移除第 1 步').disabled).toBe(true)
  move('重做第 3 步')
  move('上移第 4 步')
  move('我已确认行动项')
  click('保存工作流')
  await screen.findByTestId('workflow-view')
  const body = writes[0]!.body
  expect(body.graph).toEqual([{ dependsOn: [] }, { dependsOn: [] },
    { dependsOn: [], retryOf: 4 }, { dependsOn: [1, 2] }])
  expect(body.steps[2]).toMatchObject({ state: 'planned', recordRefs: [] })
  expect(body.steps[3]).toMatchObject({ state: 'aborted', reason: '计算中止' })
  click('修订工作流')
  expect(screen.getByLabelText<HTMLInputElement>('第 4 步依赖第 2 步').checked).toBe(true)
  expect(screen.getByText(/重做自第 4 步/)).toBeTruthy()
})

test('an edited attempt needs saving before retry, and a new retry stays removable after more edits', async () => {
  const { patches } = await fixture()
  click('保存工作流')
  await screen.findByTestId('workflow-view')
  click('修订工作流')
  fill('第 1 步原因', '与原版不同')
  expect(screen.getByLabelText<HTMLButtonElement>('重做第 1 步').disabled).toBe(true)
  expect(screen.getByText(/原尝试已修改/)).toBeTruthy()
  click('重做第 2 步')
  fill('第 4 步行动', '编辑新重做，清除单层撤销')
  click('移除第 4 步')
  expect(screen.queryByLabelText('第 4 步行动')).toBeNull()
  fill('第 2 步原因', '继续修订')
  click('保存修订')
  await screen.findByTestId('workflow-view')
  expect(patches[0]!.body.changes.steps.map(s => s.reason)).toEqual(['与原版不同', '继续修订', undefined])
})

test('confirmed discard starts a fresh workflow without the previous editor’s undo history', async () => {
  const { writes, onDirtyChange } = await fixture()
  click('移除第 3 步')
  click('移除第 2 步')
  expect(screen.getByText('撤销上次调整')).toBeTruthy()
  click('放弃本次编辑')
  click('确认放弃')
  expect(screen.getByLabelText<HTMLInputElement>('研究问题').value).toBe('')
  expect(screen.queryByLabelText('第 1 步行动')).toBeNull()
  expect(screen.queryByText('撤销上次调整')).toBeNull()
  expect(onDirtyChange).toHaveBeenLastCalledWith(false)
  expect(writes).toHaveLength(0)
})

async function revise(outcome: 'ok' | 'conflict' | 'lostRead' = 'ok') {
  const context = await fixture(false, true, outcome)
  click('保存工作流')
  await screen.findByTestId('workflow-view')
  click('修订工作流')
  return context
}

test('PATCH keeps step identities and exact pins; the previous revision is still readable', async () => {
  const { writes, patches } = await revise()
  click('上移第 2 步')
  expect(document.activeElement?.getAttribute('aria-label')).toBe('下移第 1 步')
  fill('第 1 步原因', '先检查第一份合成记录')
  fill('缺项', '缺校准日期')
  fill('行动项', '请核对读数')
  fireEvent.click(screen.getByLabelText('我已确认行动项'))
  click('保存修订')
  await screen.findByTestId('workflow-view')
  expect(patches).toHaveLength(1)
  const { body, key } = patches[0]!
  const original = writes[0]!.body.steps
  expect(body.baseVersion).toBe(1)
  expect(key).not.toBe(writes[0]!.key)
  expect(body.changes.steps).toEqual([
    { ...original[1], order: 1, reason: '先检查第一份合成记录' },
    { ...original[0], order: 2 }, original[2],
  ])
  expect(body.changes.gaps).toEqual(['缺校准日期'])
  expect(body.changes.todos).toEqual(['请核对读数'])
  click('上一版')
  await screen.findByText(/正在查看历史版本/)
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '修订工作流' }).disabled).toBe(true)
  click('下一版')
  await screen.findByDisplayValue('请核对读数')
})

test('split, insert and remove only change the workflow and repeat references do not add runs', async () => {
  const { patches } = await revise()
  click('拆分第 1 步')
  fill('第 2 步行动', '对照同一次实验')
  fill('第 2 步状态', 'done')
  click('在第 2 步后插入步骤')
  expect(screen.getByLabelText<HTMLTextAreaElement>('第 3 步行动').value).toBe('')
  click('移除第 3 步')
  click('保存修订')
  expect((await screen.findByTestId('workflow-run-count-value')).textContent).toBe('2')
  const { steps } = patches[0]!.body.changes
  expect(steps).toHaveLength(4)
  expect(steps[0]!.id).not.toBe(steps[1]!.id)
  expect(steps[0]!.recordRefs).toEqual(steps[1]!.recordRefs)
})

test('a rejected stale edit stays editable without silently overwriting the current version', async () => {
  const { patches, writes } = await revise('conflict')
  fill('第 1 步原因', '保留我的核对结果')
  click('保存修订')
  await screen.findByText(/已有更新版本/)
  expect(screen.getByLabelText<HTMLTextAreaElement>('第 1 步原因').value).toBe('保留我的核对结果')
  expect(screen.queryByText('保存修订')).toBeNull()
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '另存为新工作流' }).disabled).toBe(false)
  expect(patches).toHaveLength(1)
  expect(writes).toHaveLength(1)
})

test('a rejected GET following a PATCH is never treated as a rejected write', async () => {
  const { patches } = await revise('lostRead')
  fill('第 1 步原因', '核实回执')
  click('保存修订')
  await screen.findByText(/保存结果尚未核实/)
  click('核实保存结果')
  await screen.findByTestId('workflow-view')
  expect(patches).toHaveLength(2)
  expect(patches[0]!.key).toBeTruthy()
  expect(patches[1]).toEqual(patches[0])
})
