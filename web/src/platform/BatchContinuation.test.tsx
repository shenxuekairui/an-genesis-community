// @vitest-environment jsdom
import { StrictMode, type ComponentProps } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { isNewBatchWrite, previewCounts } from '../../../contracts/batches.ts'
import { responseError } from './request-error.ts'
import { BATCH_PRESET_AC11_TEXT } from '../views/batch/batch-state.ts'
import { BatchWorkspace } from './BatchWorkspace.tsx'

afterEach(cleanup)
type Client = ComponentProps<typeof BatchWorkspace>['client']
const button = (name: string) => screen.getByRole('button', { name })
function click(name: string) {
  // Each cell has a button. Locate a unique action first, then check its
  // accessible role and name without recalculating styles for the entire grid.
  const target = name.endsWith(' 设置例外')
    ? screen.getByLabelText(name, { selector: 'button' })
    : screen.getByText(name, { selector: 'button' })
  expect(within(target.parentElement!).getByRole('button', { name })).toBe(target)
  fireEvent.click(target)
}
const pick = (n: number) => screen.getByRole('checkbox', { name: '选择第 ' + n + ' 行' }) as HTMLInputElement
const change = (control: HTMLElement, value: string) => fireEvent.change(control, { target: { value } })
const select = (name: RegExp, value: string) => change(screen.getByRole('combobox', { name }), value)
const table = () => screen.getByRole('textbox', { name: '原始表格' }) as HTMLTextAreaElement
const confirm = () => screen.getByLabelText('确认所选行已实际执行') as HTMLInputElement
const uuid = () => crypto.randomUUID()
const submit = '提交所选行'

function mount() {
  const owner = { userId: uuid(), spaceId: uuid(), generation: 1 }
  const preview = vi.fn<Client['preview']>(async ({ batchId, rowKind, rows, afterOperationId }) => ({
    batchId, rowKind, counts: previewCounts(rowKind, rows.length, !!afterOperationId), canCommit: true,
    rows: rows.map(({ rowId }) => ({ rowId, status: 'ready' as const })),
  }))
  const write = vi.fn<Client['commit']>(async ({ request: { batchId, rowKind, rows, afterOperationId } }) => ({
    batchId, rowKind, counts: previewCounts(rowKind, rows.length, !!afterOperationId),
    rows: rows.map(({ rowId }) => ({ rowId, targetId: uuid() })),
  }))
  const client = { owner, preview, inspect: vi.fn(), undo: vi.fn(), commit: write, signal: new AbortController().signal }
  const dirty = vi.fn()
  const draw = (offline = false, account = client) => <StrictMode>
    <BatchWorkspace client={account} offline={offline} onDirtyChange={dirty} />
  </StrictMode>
  const view = render(draw())
  return { preview, write, dirty, offline: (value: boolean) => view.rerender(draw(value)),
    switchUser: () => view.rerender(draw(false, { ...client, owner: { ...owner, userId: uuid(), spaceId: uuid() } })) }
}

type Harness = ReturnType<typeof mount>

// The preview mounts BatchSubmission. Its DOM can appear before StrictMode
// replays the layout cleanup, which would abort a click made in that gap.
// Flush the preview itself, not just the subsequent commit promise.
async function acceptPreview({ preview }: Harness) {
  const index = preview.mock.calls.length
  await act(async () => {
    click('确认预检')
    expect(preview).toHaveBeenCalledTimes(index + 1)
    await preview.mock.results[index]!.value
  })
  expect(screen.getByText('送验行预检通过')).toBeTruthy()
}

async function check(h: Harness, name: '样品' | '读数') {
  select(new RegExp(name + '名称'), '名称')
  select(new RegExp(name + '状态'), '状态')
  click('复核所选行')
  await acceptPreview(h)
}

