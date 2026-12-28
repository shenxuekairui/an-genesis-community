/** @vitest-environment jsdom */
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { HandoffInput } from '../../../../contracts/handoff-input.ts'
import { TransferView, type TransferPreview, type TransferSelection, type TransferViewProps } from './index.ts'

afterEach(cleanup)

const managed = { code: 'S-2', version: 3 }
const external = { code: 'S-1', version: 1 }
const occurred = { precision: 'unknown', localDate: null } as const
function sample(): HandoffInput {
  return {
    format: 'an-genesis-handoff-input', version: 1,
    process: {
      scope: 'workflow', code: 'WF-8', version: 4, title: '合成工作流', asOf: '2026-12-23T12:34:00Z',
      question: '观察变化', distinctRunCount: 1, gaps: [], todos: [],
      records: [
        { code: 'E-018', kind: 'experiment', version: 2, execution: 'ended', occurred, sections: {},
          events: [], body: '历史实测', evidence: [
            { ...external, status: 'external' }, { ...managed, status: 'missing' },
          ] },
        { code: 'D-9', kind: 'discussion', version: 1, execution: 'draft', occurred, sections: {},
          events: [], body: '私人讨论正文', evidence: [] },
      ],
      steps: [{ action: '观察', state: 'done', records: ['E-018', 'D-9'] }],
    },
    method: { scope: 'method', version: 2, execution: 'planned', title: '观察方法',
      steps: [{ action: '核对', dependsOn: [], fields: [], optional: false, inputs: [], outputs: [] }] },
    runs: [{ code: 'R-1', records: ['E-018'] }], analyses: [], measurements: [],
    sources: [{ ...external, kind: 'external' }, { ...managed, kind: 'managed', files: [
      { status: 'included', name: '重复.csv', path: 'files/000001.bin', bytes: 20, sha256: 'a'.repeat(64) },
      { status: 'unselected', name: '重复.csv' },
      { status: 'missing', name: '重复.csv' },
    ] }],
  }
}

function receipt(extra: Partial<TransferPreview> = {}): TransferPreview {
  return {
    previewId: 'preview', snapshotId: 'snapshot', bytes: 545,
    counts: { records: 1, steps: 1, distinctRuns: 1 }, external: 1, missing: 0,
    privateWarnings: ['请核对对照说明'], redactions: ['操作者'], ...extra,
  }
}

