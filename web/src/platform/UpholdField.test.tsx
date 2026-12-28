// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import { confirmedQuantity } from '../../../contracts/field-value.ts'
import type { SourceRef } from '../../../contracts/records.ts'
import { fieldSlots } from './field-merge.ts'
import type { PlanView } from './plan-client.ts'
import type { RecordFieldClient } from './record-field-client.ts'
import { RecordFieldEditor } from './RecordFieldEditor.tsx'
import { SessionRequestError } from './request-error.ts'

afterEach(cleanup)
const id = () => crypto.randomUUID()
const stamp = '2026-12-28T00:00:00.000Z'
const reason = '核对原始日志，维持纸本电位'
type Command = ReturnType<RecordFieldClient['prepare']>
type Result = Awaited<ReturnType<Command['save']>>
type Prepare = (view: PlanView, fieldVersionId: string, pins: readonly SourceRef[], reason: string) => Command

function fixture(mode: 'text' | 'image' | 'unlinked' = 'text') {
  const s2: SourceRef = { sourceId: id(), version: 1, locator: { kind: 'text', start: 3, end: 10 } }
  const s4: SourceRef = { sourceId: id(), version: 1, locator: { kind: 'text', start: 8, end: 15 } }
  const plan: SourceRef = { ...s4, locator: { kind: 'text', start: 16, end: 26 } }
  const whole = { sourceId: id(), version: 2 }
  const text: SourceRef = { ...whole, locator: { kind: 'text', start: 4, end: 22 } }
  const page: SourceRef = { ...whole, locator: { kind: 'page', page: 1 } }
  const region: SourceRef = { ...whole, locator: { kind: 'region', page: 2, x: 0.1, y: 0.2, w: 0.5, h: 0.6 } }
  const cell: SourceRef = { ...whole, locator: { kind: 'cell', sheet: 'B', row: 1, column: 2 } }
  const refs = mode === 'image' ? [page, region] : mode === 'text' ? [text] : [cell]
  const common = { subject: 'B 组', method: '日志核对' }
  const voltage: FieldVersion = { fieldId: id(), version: 1, fieldVersionId: id(), definition: {
    ...common, role: 'actual', label: '电位', meaning: '实际电位', input: { kind: 'quantity', unit: 'V' }, reference: 'Ag/AgCl',
  } }
  const other: FieldVersion = { fieldId: id(), version: 1, fieldVersionId: id(), definition: {
    ...common, role: 'planned', label: '搅拌', meaning: '下次计划', input: { kind: 'text' },
  } }
  const pointer = { recordId: id(), version: 3, revisionId: id() }
  const runId = id()
  const view: PlanView = {
    record: {
      ...pointer, runId, kind: 'experiment', execution: 'ended', filing: 'unfiled', body: 'B 组',
      sourceRefs: [s2, s4, plan, whole, ...refs], occurred: { precision: 'unknown', localDate: null },
      relatedIds: [], mergedIds: [], mergedInto: null, events: [], sections: {}, createdAt: stamp, modifiedAt: stamp,
    },
    detail: { ...pointer, definitions: [other, voltage], bindings: { fields: [
      { fieldVersionId: other.fieldVersionId, entry: {
        fieldVersionId: other.fieldVersionId, role: 'planned', status: 'confirmed', disputed: false,
        value: { kind: 'text', raw: '下次调整搅拌' }, evidence: [plan],
      } },
      { fieldVersionId: voltage.fieldVersionId, entry: {
        fieldVersionId: voltage.fieldVersionId, role: 'actual', status: 'confirmed', disputed: true, runId,
        reference: 'Ag/AgCl', value: { kind: 'quantity', raw: '−1.40', unit: 'V' }, evidence: [s2, s4],
      } },
    ] } },
  }
  const save = vi.fn<Command['save']>()
  const disputeSave = vi.fn<Command['save']>()
  const command = { confirmed: false, save }
  const client = { prepare: vi.fn(), read: vi.fn(), list: vi.fn(), define: vi.fn(), latest: vi.fn(),
    prepareDispute: vi.fn<Prepare>(() => ({ confirmed: false, save: disputeSave })),
    prepareUphold: vi.fn<Prepare>(() => command) }
  const props = { view, client, draft: undefined, enabled: true, onLock: vi.fn(), onSaved: vi.fn(),
    onDiscard: vi.fn(), onCancel: vi.fn(), onUseCurrent: vi.fn() }
  const result = (pin: SourceRef = text) => revision(view, [pin], false)
  return { props, view, voltage, s2, s4, text, region, client, save, disputeSave, command, result }
}

