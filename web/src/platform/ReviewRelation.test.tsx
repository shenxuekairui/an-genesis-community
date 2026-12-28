// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import type { RelationDecision } from '../../../contracts/review-relation.ts'
import type { WorkflowDetail } from '../../../contracts/workflows.ts'
import type { Receipt } from './ModelReceipts.tsx'
import { ReviewRelation } from './ReviewRelation.tsx'
import { SessionRequestError } from './request-error.ts'

afterEach(cleanup)

const id = () => crypto.randomUUID()
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const click = (name: string) => fireEvent.click(button(name))
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const reason = '原始交接单已核对'

function setup() {
  const owner = new AbortController()
  const target = { recordId: id(), version: 3 }
  const source = { sourceId: id(), version: 1, locator: { kind: 'text' as const, start: 0, end: 4 } }
  const candidate = id(), other = id()
  const result: ModelSuggestions = {
    transcript: '交接步骤', suggestions: [candidate, other].map(key => ({
      id: key, sourceRefs: [source], targetRef: target, role: 'relationship',
      value: '第 3 步应在第 1 步之前', reason: '仅是建议', uncertain: false,
    })),
  }
  const modelId = 'synthetic'
  const item: Receipt = {
    job: { jobId: id(), modelId, status: 'succeeded', elapsedMs: 12, failure: null },
    request: { targetVersions: [target], sourceRefs: [source], modelId, context: '' },
    preview: { modelId, previewId: id(), scopeDigest: 'a'.repeat(64), expiresAt: '2026-12-26T00:00:00.000Z',
      renderedInputs: { context: '', items: [{ kind: 'text', text: '交接步骤' }] } }, result,
  }
  const summary = { workflowId: id(), version: 7, title: '复核步骤', code: 'WF-7' }
  const parent = id(), child = id(), second = id()
  const flow: WorkflowDetail = {
    ...summary, question: '怎样复核', gaps: [], todos: [],
    steps: [
      { id: parent, order: 1, action: '交接', state: 'done', recordRefs: [] },
      { id: second, order: 2, action: '备份', state: 'done', recordRefs: [{ ...target, version: 2 }] },
      { id: child, order: 3, action: '复核', state: 'planned', reason: '原有理由', recordRefs: [target] },
    ],
    graph: [{ dependsOn: [] }, { dependsOn: [] }, { dependsOn: [2] }],
  }
  const saved = structuredClone(flow)
  saved.version = 8
  saved.graph![2]!.dependsOn.push(1)
  saved.steps[2]!.reason = '原有理由\n前置关系核对意见　' + reason
  const listWorkflows = vi.fn(async (_signal: AbortSignal) => ({ items: [summary] }))
  const readWorkflow = vi.fn(async (_id: string, _signal: AbortSignal) => flow)
  const save = vi.fn<(signal: AbortSignal) => Promise<WorkflowDetail>>().mockResolvedValue(saved)
  const command = { confirmed: false, save }
  const prepareRelation = vi.fn((_job: Receipt['job'], _scope: Receipt['request'], _flow: WorkflowDetail,
    _decision: RelationDecision) => command)
  const models = { listWorkflows, readWorkflow, prepareRelation }
  const control = { readOnly: false, report: vi.fn() }
  const undo = vi.fn((_before: WorkflowDetail, _saved: WorkflowDetail) => <p>撤销入口</p>)
  const props = { control, models, candidate, result, item, signal: owner.signal, active: true, undo }
  return { props, owner, other, target, parent, child, second, flow, saved, command, save, models }
}
type Setup = ReturnType<typeof setup>

async function pick(f: Setup) {
  click('选择工作流')
  await screen.findByLabelText('工作流')
  change('工作流', f.flow.workflowId)
}

async function preview(f: Setup) {
  await pick(f)
  await screen.findByLabelText('目标步骤')
  change('目标步骤', f.child)
  change('前置步骤', f.parent)
  change('关系理由', reason)
  click('预览前置关系')
}