test('corrects a short row without exposing other cell values or changing identities over three groups', async () => {
  const h = mount()
  // Resolve this group's receipt and flush its React update before inspecting
  // the next group. A page-wide text poll cannot tie a receipt to the click.
  async function submitGroup(ordinal: number) {
    await act(async () => {
      click(submit)
      expect(h.write).toHaveBeenCalledTimes(ordinal)
      await h.write.mock.results[ordinal - 1]!.value
    })
    expect(h.write.mock.calls[ordinal - 1]![2]?.aborted).toBe(false)
    expect(screen.getByRole('heading', { name: '已提交' })).toBeTruthy()
  }
  fireEvent.click(screen.getByRole('radio', { name: '每行一个样品' }))
  change(table(), '名称\t状态\n第一份\t常温\n缺列\n末份\t冷藏')
  fireEvent.click(pick(4))
  await check(h, '样品')
  const first = h.preview.mock.calls[0]![0]
  const ids = first.sourceRowIds!
  expect(ids).toHaveLength(3)
  expect(first.selectedRowIds).toEqual([ids[0]])
  expect(JSON.stringify(first)).not.toMatch(/缺列|末份/)
  await submitGroup(1)
  click('同批补交')
  expect(table().readOnly).toBe(true)
  expect(pick(2).disabled).toBe(true)
  expect(pick(3).disabled).toBe(true)
  expect(pick(4).checked).toBe(false)
  expect(screen.queryByRole('button', { name: '修正第 2 行' })).toBeNull()
  click('修正第 3 行')
  const row = screen.getByLabelText('第 3 行原文')
  change(row, '插队\t冷藏\n补齐\t常温')
  click('应用修正')
  expect(screen.getByText(/不能增加、合并或移动/)).toBeTruthy()
  change(row, '补齐\t常温')
  click('应用修正')
  expect(pick(3).checked).toBe(false)
  click('返回提交回执')
  click('同批补交')
  expect(table().value).toContain('补齐\t常温')
  fireEvent.click(pick(3))
  await check(h, '样品')
  await submitGroup(2)
  click('同批补交')
  expect(pick(3).disabled).toBe(true)
  click('全选有效行')
  await check(h, '样品')
  await submitGroup(3)
  expect(screen.queryByRole('button', { name: '同批补交' })).toBeNull()
  expect(h.dirty).toHaveBeenLastCalledWith(false)
  expect(h.write).toHaveBeenCalledTimes(3)
  expect(new Set(h.write.mock.calls.map(([, op]) => op)).size).toBe(3)
  for (const [i, [body]] of h.write.mock.calls.entries()) {
    expect(isNewBatchWrite(body)).toBe(true)
    expect(body.request).toEqual(h.preview.mock.calls[i]![0])
    expect(body.request.batchId).toBe(first.batchId)
    expect(body.request.selectedRowIds).toEqual([ids[i]])
    if (i) {
      expect(body.request.sourceRowIds).toBeUndefined()
      expect(body.request.afterOperationId).toBe(h.write.mock.calls[i - 1]![1])
    }
  }
  expect(h.write.mock.calls[1]![0].request.rows[0]!.changes).toEqual({ label: '补齐', state: '常温' })
  click('开始新表格')
  expect(table().value).toBe('')
  expect(table().readOnly).toBe(false)
})

test('a reading continuation reuses the first execution and preserves its attempt through a lost receipt', async () => {
  const h = mount()
  fireEvent.click(screen.getByRole('radio', { name: '每行一个读数' }))
  change(table(), '名称\t状态\n电位\tpending\n电流\tpending')
  fireEvent.click(pick(2))
  await check(h, '读数')
  change(screen.getByLabelText('本次运行正文'), '同一轮测量')
  select(/运行状态/, 'running')
  fireEvent.click(confirm())
  click(submit)
  await screen.findByText('已提交')
  click('同批补交')
  h.offline(true)
  h.offline(false)
  fireEvent.click(pick(2))
  await check(h, '读数')
  expect(screen.getByText(/按选行预计新增运行 0、样品 0、读数 1/)).toBeTruthy()
  expect((screen.getByLabelText('本次运行正文') as HTMLTextAreaElement).readOnly).toBe(true)
  expect((screen.getByLabelText('运行状态') as HTMLSelectElement).disabled).toBe(true)
  expect(confirm().checked).toBe(false)
  expect(button(submit).matches(':disabled')).toBe(true)
  fireEvent.click(confirm())
  h.write.mockRejectedValueOnce(new Error('lost'))
  click(submit)
  await screen.findByText(/提交结果尚未确认/)
  expect(button('放弃草稿').matches(':disabled')).toBe(true)
  expect(button('返回提交回执').matches(':disabled')).toBe(true)
  expect(button('修正第 2 行').matches(':disabled')).toBe(true)
  click('重试原提交')
  await screen.findByText('已提交')
  expect(h.write).toHaveBeenCalledTimes(3)
  const [first, op] = h.write.mock.calls[0]!
  const [append, next] = h.write.mock.calls[1]!
  const [retry, repeated] = h.write.mock.calls[2]!
  expect(append.request.afterOperationId).toBe(op)
  expect(append.request.batchId).toBe(first.request.batchId)
  expect(append.request.selectedRowIds).toEqual([first.request.sourceRowIds![0]])
  expect(append.execution).toEqual({ confirmedRowIds: append.request.selectedRowIds, body: '同一轮测量', state: 'running' })
  expect(next).not.toBe(op)
  expect(retry).toEqual(append)
  expect(repeated).toBe(next)
})

