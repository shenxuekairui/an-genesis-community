// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { ModelSuggestion, ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import type { RecordReceipt } from '../../../contracts/records.ts'
import type { ReviewFields } from '../../../contracts/review-fields.ts'
import { ModelReceipts, type Receipt } from './ModelReceipts.tsx'
import { ModelReview } from './ModelReview.tsx'
import { modelRequests, type ModelPort } from './model-requests.ts'
import { ReviewBatch } from './ReviewBatch.tsx'
import { SessionRequestError } from './request-error.ts'

afterEach(cleanup)
const uuid = () => crypto.randomUUID()
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const click = (name: string) => act(async () => { fireEvent.click(button(name)) })
const absent = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull()
const check = (i: number) => screen.getByLabelText<HTMLInputElement>('选择建议 ' + i)
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const compare = '核对批量采纳'
const preview = '预览批量采纳'
const confirm = '确认批量采纳'
const undo = '撤销本次批量采纳'
const confirmUndo = '确认撤销批量采纳'
const reason = '已分别核实两项来源。'

function panel(roles: ModelSuggestion['role'][] = ['observation', 'observation', 'result']) {
  const target = { recordId: uuid(), version: 4, revisionId: uuid(), runId: uuid() }
  const accepted = { ...target, revisionId: uuid(), version: 5 }
  const undone = { ...target, revisionId: uuid(), version: 6 }
  const modelId = 'synthetic.test', jobId = uuid()
  const sourceRefs = [1, 2].map(version => ({
    sourceId: uuid(), version, locator: { kind: 'text' as const, start: 0, end: 2 },
  }))
  const result: ModelSuggestions = { transcript: '蓝色，澄清', suggestions: roles.map((role, index) => ({
    id: uuid(), role, sourceRefs: [sourceRefs[index % 2]!], uncertain: false, reason: '文字观察',
    value: index % 2 === 0 ? '蓝色' : '澄清',
  })) }
  const item: Receipt = {
    job: { modelId, jobId, status: 'succeeded', elapsedMs: 30, failure: null },
    request: { modelId, sourceRefs, context: '', targetVersions: [{ recordId: target.recordId, version: target.version }] },
    preview: { modelId, previewId: uuid(), scopeDigest: 'a'.repeat(64), expiresAt: '2026-12-28T00:00:00.000Z',
      renderedInputs: { context: '', items: [{ kind: 'text', text: '蓝色' }, { kind: 'text', text: '澄清' }] } },
    result,
  }
  const fields: ReviewFields['fields'] = roles.map((role, index) => ({
    fieldVersionId: uuid(), label: '字段' + (index + 1), subject: '样品', meaning: '观察指标', method: '目测',
    role: role === 'result' ? 'result' : ['timepoint', 'duration', 'operation'].includes(role) ? 'actual' : 'observation',
    unit: null, current: null, reference: null, timepoint: null,
  }))
  const options: ReviewFields = { jobId, target, fields, pairs: result.suggestions.flatMap(suggestion =>
    fields.map(field => ({ suggestionId: suggestion.id, fieldVersionId: field.fieldVersionId, state: 'new' as const }))) }
  const models = {
    fields: vi.fn<ModelPort['fields']>().mockResolvedValue(options),
    adoptBatch: vi.fn<NonNullable<ModelPort['adoptBatch']>>().mockResolvedValue(accepted),
    undoAdoption: vi.fn<NonNullable<ModelPort['undoAdoption']>>().mockResolvedValue(undone),
  }
  const owner = new AbortController(), report = vi.fn()
  const ids = result.suggestions.map(s => s.id)
  const field = (i: number) => fields[i - 1]!.fieldVersionId
  function view(blocked: string[] = [], readOnly = false, active = true, signal = owner.signal) {
    return <ReviewBatch item={item} result={result} models={models} signal={signal} active={active}
      control={{ blocked: new Set(blocked), readOnly, report }} />
  }
  const { rerender } = render(view())
  const show = (...args: Parameters<typeof view>) => rerender(view(...args))
  const select = (i: number, n = i) => {
    fireEvent.click(check(i))
    change('建议 ' + i + ' 的目标字段', field(n))
  }
  async function inspect() {
    await click(compare)
    select(1); select(2)
    change('批量采纳理由', reason)
    await click(preview)
  }
  return { options, models, item, result, ids, field, select, inspect, show, report, owner, accepted, undone, rerender }
}