function revision(view: PlanView, pins: SourceRef[], disputed: boolean): Result {
  const saved = structuredClone(view)
  const receipt = { version: view.record.version + 1, revisionId: id() }
  Object.assign(saved.record, receipt)
  Object.assign(saved.detail, receipt)
  const entry = saved.detail.bindings!.fields[1]!.entry!
  entry.disputed = disputed
  entry.evidence.push(...pins)
  return { saved, history: [view.record, saved.record] }
}

function confirmed(withPaper = false) {
  const h = fixture()
  const entry = h.view.detail.bindings!.fields[1]!.entry!
  entry.disputed = false
  entry.evidence = withPaper ? [h.s2] : []
  return { ...h, entry }
}

const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const open = '核对电位原值'
const review = '核对依据和理由'
const confirm = '确认维持原值'
const retry = '用原请求核对字段'

function preview() {
  click(open)
  fireEvent.click(screen.getByRole('checkbox', { name: /来源 3 · 第 2 版 · 原文第 5 至 22 字/ }))
  change('核准理由', reason)
  click(review)
}

test('AC23 · 现有争议只读，核对原值、参比、两处依据和补充理由后才提交单个字段', async () => {
  const h = fixture()
  const result = h.result()
  h.save.mockResolvedValue(result)
  render(<RecordFieldEditor {...h.props} />)
  expect(screen.getByText(/有争议 · −1.40 V · 参比 Ag\/AgCl · 只读/)).toBeTruthy()
  expect(screen.queryByLabelText('电位')).toBeNull()
  const prior = screen.getByRole('group', { name: '已有依据' })
  expect(prior.textContent).toContain('来源 1 · 第 1 版 · 原文第 4 至 10 字')
  expect(prior.textContent).toContain('来源 2 · 第 1 版 · 原文第 9 至 15 字')
  click(open)
  expect(screen.queryByLabelText('搅拌')).toBeNull()
  expect(screen.getAllByRole('checkbox')).toHaveLength(1)
  expect(document.body.textContent).not.toContain(h.text.sourceId)
  change('核准理由', reason)
  expect(button(review).matches(':disabled')).toBe(true)
  fireEvent.click(screen.getByRole('checkbox'))
  change('核准理由', '  ')
  expect(button(review).matches(':disabled')).toBe(true)
  change('核准理由', reason)
  click(review)
  const dialog = within(screen.getByRole('dialog', { name: /维持「电位」原值/ }))
  expect(dialog.getByText(/−1.40 V · 参比 Ag\/AgCl/)).toBeTruthy()
  expect(dialog.getByText(/来源 3 · 第 2 版 · 原文第 5 至 22 字/)).toBeTruthy()
  expect(dialog.getByText(reason)).toBeTruthy()
  click('返回修改')
  expect(h.client.prepareUphold).not.toHaveBeenCalled()
  click(review)
  click(confirm)
  await waitFor(() => expect(h.props.onSaved).toHaveBeenCalledWith(result, undefined))
  expect(h.client.prepareUphold.mock.calls).toEqual([[h.view, h.voltage.fieldVersionId, [h.text], reason]])
  expect(h.client.prepareUphold.mock.calls[0]![0]).toBe(h.view)
  expect(h.client.prepare).not.toHaveBeenCalled()
  expect(h.view.detail.bindings!.fields[1]!.entry!.disputed).toBe(true)
})

test('AC23 · 整份来源、单元格、旧来源另一选区均不能核准，先引导关联', () => {
  const h = fixture('unlinked')
  render(<RecordFieldEditor {...h.props} />)
  expect(screen.queryByRole('button', { name: open })).toBeNull()
  expect(screen.getByText(/「多项引用」中关联另一份原件/)).toBeTruthy()
  expect(h.client.prepareUphold).not.toHaveBeenCalled()
})