test('only the human sets the two steps, direction and reason, with cancellable preview and exact K5 readback', async () => {
  const f = setup()
  const { props, models, child, parent, flow, save } = f
  const page = render(<ReviewRelation {...props} />)
  expect(models.listWorkflows).not.toHaveBeenCalled()
  await pick(f)
  const destination = await screen.findByLabelText('目标步骤') as HTMLSelectElement
  expect(Array.from(destination.options, item => item.value)).toEqual(['', child])
  expect(destination.value).toBe('')
  change('目标步骤', child)
  const prior = screen.getByLabelText('前置步骤') as HTMLSelectElement
  expect(prior.value).toBe('')
  expect(Array.from(prior.options, item => item.value)).not.toContain(child)
  change('前置步骤', parent)
  change('关系理由', '  ')
  expect(button('预览前置关系').disabled).toBe(true)
  change('关系理由', reason)
  click('预览前置关系')
  const text = screen.getByRole('region', { name: '确认前置关系' }).textContent
  expect(text).toContain('第 7 版 → 第 8 版')
  expect(text).toContain('先完成 第 1 步 · 交接')
  expect(text).toContain('再进行 第 3 步 · 复核')
  expect(text).toContain('2 → 2、1')
  expect(text).toContain('原有理由\n前置关系核对意见　' + reason)
  expect(text).not.toContain('第 3 步应在第 1 步之前')
  click('取消写入')
  expect(models.prepareRelation).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  click('预览前置关系')
  click('确认写入工作流')
  await screen.findByText('已建立前置关系 · WF-7 第 8 版')
  expect(models.prepareRelation).toHaveBeenCalledWith(props.item.job, props.item.request, flow, {
    suggestionId: props.candidate, target: f.target, stepId: child, prerequisiteId: parent, reason,
    workflow: { workflowId: flow.workflowId, version: 7 }, confirmDependency: true,
  })
  expect(props.control.report.mock.calls).toEqual([['writing'], ['related']])
  expect(props.undo).toHaveBeenCalledWith(flow, f.saved)
  expect(flow.graph![2]!.dependsOn).toEqual([2])
  const readOnly = { ...props.control, readOnly: true }
  page.rerender(<ReviewRelation {...props} control={readOnly} />)
  expect(screen.getByText('撤销入口')).toBeTruthy()
  page.rerender(<ReviewRelation {...props} candidate={f.other} />)
  expect(screen.queryByText('撤销入口')).toBeNull()
  expect(button('选择工作流')).toBeTruthy()
  page.rerender(<ReviewRelation {...props} control={readOnly} />)
  expect(screen.getByText('撤销入口')).toBeTruthy()
  expect(save).toHaveBeenCalledOnce()
})

test('no write entry for other roles, unclear suggestions, wrong targets, unavailable controls or inactive review', () => {
  const { props, models } = setup()
  const { result, item } = props
  const page = render(<ReviewRelation {...props} active={false} />)
  expect(page.container.textContent).toBe('')
  for (const patch of [{ role: 'result' as const }, { uncertain: true }, { targetRef: { recordId: id(), version: 1 } }]) {
    const changed = { ...result, suggestions: [{ ...result.suggestions[0]!, ...patch }] }
    page.rerender(<ReviewRelation {...props} result={changed} />)
    expect(page.container.textContent).toBe('')
  }
  page.rerender(<ReviewRelation {...props} control={{ ...props.control, readOnly: true }} />)
  expect(page.container.textContent).toBe('')
  const request = { ...item.request, targetVersions: [...item.request.targetVersions, { recordId: id(), version: 1 }] }
  page.rerender(<ReviewRelation {...props} item={{ ...item, request }} />)
  expect(page.container.textContent).toBe('')
  expect(models.listWorkflows).not.toHaveBeenCalled()
})

test('rejects a shifted workflow head and does not offer steps pinned only to an older target', async () => {
  const f = setup()
  f.models.readWorkflow.mockResolvedValueOnce({ ...f.flow, version: 8 })
  render(<ReviewRelation {...f.props} />)
  await pick(f)
  await screen.findByText(/工作流版本已变化/)
  expect(screen.queryByLabelText('目标步骤')).toBeNull()
  f.flow.steps[2]!.recordRefs = []
  change('工作流', f.flow.workflowId)
  await screen.findByText(/没有步骤引用这版目标记录/)
  expect(screen.queryByLabelText('目标步骤')).toBeNull()
  expect(f.models.prepareRelation).not.toHaveBeenCalled()
})