test('部分采纳后只定位本人工作台，不带入旧任务。停用 AI 仍可对照原文并撤销原批次', async () => {
  const { models, item, inspect, owner, accepted, rerender } = panel()
  const original = structuredClone(item.request)
  const send = vi.fn(async () => { throw new Error('Unexpected request') })
  const port = { ...modelRequests(send), ...models }
  const picker = { list: vi.fn() }
  const replace = vi.fn()
  const target = { id: uuid(), version: 1, body: '另一项的目标', kind: 'note', merged: false,
    modifiedAt: '2026-12-28T00:00:00.000Z' }
  const desk = (enabled: boolean) => <>
    <section aria-label="AI 整理工作区"><button data-review-target="">别处的入口</button></section>
    <section aria-label="AI 整理工作区">
      {enabled && <ModelReview picker={picker} target={target} setTarget={replace} models={port}
        base={{ home: 'workbench', pins: [], aiEnabled: true, textModelId: item.job.modelId, visionModelId: null, version: 1 }}
        options={[]} page={{ items: [], nextCursor: null }} refs={[]} context="另一项的说明"
        signal={owner.signal} last={item} onBusy={() => {}} onReceipt={() => {}} />}
      <ModelReceipts items={[item]} models={port} signal={owner.signal} active update={() => {}} />
    </section>
  </>
  rerender(desk(true))
  await click('对照原文逐项复核')
  await inspect()
  await click(confirm)
  await click('下一个未决项')
  expect(screen.getByText(/共 3 项，未决 1 项/)).toBeTruthy()
  models.fields.mockRejectedValueOnce(new SessionRequestError('VERSION_CONFLICT', 409))
  await click('核对目标字段')
  expect(screen.getByRole('alert').textContent).toContain('旧版建议不会覆盖最新记录')
  expect(screen.getByText(/请重新核对选区和上下文/)).toBeTruthy()
  const back = '返回工作台选择核对记录'
  await click(back)
  expect(document.activeElement).toBe(button('更换核对记录'))
  expect(picker.list).not.toHaveBeenCalled()
  expect(replace).not.toHaveBeenCalled()
  expect(item.request).toEqual(original)
  expect(screen.getByText('已批量采纳 2 项 · 第 5 版')).toBeTruthy()

  await act(async () => { rerender(desk(false)) })
  absent(back)
  models.fields.mockRejectedValueOnce(new SessionRequestError('NOT_FOUND', 404))
  await click('核对目标字段')
  absent(back)
  expect(screen.getByText(/可对照本项原文手工整理/)).toBeTruthy()
  expect(screen.getByRole('region', { name: '原文与转写' }).textContent).toContain('蓝色')
  await click(undo)
  await click(confirmUndo)
  expect(models.undoAdoption.mock.calls[0]![0]).toBe(accepted)
  expect(screen.getByText('已撤销本次批量采纳 · 第 6 版')).toBeTruthy()
  expect(models.adoptBatch).toHaveBeenCalledOnce()
  expect(send).not.toHaveBeenCalled()
})

test('only an explicit selection, distinct empty fields, reason and second confirmation can write one new revision', async () => {
  const { models, item, result, ids, field, select, show, report, accepted } = panel()
  expect(models.fields).not.toHaveBeenCalled()
  await click(compare)
  expect(models.fields).toHaveBeenCalledWith(item.job, item.request, result, expect.anything())
  expect(check(1).checked).toBe(false)
  select(1)
  change('批量采纳理由', reason)
  expect(button(preview).disabled).toBe(true)
  fireEvent.click(check(2))
  const second = screen.getByLabelText<HTMLSelectElement>('建议 2 的目标字段')
  expect(second.options[1]!.disabled).toBe(true)
  change('建议 2 的目标字段', field(1))
  expect(button(preview).disabled).toBe(true)
  change('建议 2 的目标字段', field(2))
  for (const invalid of ['', '   ', '\u0000', '\ud800', 'a'.repeat(4097)]) {
    change('批量采纳理由', invalid)
    expect(button(preview).disabled).toBe(true)
  }
  change('批量采纳理由', reason)
  await click(preview)
  expect(screen.getByText('材料 2 · 第 2 版 · 原文第 1 至 2 字')).toBeTruthy()
  expect(screen.getByText(/一次撤销这组新增内容/)).toBeTruthy()
  await click('返回修改')
  expect(models.adoptBatch).not.toHaveBeenCalled()
  await click(preview)
  await click(confirm)
  expect(models.adoptBatch).toHaveBeenCalledOnce()
  expect(models.adoptBatch).toHaveBeenCalledWith(item.job, item.request, {
    choices: ids.slice(0, 2).map((suggestionId, i) => ({ suggestionId, fieldVersionId: field(i + 1) })),
    confirmed: true, reason,
  }, expect.any(String), expect.anything())
  expect(screen.getByText('已批量采纳 2 项 · 第 5 版')).toBeTruthy()
  const chosen = ids.slice(0, 2)
  show(chosen, true)
  await click(undo)
  await click('取消批量撤销')
  expect(models.undoAdoption).not.toHaveBeenCalled()
  await click(undo)
  await click(confirmUndo)
  expect(models.undoAdoption).toHaveBeenCalledOnce()
  expect(models.undoAdoption.mock.calls[0]![0]).toBe(accepted)
  expect(screen.getByText('已撤销本次批量采纳 · 第 6 版')).toBeTruthy()
  expect(report.mock.calls).toEqual(['writing', 'accepted', 'undoing', 'undone'].map(state => [chosen, state]))
  absent(undo)
})