test('AC23 · 整页和选区独立，保留勾选位置的完整坐标', async () => {
  const h = fixture('image')
  h.save.mockResolvedValue(h.result(h.region))
  render(<RecordFieldEditor {...h.props} />)
  click(open)
  expect(screen.getAllByRole('checkbox')).toHaveLength(2)
  expect((screen.getByRole('checkbox', { name: /第 1 页整页/ }) as HTMLInputElement).checked).toBe(false)
  fireEvent.click(screen.getByRole('checkbox', { name: /第 2 页选区（左 0.1，上 0.2，宽 0.5，高 0.6）/ }))
  change('核准理由', reason)
  click(review)
  click(confirm)
  await waitFor(() => expect(h.props.onSaved).toHaveBeenCalledTimes(1))
  expect(h.client.prepareUphold).toHaveBeenCalledWith(h.view, h.voltage.fieldVersionId, [h.region], reason)
})

test('AC23 · 不覆盖同行草稿、单独填写的修改原因、新建定义或撤回后恢复的草稿', () => {
  const h = fixture()
  const ui = render(<RecordFieldEditor {...h.props} />)
  change('搅拌', '保留草稿')
  expect(button(open).matches(':disabled')).toBe(true)
  click(open)
  expect((screen.getByLabelText('搅拌') as HTMLTextAreaElement).value).toBe('保留草稿')
  click('还原搅拌')
  change('字段修改原因', '先留原因')
  expect(button(open).matches(':disabled')).toBe(true)
  change('字段修改原因', '')
  click('新建自由字段')
  change('字段名称', '本地定义')
  expect(button(open).matches(':disabled')).toBe(true)
  click('取消新建定义')
  click(open)
  click('取消核准')
  expect(button(open).matches(':disabled')).toBe(false)
  ui.rerender(<RecordFieldEditor key="recovered" {...h.props} draft={{ slots: fieldSlots(h.view), reason: '' }} />)
  expect(button(open).matches(':disabled')).toBe(true)
  expect(h.client.prepareUphold).not.toHaveBeenCalled()
})