test('large row manifests fall back to a selected-only request and never promise same-batch continuation', async () => {
  const h = mount()
  change(table(), '正文\n' + Array(1700).fill('运行').join('\n'))
  click('取消全选')
  fireEvent.click(pick(2))
  select(/运行正文/, '正文')
  click('复核所选行')
  expect(screen.getByText(/本次仅发送所选行，不能同批补交/)).toBeTruthy()
  await acceptPreview(h)
  fireEvent.click(confirm())
  click(submit)
  await screen.findByText('已提交')
  expect(h.write.mock.calls[0]![0].request.sourceRowIds).toBeUndefined()
  expect(screen.queryByRole('button', { name: '同批补交' })).toBeNull()
  expect(button('继续编辑未提交行')).toBeTruthy()
  h.switchUser()
  expect(table().value).toBe('')
  expect(screen.queryByRole('region', { name: '提交回执' })).toBeNull()
})

test('stale continuation only unlocks after authoritative refusal of the very same operation', async () => {
  const h = mount()
  fireEvent.click(screen.getByRole('radio', { name: '每行一个读数' }))
  change(table(), '名称\t状态\n电位\tpending\n电流\tpending')
  fireEvent.click(pick(3))
  await check(h, '读数')
  change(screen.getByLabelText('本次运行正文'), '单次执行')
  fireEvent.click(confirm())
  click(submit)
  await screen.findByText('已提交')
  click('同批补交')
  fireEvent.click(pick(3))
  await check(h, '读数')
  const stale = { error: { code: 'STALE_PREVIEW', retryable: false } }
  const conflict = new Response(null, { status: 409 })
  h.write.mockRejectedValueOnce(new Error('lost'))
    .mockRejectedValueOnce(responseError(conflict, stale))
    .mockRejectedValueOnce(responseError(conflict, stale, '/batches'))
  fireEvent.click(confirm())
  click(submit)
  await screen.findByText(/提交结果尚未确认/)
  click('重试原提交')
  await screen.findByText(/提交结果尚未确认/)
  expect(button('返回提交回执').matches(':disabled')).toBe(true)
  click('重试原提交')
  await screen.findByText(/本次补交未写入/)
  expect(new Set(h.write.mock.calls.slice(1).map(([, key]) => key)).size).toBe(1)
  expect(button('返回提交回执').matches(':enabled')).toBe(true)
  expect(confirm().checked).toBe(false)
  expect(pick(2).disabled).toBe(true)
  expect(pick(3).checked).toBe(true)
  click('返回映射')
  h.preview.mockRejectedValueOnce(responseError(conflict, stale, '/batches/preview'))
  click('复核所选行')
  click('确认预检')
  await screen.findByText(/原批次或关联记录已变化/)
  expect(screen.queryByRole('button', { name: submit })).toBeNull()
  click('返回提交回执')
  expect(screen.getByText('已提交')).toBeTruthy()
  expect(table().value).toContain('电流')
})

const compose = '按列名和值组成运行正文'
const apply = '应用共同值与例外'
async function reviewComposed(h: Harness) {
  select(/运行正文/, '合并后的运行正文')
  click('复核所选行')
  await acceptPreview(h)
}

