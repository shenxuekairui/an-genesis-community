// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { TemplateSnapshot } from '../../../contracts/template.ts'
import { pureMethod } from '../../../contracts/workflow-method.ts'
import type { WorkflowPage, workflowClient } from './workflow-client.ts'
import { WorkflowMethod } from './WorkflowMethod.tsx'
import { selectedExperiments } from './workflow-method.ts'

afterEach(cleanup)

test('after dropping a step, keep only the experiment pin attached to the retained offset', () => {
  const experiments = [1, 2].map(() => ({ templateId: crypto.randomUUID(), version: 1 }))
  const steps = [true, false, true].map((linked, i) => ({
    action: '操作 ' + i, optional: false, inputs: [], outputs: [], dependsOn: [], fields: [],
    ...(linked ? { experiment: { title: '重名', version: 1 } } : {}),
  }))
  const method = { kind: 'template', experiments, snapshot: {
    title: '空白法', scope: 'method', version: 1, execution: 'planned', steps,
  } } as const
  expect(selectedExperiments(method, [], [1, 2])).toEqual([experiments[1]])
  expect(selectedExperiments(method, [], [1])).toEqual([])
})
function open(size = 3) {
  const workflowId = crypto.randomUUID()
  const steps = ['历史实测 38.1', 'E-018 私人讨论', 'L-18', ...Array<string>(size - 3).fill('历史')].map((action, i) => ({
    id: crypto.randomUUID(), order: i + 1, action, state: 'done' as const, recordRefs: [],
    parameters: '历史温度 300 K', output: 'D:/private/fid.txt',
  }))
  const detail = { workflowId, code: 'WF-123', title: 'E-018', question: 'L-18', version: 3, steps,
    graph: steps.map((_, i) => ({ dependsOn: i === 2 ? [1, 2] : [],
      inputs: ['仅限内部的角色'], outputs: ['实测值 38.5 mV'] })), gaps: [], todos: [] }
  const page: WorkflowPage = {
    workflowId, detail, pins: new Map(), snapshot: {
      ...detail, scope: 'workflow', records: [], steps: steps.map(s => ({ action: s.action, state: s.state, records: [] })),
      distinctRunCount: 0, asOf: '2026-12-24T00:00:00Z',
    },
  }
  const saveMethod = vi.fn(async (_page: WorkflowPage, _snapshot: TemplateSnapshot, _pins: unknown, _key: string) => page)
  const startPlan = vi.fn(async () => page)
  const downloadMethod = vi.fn()
  const remember = vi.fn()
  const port = { saveMethod, startPlan, downloadMethod } as unknown as ReturnType<typeof workflowClient>
  render(<WorkflowMethod page={page} port={port} extracting canEdit onBusy={() => {}}
    onExtract={() => {}} remember={remember} />)
  return { saveMethod, startPlan, downloadMethod, remember }
}

test('mounted G14 preview and export receive only explicitly edited names and the join, with a stable retry', async () => {
  const { saveMethod, downloadMethod } = open()
  expect(screen.getByTestId('method-view-root').textContent).not.toContain('固定 v0')
  fireEvent.change(screen.getByTestId('method-title-input'), { target: { value: '空白复核法' } })
  fireEvent.change(screen.getByTestId('method-action-input-step-1'), { target: { value: '处理输入' } })
  fireEvent.click(screen.getByTestId('method-preview-md-btn'))
  const text = screen.getByTestId('method-markdown-output').textContent
  expect(text).toContain('处理输入')
  expect(text).not.toMatch(/历史实测|私人讨论|E-018|L-18|WF-123|private|仅限内部|38.5/)
  saveMethod.mockRejectedValueOnce(new Error('lost'))
  fireEvent.click(screen.getByTestId('method-export-btn'))
  await screen.findByText(/操作未完成。请检查连接/)
  fireEvent.click(screen.getByTestId('method-export-btn'))
  await waitFor(() => expect(downloadMethod).toHaveBeenCalledOnce())
  const call = saveMethod.mock.calls[0]!
  expect(pureMethod(call[1])).toBe(true)
  expect(call[1].steps[2]!.dependsOn).toEqual([1, 2])
  expect(call[1].steps.every(s => !s.inputs.length && !s.outputs.length)).toBe(true)
  expect(call[1].version).toBe(1)
  expect(call[3]).toBe(saveMethod.mock.calls[1]![3])
})

test('reviewed generic roles are explicit, never seeded by execution text, and can be reused', async () => {
  const { saveMethod } = open()
  const inputs = screen.getByLabelText<HTMLInputElement>('第 1 步通用输入角色')
  const outputs = screen.getByLabelText<HTMLInputElement>('第 1 步通用产出角色')
  expect([inputs.value, outputs.value]).toEqual(['', ''])
  fireEvent.change(inputs, { target: { value: '原料、对照' } })
  fireEvent.change(outputs, { target: { value: '成品' } })
  fireEvent.click(screen.getByTestId('method-reconfirm-changes-btn'))
  fireEvent.click(screen.getByTestId('method-export-btn'))
  await waitFor(() => expect(saveMethod).toHaveBeenCalledOnce())
  expect(saveMethod.mock.calls[0]![1].steps[0]).toMatchObject({ inputs: ['原料', '对照'], outputs: ['成品'] })
})

test('13 steps × 20 groups shows the valid maximum without writing a method version or plan', async () => {
  const { saveMethod, startPlan, remember } = open(13)
  const groups = screen.getByTestId('method-plan-group-count')
  const create = screen.getByTestId<HTMLButtonElement>('method-create-plan-btn')
  fireEvent.change(groups, { target: { value: '20' } })
  expect(create.disabled).toBe(true)
  expect(groups.getAttribute('aria-invalid')).toBe('true')
  fireEvent.click(create)
  expect(document.querySelector('dialog[open]')).toBeNull()
  await screen.findByText(/按当前步骤最多可建 19 组/)
  expect(saveMethod).not.toHaveBeenCalled()
  expect(startPlan).not.toHaveBeenCalled()
  expect(remember).not.toHaveBeenCalled()
  fireEvent.change(groups, { target: { value: '19' } })
  expect(create.disabled).toBe(false)
  fireEvent.click(create)
  fireEvent.click(screen.getByTestId('method-new-plan-dialog-confirm'))
  await waitFor(() => expect(startPlan).toHaveBeenCalledWith(expect.anything(), 19, expect.any(String)))
})

test('new plan confirmation saves a fixed method before starting groups and blocks leaked codes', async () => {
  const { saveMethod, startPlan } = open()
  const input = screen.getByTestId('method-action-input-step-1')
  fireEvent.change(input, { target: { value: 'E-018 记录' } })
  const button = screen.getByTestId<HTMLButtonElement>('method-create-plan-btn')
  fireEvent.click(button)
  if (screen.queryByTestId('method-new-plan-dialog-confirm')) fireEvent.click(screen.getByTestId('method-new-plan-dialog-confirm'))
  expect(saveMethod).not.toHaveBeenCalled()
  fireEvent.change(input, { target: { value: '准备溶液' } })
  fireEvent.change(screen.getByTestId('method-plan-group-count'), { target: { value: '2' } })
  fireEvent.click(button)
  fireEvent.click(screen.getByTestId('method-new-plan-dialog-confirm'))
  await waitFor(() => expect(startPlan).toHaveBeenCalledOnce())
  expect(saveMethod).toHaveBeenCalledOnce()
  expect(startPlan).toHaveBeenCalledWith(expect.anything(), 2, expect.any(String))
})