test('AC23 · 离线使确认失效，重连后重新核对，首次冲突禁止按旧版再发', async () => {
  const h = fixture()
  h.save.mockRejectedValue(new SessionRequestError('STALE_PREVIEW', 409))
  const ui = render(<RecordFieldEditor {...h.props} />)
  preview()
  ui.rerender(<RecordFieldEditor {...h.props} enabled={false} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(button(review).matches(':disabled')).toBe(true)
  ui.rerender(<RecordFieldEditor {...h.props} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(h.client.prepareUphold).not.toHaveBeenCalled()
  click(review)
  click(confirm)
  await screen.findByText(/记录或证据已变化/)
  expect(screen.queryByRole('button', { name: review })).toBeNull()
  expect((screen.getByLabelText('核准理由') as HTMLTextAreaElement).value).toBe(reason)
  click('退出核准并刷新列表')
  expect(h.props.onDiscard).toHaveBeenCalledTimes(1)
  expect(h.save).toHaveBeenCalledTimes(1)
})

test('AC23 · 断开、迟到与重试拒绝均保留原请求，已收回执时仅核对回读', async () => {
  const h = fixture()
  const result = h.result()
  let late!: (value: Result) => void
  h.save.mockImplementationOnce(() => new Promise<Result>(resolve => { late = resolve }))
    .mockRejectedValueOnce(new SessionRequestError('STALE_PREVIEW', 409, false, undefined, 0, false))
    .mockImplementationOnce(async () => {
      h.command.confirmed = true
      throw new Error('private failure')
    }).mockResolvedValueOnce(result)
  const ui = render(<RecordFieldEditor {...h.props} />)
  preview()
  const send = button(confirm)
  fireEvent.click(send)
  fireEvent.click(send)
  expect(h.save).toHaveBeenCalledTimes(1)
  ui.rerender(<RecordFieldEditor {...h.props} enabled={false} />)
  expect(h.save.mock.calls[0]![0].aborted).toBe(true)
  expect(button(retry).matches(':disabled')).toBe(true)
  ui.rerender(<RecordFieldEditor {...h.props} />)
  click(retry)
  await screen.findByText(/暂未确定首次保存结果/)
  await act(async () => { late(result) })
  expect(h.props.onSaved).not.toHaveBeenCalled()
  expect(button('取消核准').matches(':disabled')).toBe(true)
  expect(screen.getByLabelText('核准理由').matches(':disabled')).toBe(true)
  click(retry)
  await screen.findByText(/已收到修订回执/)
  expect(screen.queryByText(/private failure/)).toBeNull()
  click('重新读取已保存字段')
  await waitFor(() => expect(h.props.onSaved).toHaveBeenCalledTimes(1))
  expect(h.client.prepareUphold).toHaveBeenCalledTimes(1)
  expect(h.save).toHaveBeenCalledTimes(4)
})

test('AC23 · 登录失效交给宿主锁定，不回退到普通字段写入', async () => {
  const h = fixture()
  h.save.mockRejectedValue(new SessionRequestError('SESSION_EXPIRED', 401))
  render(<RecordFieldEditor {...h.props} />)
  preview()
  click(confirm)
  await waitFor(() => expect(h.props.onLock).toHaveBeenCalledTimes(1))
  expect(h.client.prepare).not.toHaveBeenCalled()
  expect(h.props.onSaved).not.toHaveBeenCalled()
})

const mark = '标记电位争议'
const checkDispute = '核对争议依据'
const confirmDispute = '确认标记争议'
const conflict = 'S4 讨论电位与 S2 纸本不符'
const choose = (name: RegExp) => fireEvent.click(screen.getByRole('checkbox', { name }))
const paper = /来源 1 · 第 1 版 · 原文第 4 至 10 字/
const discussion = /来源 2 · 第 1 版 · 原文第 9 至 15 字/

test('AC23 · 无依据的已确认实际量先选 S2 和 S4 标争议，回读新版后可另选 S5 核准', async () => {
  const h = confirmed()
  const flagged = revision(h.view, [h.s2, h.s4], true)
  const resolved = revision(flagged.saved, [h.text], false)
  h.disputeSave.mockResolvedValue(flagged)
  h.save.mockResolvedValue(resolved)
  const ui = render(<RecordFieldEditor {...h.props} />)
  click(mark)
  expect(screen.queryByLabelText('电位')).toBeNull()
  expect(screen.queryByLabelText('搅拌')).toBeNull()
  expect(screen.queryByRole('button', { name: confirm })).toBeNull()
  change('冲突说明', conflict)
  choose(discussion)
  choose(/来源 2 · 第 1 版 · 原文第 17 至 26 字/)
  expect(button(checkDispute).matches(':disabled')).toBe(true)
  expect(screen.getByText(/还需选择另一份新来源/)).toBeTruthy()
  choose(discussion)
  choose(/来源 2 · 第 1 版 · 原文第 17 至 26 字/)
  choose(paper)
  choose(discussion)
  change('冲突说明', '  ')
  expect(button(checkDispute).matches(':disabled')).toBe(true)
  change('冲突说明', conflict)
  click(checkDispute)
  const dialog = within(screen.getByRole('dialog', { name: /将「电位」标记为有争议/ }))
  expect(dialog.getByText(/−1.40 V · 参比 Ag\/AgCl/)).toBeTruthy()
  expect(dialog.getByText(/争议期间该值不参与比较/)).toBeTruthy()
  expect(dialog.getByText(conflict)).toBeTruthy()
  expect(dialog.getByText(paper)).toBeTruthy()
  expect(dialog.getByText(discussion)).toBeTruthy()
  click('返回修改')
  expect(h.client.prepareDispute).not.toHaveBeenCalled()
  click(checkDispute)
  click(confirmDispute)
  await waitFor(() => expect(h.props.onSaved).toHaveBeenCalledWith(flagged, undefined))
  expect(h.client.prepareDispute.mock.calls).toEqual([[h.view, h.voltage.fieldVersionId, [h.s2, h.s4], conflict]])
  expect(h.client.prepareUphold).not.toHaveBeenCalled()
  expect(h.entry.disputed).toBe(false)
  expect(confirmedQuantity(h.voltage, flagged.saved.detail.bindings!.fields[1]!.entry)).toBeNull()

  ui.rerender(<RecordFieldEditor key={flagged.saved.record.revisionId} {...h.props} view={flagged.saved} />)
  expect(screen.queryByRole('button', { name: mark })).toBeNull()
  preview()
  click(confirm)
  await waitFor(() => expect(h.props.onSaved).toHaveBeenCalledWith(resolved, undefined))
  expect(h.client.prepareUphold.mock.calls).toEqual([[flagged.saved, h.voltage.fieldVersionId, [h.text], reason]])
  expect(h.client.prepareDispute).toHaveBeenCalledTimes(1)
  expect(h.client.prepare).not.toHaveBeenCalled()
})

test('AC23 · 保留常规编辑和草稿，已有 S2 时仅补 S4，回执丢失只重试原标记请求', async () => {
  const h = confirmed(true)
  const flagged = revision(h.view, [h.s4], true)
  h.disputeSave.mockRejectedValueOnce(new SessionRequestError('NETWORK_INTERRUPTED')).mockResolvedValueOnce(flagged)
  render(<RecordFieldEditor {...h.props} />)
  change('电位', '−1.50')
  expect(button(mark).matches(':disabled')).toBe(true)
  expect((screen.getByLabelText('电位') as HTMLInputElement).value).toBe('−1.50')
  click('还原电位')
  change('字段修改原因', '先留草稿')
  expect(button(mark).matches(':disabled')).toBe(true)
  change('字段修改原因', '')
  click(mark)
  click('取消标记争议')
  expect((screen.getByLabelText('电位') as HTMLInputElement).value).toBe('−1.40')
  click(mark)
  expect(screen.queryByRole('checkbox', { name: paper })).toBeNull()
  choose(discussion)
  change('冲突说明', conflict)
  click(checkDispute)
  expect(within(screen.getByRole('dialog')).getByText(paper)).toBeTruthy()
  click(confirmDispute)
  await screen.findByText(/暂未确定首次保存结果/)
  expect(button('取消标记争议').matches(':disabled')).toBe(true)
  click(retry)
  await waitFor(() => expect(h.props.onSaved).toHaveBeenCalledWith(flagged, undefined))
  expect(h.client.prepareDispute.mock.calls).toEqual([[h.view, h.voltage.fieldVersionId, [h.s4], conflict]])
  expect(h.disputeSave).toHaveBeenCalledTimes(2)
  expect(h.client.prepareUphold).not.toHaveBeenCalled()
  expect(h.client.prepare).not.toHaveBeenCalled()
})

test('AC23 · 整份引用不计作精确依据，可以同时补齐原件定位和另一个来源', async () => {
  const h = confirmed()
  const whole = { sourceId: h.s2.sourceId, version: h.s2.version }
  h.entry.evidence = [whole]
  h.view.record.sourceRefs.push(whole)
  h.disputeSave.mockRejectedValue(new SessionRequestError('INVALID_INPUT', 400, false, undefined, 0, false))
  render(<RecordFieldEditor {...h.props} />)
  click(mark)
  choose(discussion)
  change('冲突说明', conflict)
  expect(button(checkDispute).matches(':disabled')).toBe(true)
  choose(paper)
  click(checkDispute)
  click(confirmDispute)
  await screen.findByText(/重复登记的同一原文或文件只算一份依据/)
  expect(h.client.prepareDispute).toHaveBeenCalledWith(h.view, h.voltage.fieldVersionId, [h.s4, h.s2], conflict)
  expect((screen.getByLabelText('冲突说明') as HTMLTextAreaElement).value).toBe(conflict)
  expect(h.props.onSaved).not.toHaveBeenCalled()
})

test('AC23 · 显式零结果可标争议，只有同源片段时指引关联，不把已有计划当实际量', () => {
  const h = confirmed()
  h.entry.role = h.voltage.definition.role = 'result'
  h.entry.value = { kind: 'quantity', raw: '0.000', unit: 'V' }
  h.view.record.sourceRefs = h.view.record.sourceRefs.filter(ref => ref.sourceId === h.s4.sourceId)
  render(<RecordFieldEditor {...h.props} />)
  expect(screen.queryByRole('button', { name: '标记搅拌争议' })).toBeNull()
  click(mark)
  expect(screen.getByText(/0.000 V · 参比 Ag\/AgCl/)).toBeTruthy()
  expect(screen.getByText(/标记争议需要两份不同原件/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: checkDispute })).toBeNull()
  click('返回字段编辑')
  expect(screen.getByLabelText('电位')).toBeTruthy()
  expect(h.client.prepareDispute).not.toHaveBeenCalled()
})

test('AC23 · 计划数值、未确认量和非定量检测状态均不提供争议入口', () => {
  for (const type of ['planned', 'pending', 'below_loq'] as const) {
    const h = confirmed()
    if (type === 'planned') h.entry.role = h.voltage.definition.role = 'planned'
    if (type === 'pending') h.entry.status = 'pending'
    if (type === 'below_loq') {
      h.entry.detection = 'below_loq'
      h.entry.value = null
    }
    const ui = render(<RecordFieldEditor {...h.props} />)
    expect(screen.queryByRole('button', { name: mark })).toBeNull()
    ui.unmount()
  }
})