test('G11-02 six runs use five common values, exceptions and explicit clears, then repair only the original bad row', async () => {
  const h = mount()
  change(table(), BATCH_PRESET_AC11_TEXT)
  click(compose)
  for (const [name, value] of Object.entries({ 温度: '30 °C', 时长: '4 h', 电位: '−1.20 V', 参比电极: '参照乙', 电解液: '合成溶液' })) {
    change(screen.getByLabelText('共同值 ' + name), value)
  }
  click('第 6 行 电位 设置例外')
  change(screen.getByLabelText('单行例外值'), '−1.40 V')
  click('第 2 行 备注 设置例外')
  click('仅此格明确清空')
  click(apply)
  change(screen.getByLabelText('共同值 电位'), '−1.10 V')
  click(apply)
  expect(button('第 6 行 电位 设置例外').textContent).toContain('−1.40 V')
  expect(button('第 2 行 电位 设置例外').textContent).toContain('−1.10 V')
  click('撤销上次应用')
  expect(pick(5).disabled).toBe(true)
  expect(table().value).toBe(BATCH_PRESET_AC11_TEXT)
  await reviewComposed(h)
  const first = h.preview.mock.calls[0]![0]
  const ids = first.sourceRowIds!
  expect(ids).toHaveLength(6)
  expect(first.selectedRowIds).toEqual(ids.filter((_, index) => index !== 3))
  expect(JSON.stringify(first)).not.toContain('G-04')
  const bodies = first.rows.map(row => 'body' in row.changes && row.changes.body)
  for (const [index, body] of bodies.entries()) {
    for (const value of ['30 °C', '4 h', index === 3 ? '−1.40 V' : '−1.20 V', '参照乙', '合成溶液']) {
      expect(body).toContain(value)
    }
  }
  expect(bodies[0]).toContain('"备注"：（明确清空）')
  expect(bodies[0]).not.toContain('基线对照')
  expect(bodies[1]).toContain('"备注"：（未填写）')
  expect(bodies[3]).toContain('"产率读数"："0"')
  fireEvent.click(confirm())
  click(submit)
  await screen.findByText('已提交')
  click('同批补交')
  expect(pick(2).disabled).toBe(true)
  click('修正第 5 行')
  const area = screen.getByLabelText('第 5 行原文')
  change(area, '吞行\n插入')
  click('应用修正')
  expect(area.getAttribute('aria-invalid')).toBe('true')
  expect(document.getElementById(area.getAttribute('aria-describedby')!)?.textContent).toContain('不能增加')
  change(area, BATCH_PRESET_AC11_TEXT.split('\n')[4] + '\t已补列')
  click('应用修正')
  expect(pick(5).checked).toBe(false)
  fireEvent.click(pick(5))
  await reviewComposed(h)
  expect(confirm().checked).toBe(false)
  fireEvent.click(confirm())
  click(submit)
  await screen.findByText('已提交')
  expect(h.write).toHaveBeenCalledTimes(2)
  const last = h.write.mock.calls[1]![0].request
  expect(last.batchId).toBe(first.batchId)
  expect(last.afterOperationId).toBe(h.write.mock.calls[0]![1])
  expect(last.selectedRowIds).toEqual([ids[3]])
  expect(last.rows[0]!.changes).toMatchObject({ body: expect.stringContaining('已补列') })
  expect(last.rows[0]!.changes).toMatchObject({ body: expect.stringContaining('30 °C') })
  expect(h.write.mock.calls.map(([body]) => body.request)).toEqual(h.preview.mock.calls.map(([body]) => body))
})