test('excludes forbidden roles, conflicts, existing values and drafts without disturbing unblocked suggestions', async () => {
  const { options, show, ids, models } = panel(['operation', 'timepoint', 'duration', 'observation', 'result',
    'plan', 'relationship', 'interpretation', 'hypothesis', 'observation'])
  options.fields[4]!.current = '已确认的结果'
  for (const pair of options.pairs) {
    if (pair.suggestionId === ids[3]) pair.state = 'conflict'
    if (pair.suggestionId === ids[9]) pair.state = 'same'
  }
  show([ids[2]!])
  await click(compare)
  expect(screen.getAllByRole('checkbox')).toHaveLength(2)
  expect(check(1).checked || check(2).checked).toBe(false)
  await click('取消批量采纳')
  expect(models.adoptBatch).not.toHaveBeenCalled()
})

test('a newly blocked suggestion invalidates the open approval, including after unblocking', async () => {
  const { inspect, show, ids, models } = panel()
  await inspect()
  show([ids[0]!])
  absent(confirm)
  show()
  expect(check(1).checked).toBe(false)
  expect(button(preview).disabled).toBe(true)
  expect(models.adoptBatch).not.toHaveBeenCalled()
})

test('a receipt from another run or an unchanged version never unlocks an undo', async () => {
  const { models, options, accepted, inspect, report } = panel()
  models.adoptBatch.mockResolvedValueOnce({ ...accepted, runId: uuid() }).mockResolvedValueOnce(options.target)
  await inspect()
  await click(confirm)
  absent(undo)
  await click('重试原批量采纳')
  absent(undo)
  expect(report.mock.calls.map(([, status]) => status)).toEqual(['writing', 'writing'])
  expect(models.adoptBatch.mock.calls[0]![3]).toBe(models.adoptBatch.mock.calls[1]![3])
})

test('the seventeenth option cannot be selected', async () => {
  panel(Array.from({ length: 17 }, () => 'observation' as const))
  await click(compare)
  for (let i = 1; i <= 16; i++) fireEvent.click(check(i))
  expect(check(17).disabled).toBe(true)
  fireEvent.click(check(4))
  expect(check(17).disabled).toBe(false)
})

test('unknown writes and undo keep their own operation and issued receipt despite outer read-only state', async () => {
  const { models, inspect, ids, show, accepted } = panel()
  models.adoptBatch.mockRejectedValueOnce(new SessionRequestError('TIMEOUT'))
    .mockRejectedValueOnce(new SessionRequestError('FORBIDDEN', 403, false, undefined, 0, false))
  models.undoAdoption.mockRejectedValueOnce(new SessionRequestError('NETWORK_INTERRUPTED'))
  await inspect()
  await click(confirm)
  show(ids, true, false)
  show(ids, true)
  await click('重试原批量采纳')
  await click('重试原批量采纳')
  const writes = models.adoptBatch.mock.calls
  expect(writes).toHaveLength(3)
  for (const write of writes) {
    expect(write[2]).toBe(writes[0]![2])
    expect(write[3]).toBe(writes[0]![3])
  }
  await click(undo)
  await click(confirmUndo)
  await click('重试原批量撤销')
  const attempts = models.undoAdoption.mock.calls
  expect(attempts).toHaveLength(2)
  expect(attempts[1]![0]).toBe(accepted)
  expect(attempts[1]![1]).toBe(attempts[0]![1])
  expect(attempts[1]![1]).not.toBe(writes[0]![3])
  expect(screen.getByText('已撤销本次批量采纳 · 第 6 版')).toBeTruthy()
})

test('rejects a mismatched matrix and releases only a definitive first rejection', async () => {
  const { options, models, inspect, ids, report } = panel()
  models.fields.mockResolvedValueOnce({ ...options, target: { ...options.target, version: 1 } })
  await click(compare)
  expect(screen.getByRole('alert').textContent).toContain('无法核对')
  absent(preview)
  models.adoptBatch.mockRejectedValueOnce(new SessionRequestError('REVIEW_LINK_REQUIRED', 409))
  await inspect()
  await click(confirm)
  expect(screen.getByRole('alert').textContent).toContain('关联原始证据')
  expect(report).toHaveBeenLastCalledWith(ids.slice(0, 2), undefined)
  absent(undo)
})

test('a changed session aborts an outstanding submission and cannot accept its late response', async () => {
  const { models, inspect, report, show, accepted } = panel()
  let finish!: (value: RecordReceipt) => void
  models.adoptBatch.mockImplementationOnce(() => new Promise<RecordReceipt>(resolve => { finish = resolve }))
  await inspect()
  await click(confirm)
  show([], false, true, new AbortController().signal)
  expect(models.adoptBatch.mock.calls[0]![4].aborted).toBe(true)
  await act(async () => finish(accepted))
  expect(report).toHaveBeenCalledTimes(1)
  absent(undo)
  absent('重试原批量采纳')
})