test.each(['duplicate', 'cycle'])('the real graph rules reject a %s before confirmation', async kind => {
  const f = setup()
  if (kind === 'duplicate') f.flow.graph![2]!.dependsOn.push(1)
  else f.flow.graph![0]!.dependsOn.push(3)
  render(<ReviewRelation {...f.props} />)
  await preview(f)
  expect(screen.getByRole('alert').textContent).toContain('无法添加')
  expect(f.models.prepareRelation).not.toHaveBeenCalled()
})

test('the same attempt survives switches and a failed retry, and only a matching readback unlocks undo', async () => {
  const f = setup()
  const readonly = { ...f.props, control: { ...f.props.control, readOnly: true } }
  f.save.mockRejectedValueOnce(new Error('private'))
    .mockRejectedValueOnce(new SessionRequestError('FORBIDDEN', 403, false, undefined, 0, false))
    .mockImplementationOnce(async () => { f.command.confirmed = true; return { ...f.saved, graph: [] } })
  const page = render(<ReviewRelation {...f.props} />)
  await preview(f)
  click('确认写入工作流')
  await screen.findByText('重试原提交')
  page.rerender(<ReviewRelation {...f.props} candidate={f.other} />)
  expect(screen.queryByText('重试原提交')).toBeNull()
  page.rerender(<ReviewRelation {...readonly} />)
  click('重试原提交')
  await screen.findByText('重试原提交')
  click('重试原提交')
  await screen.findByText('重新读取已保存版本')
  expect(f.props.undo).not.toHaveBeenCalled()
  expect(document.body.textContent).not.toContain('private')
  click('重新读取已保存版本')
  await screen.findByText('撤销入口')
  expect(f.models.prepareRelation).toHaveBeenCalledOnce()
  expect(f.save).toHaveBeenCalledTimes(4)
  expect(f.props.control.report).toHaveBeenLastCalledWith('related')
})

test.each(['STALE_PREVIEW', 'REVIEW_LINK_REQUIRED'])('a confirmed first refusal releases the decision for %s', async code => {
  const f = setup()
  f.save.mockRejectedValueOnce(new SessionRequestError(code, 409))
  render(<ReviewRelation {...f.props} />)
  await preview(f)
  click('确认写入工作流')
  await screen.findByText('返回核对')
  expect(f.props.control.report.mock.calls).toEqual([['writing'], [undefined]])
  expect(f.props.undo).not.toHaveBeenCalled()
  click('返回核对')
  expect(button('选择工作流')).toBeTruthy()
})

test('a late write belongs to its own suggestion, while session abort hides the result', async () => {
  const f = setup()
  let resolve!: (saved: WorkflowDetail) => void
  f.save.mockImplementationOnce(() => new Promise<WorkflowDetail>(done => { resolve = done }))
  const page = render(<ReviewRelation {...f.props} />)
  await preview(f)
  click('确认写入工作流')
  const other = { readOnly: false, report: vi.fn() }
  page.rerender(<ReviewRelation {...f.props} candidate={f.other} control={other} />)
  await act(async () => resolve(f.saved))
  expect(f.props.control.report).toHaveBeenLastCalledWith('related')
  expect(other.report).not.toHaveBeenCalled()
  expect(screen.queryByText('撤销入口')).toBeNull()
  page.rerender(<ReviewRelation {...f.props} />)
  expect(screen.getByText('撤销入口')).toBeTruthy()
  act(() => f.owner.abort())
  expect(page.container.textContent).toBe('')
})

test('leaving review aborts a pending read and hides unconfirmed choices', async () => {
  const f = setup()
  let resolve!: (flow: WorkflowDetail) => void
  f.models.readWorkflow.mockImplementationOnce(() => new Promise<WorkflowDetail>(done => { resolve = done }))
  const page = render(<ReviewRelation {...f.props} />)
  await pick(f)
  page.rerender(<ReviewRelation {...f.props} active={false} />)
  expect(f.models.readWorkflow.mock.calls[0]![1].aborted).toBe(true)
  await act(async () => resolve(f.flow))
  page.rerender(<ReviewRelation {...f.props} />)
  await preview(f)
  page.rerender(<ReviewRelation {...f.props} active={false} />)
  page.rerender(<ReviewRelation {...f.props} />)
  await waitFor(() => expect(button('选择工作流')).toBeTruthy())
  expect(f.save).not.toHaveBeenCalled()
})