test('G11-02 and G11-06 a failed correction preserves Markdown source and selection, changed conditions retire review', async () => {
  const h = mount()
  const raw = '| 组别 | 条件 |\n| --- | --- |\n| 甲 | 分隔\\|原文 |\n| 乙 |\n| 丙 | 0 |'
  change(table(), raw)
  click(compose)
  fireEvent.click(screen.getByLabelText('共同清空 条件'))
  click('第 2 行 条件 设置例外')
  click('仅此格保留原值')
  click(apply)
  await reviewComposed(h)
  fireEvent.click(confirm())
  click('修正第 3 行')
  change(screen.getByLabelText('第 3 行原文'), '| 新 | 行 |\n| 改 | 行 |')
  click('应用修正')
  click('取消')
  expect(confirm().checked).toBe(true)
  expect(table().value).toBe(raw)
  expect(pick(4).checked).toBe(true)
  expect(h.preview.mock.calls[0]![0].rows.map(row => row.changes)).toEqual([
    { body: '"组别"："甲"\n"条件"："分隔|原文"' }, { body: '"组别"："丙"\n"条件"：（明确清空）' },
  ])
  click('取消此格例外')
  expect(screen.queryByRole('button', { name: submit })).toBeNull()
  click(apply)
  await reviewComposed(h)
  expect(confirm().checked).toBe(false)
  expect(h.write).not.toHaveBeenCalled()
  h.switchUser()
  expect(screen.queryByLabelText('共同条件与单行例外')).toBeNull()
  expect(table().value).toBe('')
})

test('G11-06 single-column CSV rejects swallowed rows before first submission and keeps the confirmed selection', async () => {
  const h = mount()
  const raw = '正文\n坏,行\n甲\n乙"'
  select(/表格格式/, 'csv')
  change(table(), raw)
  click('取消全选')
  fireEvent.click(pick(3))
  select(/运行正文/, '正文')
  click('复核所选行')
  await acceptPreview(h)
  fireEvent.click(confirm())
  click('修正第 2 行')
  const editor = screen.getByLabelText('第 2 行原文')
  change(editor, '修\n替\n"开')
  click('应用修正')
  expect(editor.getAttribute('aria-invalid')).toBe('true')
  expect(document.getElementById(editor.getAttribute('aria-describedby')!)?.textContent).toContain('不能增加')
  click('取消')
  expect(table().value).toBe(raw)
  expect(pick(3).checked).toBe(true)
  expect(confirm().checked).toBe(true)
  expect(h.preview.mock.calls[0]![0].rows.map(row => row.changes)).toEqual([{ body: '甲' }])
  click('修正第 2 行')
  change(screen.getByLabelText('第 2 行原文'), '"修\n替"')
  click('应用修正')
  expect(table().value).toBe('正文\n"修\n替"\n甲\n乙"')
  expect(pick(2).checked).toBe(false)
  expect(pick(3).checked).toBe(true)
  expect(screen.queryByRole('button', { name: submit })).toBeNull()
  expect(h.write).not.toHaveBeenCalled()
})

test('G11-02 a separate table keeps only the remaining row’s common values, exceptions and explicit clears', async () => {
  const h = mount()
  change(table(), '组别\t温度\t电位\t备注\n甲\t10\t1\t甲备注\n乙\t20\t2\t乙备注')
  click(compose)
  change(screen.getByLabelText('共同值 温度'), '30')
  change(screen.getByLabelText('共同值 电位'), '8')
  click('第 2 行 温度 设置例外')
  change(screen.getByLabelText('单行例外值'), '99')
  click('第 3 行 电位 设置例外')
  change(screen.getByLabelText('单行例外值'), '−1.40')
  click('第 3 行 备注 设置例外')
  click('仅此格明确清空')
  click(apply)
  fireEvent.click(pick(3))
  await reviewComposed(h)
  fireEvent.click(confirm())
  click(submit)
  await screen.findByText('已提交')
  click('继续编辑未提交行')
  expect(table().value).toBe('组别\t温度\t电位\t备注\n乙\t20\t2\t乙备注')
  expect(pick(2).checked).toBe(false)
  expect(button('第 2 行 温度 设置例外').textContent).toContain('30')
  expect(button('第 2 行 电位 设置例外').textContent).toContain('−1.40')
  expect(button('第 2 行 备注 设置例外').textContent).toContain('明确清空')
  fireEvent.click(pick(2))
  await reviewComposed(h)
  expect(confirm().checked).toBe(false)
  const request = h.preview.mock.calls[1]![0]
  expect(request.batchId).not.toBe(h.preview.mock.calls[0]![0].batchId)
  expect(request.afterOperationId).toBeUndefined()
  expect(request.rows.map(row => row.changes)).toEqual([
    { body: '"组别"："乙"\n"温度"："30"\n"电位"："−1.40"\n"备注"：（明确清空）' },
  ])
  expect(h.write).toHaveBeenCalledOnce()
})