function setup(input = sample()) {
  const onPreview = vi.fn<TransferViewProps['onPreview']>(async () => receipt())
  const onConfirm = vi.fn<TransferViewProps['onConfirm']>(async () => {})
  const onCancel = vi.fn()
  function Host({ contextKey, source }: { contextKey: string, source: HandoffInput }) {
    const [selection, setSelection] = useState<TransferSelection | null>(null)
    return <TransferView contextKey={contextKey} input={source} selection={selection} onChange={setSelection}
      onPreview={onPreview} onConfirm={onConfirm} onCancel={onCancel} />
  }
  const view = render(<Host contextKey="alpha" source={input} />)
  return { ...view, onPreview, onConfirm, onCancel, switchTo(contextKey: string, source = input) {
    view.rerender(<Host contextKey={contextKey} source={source} />)
  } }
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const choose = (name: string) => fireEvent.click(screen.getByRole('radio', { name }))
const check = (name: RegExp) => fireEvent.click(screen.getByRole('checkbox', { name }))
async function review() {
  fireEvent.click(button('预览导出'))
  return within(await screen.findByRole('dialog', { name: '核对导出范围' }))
}

test('process preview is fixed to a single revision and cancelling never confirms it', async () => {
  const { onPreview, onConfirm, onCancel } = setup()
  const dialog = await review()
  expect(onPreview.mock.calls[0]?.[0]).toEqual({ scope: 'process',
    workflow: { code: 'WF-8', version: 4, asOf: '2026-12-23T12:34:00Z' } })
  expect(dialog.getByText(/1 条记录.*1 次运行/)).toBeTruthy()
  expect(dialog.getByText(/545 字节/)).toBeTruthy()
  expect(dialog.getByText(/外部位置 1 项，仅引用/)).toBeTruthy()
  expect(dialog.getByText(/将脱敏 操作者/)).toBeTruthy()
  expect(dialog.getByText('请核对对照说明')).toBeTruthy()
  fireEvent.click(button('取消'))
  expect(onCancel).toHaveBeenCalledOnce()
  expect(onConfirm).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('method export leaves all historical selections and display codes behind', async () => {
  const { onPreview, onConfirm, container } = setup()
  choose('完整交接包')
  check(/第 2 份/)
  check(/包含讨论/)
  choose('仅方法模板')
  onPreview.mockResolvedValueOnce(receipt({
    counts: { records: 0, steps: 1, distinctRuns: 0 }, external: 0, privateWarnings: [], redactions: [],
  }))
  await review()
  expect(container.textContent).not.toMatch(/WF-8|E-018|D-9|S-1|S-2|重复.csv|私人讨论正文|历史实测/)
  expect(onPreview.mock.calls[0]?.[0]).toEqual({ scope: 'method', methodVersion: 2 })
  fireEvent.click(button('确认导出'))
  await screen.findByText('已提交导出请求。')
  expect(onConfirm.mock.calls[0]?.[0]).toEqual({ previewId: 'preview', allowMissing: false })
  choose('完整交接包')
  expect(screen.queryAllByRole('checkbox', { checked: true })).toHaveLength(0)
})

test('an unavailable method and external-only sources cannot imply a template or bundled originals', async () => {
  const flow = sample()
  delete flow.method
  flow.sources.pop()
  flow.process.records[0]!.evidence.pop()
  const { onPreview, container } = setup(flow)
  expect((screen.getByRole('radio', { name: '仅方法模板' }) as HTMLInputElement).disabled).toBe(true)
  choose('完整交接包')
  expect(screen.getByText(/外部位置仅保留引用/)).toBeTruthy()
  const dialog = await review()
  expect(dialog.getByText('不附原件')).toBeTruthy()
  expect(dialog.getByText(/未选方法模板/)).toBeTruthy()
  expect(container.textContent).not.toContain('已打包')
  expect(onPreview.mock.calls[0]?.[0]).toEqual({ scope: 'handoff', files: [], excludeRefs: ['D-9'],
    workflow: { code: 'WF-8', version: 4, asOf: '2026-12-23T12:34:00Z' } })
})

test('duplicate names retain slot identity, full originals and missing files require separate consent', async () => {
  const { onPreview, onConfirm, container } = setup()
  choose('完整交接包')
  check(/附上方法模板/)
  check(/第 3 份/)
  check(/第 1 份/)
  onPreview.mockResolvedValueOnce(receipt({ missing: 1, missingFiles: [{ ...managed, slot: 3 }] }))
  const dialog = await review()
  expect(onPreview.mock.calls[0]?.[0]).toEqual({ scope: 'handoff', methodVersion: 2, excludeRefs: ['D-9'],
    workflow: { code: 'WF-8', version: 4, asOf: '2026-12-23T12:34:00Z' },
    files: [{ ...managed, slot: 1 }, { ...managed, slot: 3 }] })
  expect(container.textContent).not.toMatch(/000001.bin|私人讨论正文/)
  expect(dialog.getByText(/缺失 · S-2 第 3 版 第 3 份/)).toBeTruthy()
  expect(dialog.getByText(/拟附 · S-2 第 3 版 第 1 份/)).toBeTruthy()
  expect(button('确认导出').disabled).toBe(true)
  check(/整份原件中的私人信息/)
  expect(button('确认导出').disabled).toBe(true)
  check(/同意缺件导出/)
  fireEvent.click(button('确认导出'))
  await screen.findByText('已提交导出请求。')
  expect(onConfirm).toHaveBeenCalledOnce()
  expect(onConfirm.mock.calls[0]?.[0]).toEqual({ previewId: 'preview', allowMissing: true })
})

test('retrying missing originals discards consent and binds confirmation to the new preview only', async () => {
  const { onPreview, onConfirm } = setup()
  choose('完整交接包')
  check(/第 3 份/)
  onPreview.mockResolvedValueOnce(receipt({ missing: 1, missingFiles: [{ ...managed, slot: 3 }] }))
    .mockResolvedValueOnce(receipt({ previewId: 'rechecked' }))
  await review()
  check(/同意缺件导出/)
  fireEvent.click(button('重试缺件'))
  await screen.findByText(/拟附 · S-2/)
  expect(button('确认导出').disabled).toBe(true)
  check(/整份原件中的私人信息/)
  fireEvent.click(button('确认导出'))
  await screen.findByText('已提交导出请求。')
  expect(onConfirm.mock.calls[0]?.[0]).toEqual({ previewId: 'rechecked', allowMissing: false })
})

test.each(['cancel', 'change', 'session'] as const)('%s invalidates an outstanding preview even if it resolves late', async action => {
  const { onPreview, onConfirm, switchTo } = setup()
  choose('完整交接包')
  check(/第 2 份/)
  let resolve!: (preview: TransferPreview) => void
  onPreview.mockReturnValueOnce(new Promise(done => { resolve = done }))
  fireEvent.click(button('预览导出'))
  if (action === 'cancel') fireEvent.click(button('取消预览'))
  else if (action === 'session') switchTo('beta')
  else check(/第 1 份/)
  expect(onPreview.mock.calls[0]?.[1].aborted).toBe(true)
  await act(async () => resolve(receipt()))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(onConfirm).not.toHaveBeenCalled()
  if (action === 'session') expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
})

test('a revision change closes confirmation and invalid snapshots never call the host', async () => {
  const { onPreview, onConfirm, switchTo } = setup()
  choose('完整交接包')
  await review()
  const next = sample()
  next.process.version++
  switchTo('alpha', next)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText(/版本已变更/)).toBeTruthy()
  fireEvent.click(button('重置范围'))
  switchTo('alpha', Object.assign(next, { privatePath: 'not-for-display' }))
  expect(screen.getByRole('alert').textContent).not.toContain('not-for-display')
  expect(onPreview).toHaveBeenCalledOnce()
  expect(onConfirm).not.toHaveBeenCalled()
})

test('refuse a missing attachment reported against an unselected source position', async () => {
  const { onPreview, onConfirm } = setup()
  choose('完整交接包')
  check(/第 1 份/)
  onPreview.mockResolvedValueOnce(receipt({ missing: 1, missingFiles: [{ ...managed, slot: 2 }] }))
  fireEvent.click(button('预览导出'))
  expect((await screen.findByRole('alert')).textContent).toContain('无法核对预览')
  expect(onConfirm).not.toHaveBeenCalled()
})

test('confirmation errors retain the frozen choice and an outstanding retry cannot report success after a switch', async () => {
  const { onConfirm, switchTo, container } = setup()
  let finish!: () => void
  onConfirm.mockRejectedValueOnce(new Error('private-path')).mockReturnValueOnce(new Promise<void>(done => { finish = done }))
  await review()
  fireEvent.click(button('确认导出'))
  expect((await screen.findByRole('alert')).textContent).toContain('导出结果未确认')
  expect(container.textContent).not.toContain('private-path')
  fireEvent.click(button('确认导出'))
  fireEvent.click(button('正在提交…'))
  expect(onConfirm).toHaveBeenCalledTimes(2)
  expect(onConfirm.mock.calls[1]?.[0]).toEqual(onConfirm.mock.calls[0]?.[0])
  switchTo('beta')
  expect(onConfirm.mock.calls[1]?.[1].aborted).toBe(true)
  await act(async () => finish())
  expect(screen.queryByText('已提交导出请求。')).toBeNull()
})
