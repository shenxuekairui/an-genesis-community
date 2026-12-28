// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { SessionRequestError } from './request-error.ts'
import type { SourceRead } from './source-location-client.ts'
import { SourceRetelling } from './SourceRetelling.tsx'

afterEach(cleanup)

const sourceId = crypto.randomUUID()
const quote = '甲🧪\r\n乙'
const text = '  甲和乙待复测 🧪  '
const detail: SourceRead = {
  sourceId, version: 2, parentVersion: 1, createdAt: '2026-12-25T00:00:00.000Z', files: [], note: null,
  source: { kind: 'text', text: '头🧭🧭\r\n' + quote + '尾' + quote },
}
const result = (start = 5, end = 10): SourceRead => ({
  ...detail, sourceId: crypto.randomUUID(), version: 1, parentVersion: null,
  source: { kind: 'text', text, derivedFrom: { sourceId, version: 2, locator: { kind: 'text', start, end } } },
})
const confirm = '确认新建文字来源'
const retry = '用原请求重试'
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const original = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: '选择原文片段' })
const draft = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: '整理后的文字' })
const enter = (value: string) => fireEvent.change(draft(), { target: { value } })
const submit = async (name: string) => { await act(async () => { click(name) }) }

function mount() {
  const save = vi.fn<(signal: AbortSignal) => Promise<SourceRead>>()
  const prepare = vi.fn((_row: SourceRead, _text: string, _start: number, _end: number) => ({ save }))
  const props = { prepare, onSaved: vi.fn(), onLock: vi.fn(), editing: vi.fn() }
  const view = render(<SourceRetelling {...props} detail={detail} />)
  return { ...props, save, unmount: view.unmount,
    change: (row: SourceRead, offline = false) => view.rerender(<SourceRetelling {...props} detail={row} offline={offline} />) }
}

function review() {
  click('整理为新来源')
  const area = original()
  area.setSelectionRange(area.value.indexOf('甲'), area.value.indexOf('尾'))
  enter(text)
  click('预览整理')
}

test('仅文字来源可手选，无默认选区，拒绝切开代理对、空白与无效正文', () => {
  const { prepare, change, editing } = mount()
  expect(screen.queryByRole('textbox')).toBeNull()
  click('整理为新来源')
  const area = original()
  expect(document.activeElement).toBe(area)
  expect(area.getAttribute('aria-readonly')).toBe('true')
  const displayed = area.value
  expect(fireEvent(area, new InputEvent('beforeinput', { cancelable: true, inputType: 'deleteContentBackward' }))).toBe(false)
  expect(fireEvent.paste(area)).toBe(false)
  expect(fireEvent.cut(area)).toBe(false)
  expect(fireEvent.drop(area)).toBe(false)
  fireEvent.change(area, { target: { value: '不可改写' } })
  expect(area.value).toBe(displayed)
  expect(area.selectionStart).toBe(area.selectionEnd)
  enter(text)
  click('预览整理')
  expect(screen.getByRole('alert').textContent).toContain('选中')
  for (const [from, to] of [[2, 6], [0, 2], [5, 6]] as const) {
    area.setSelectionRange(from, to)
    click('预览整理')
    expect(document.activeElement).toBe(area)
    expect(screen.queryByRole('button', { name: confirm })).toBeNull()
  }
  area.setSelectionRange(0, 1)
  for (const value of ['  ', '甲\u0000', '乙\uD800']) {
    enter(value)
    click('预览整理')
    expect(document.activeElement).toBe(draft())
    expect(screen.getByRole('alert').textContent).toContain('填写')
  }
  expect(prepare).not.toHaveBeenCalled()
  change({ ...detail, source: { kind: 'external', locator: '合成位置' } })
  expect(screen.queryByRole('region', { name: '人工整理' })).toBeNull()
  expect(editing).toHaveBeenLastCalledWith(false)
})

test('离线可返回编辑，联网不自动提交，未决操作联网后只重试原键', async () => {
  const { change, save, prepare, onSaved } = mount()
  save.mockRejectedValueOnce(new Error('NETWORK_INTERRUPTED')).mockResolvedValueOnce(result())
  review()
  change(detail, true)
  await submit(confirm)
  click('返回修改')
  expect(draft().value).toBe(text)
  click('预览整理')
  change(detail)
  expect(prepare).not.toHaveBeenCalled()
  await submit(confirm)
  change(detail, true)
  await submit(retry)
  change(detail)
  expect(save).toHaveBeenCalledTimes(1)
  await submit(retry)
  expect(prepare).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledTimes(2)
  expect(onSaved).toHaveBeenCalledTimes(1)
})

test('手选原文按原始码点固定，取消、继续和返回修改保留输入与选区，确认才新建', async () => {
  const { prepare, save, onSaved, editing } = mount()
  const row = result()
  save.mockResolvedValue(row)
  review()
  expect(screen.getByRole('group', { name: '引用片段' }).textContent).toBe(quote)
  expect(screen.getByRole('group', { name: '新来源正文' }).textContent).toBe(text)
  expect(screen.getByText(/不算独立证据/).textContent).toContain('不调用 AI')
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: '核对引用与新来源' }))
  expect(editing.mock.calls).toEqual([[true]])
  click('取消整理')
  expect(editing).toHaveBeenLastCalledWith(false)
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '继续整理' }))
  click('继续整理')
  expect(draft().value).toBe(text)
  expect([original().selectionStart, original().selectionEnd]).toEqual([6, 11])
  click('预览整理')
  click('返回修改')
  expect(document.activeElement).toBe(original())
  expect(draft().value).toBe(text)
  click('预览整理')
  expect(prepare).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  await submit(confirm)
  expect(prepare).toHaveBeenCalledExactlyOnceWith(detail, text, 5, 10)
  expect(prepare.mock.calls[0]?.[0]).toBe(detail)
  expect(onSaved).toHaveBeenCalledExactlyOnceWith(row)
  expect(editing.mock.calls).toEqual([[true], [false], [true], [false]])
  expect(screen.queryByRole('button', { name: confirm })).toBeNull()
})

test('返回后改选同文第二处，以新位置提交，不按字符串回找', async () => {
  const { prepare, save, onSaved } = mount()
  review()
  click('返回修改')
  const area = original()
  area.setSelectionRange(area.value.lastIndexOf('甲'), area.value.length)
  click('预览整理')
  const row = result(11, 16)
  save.mockResolvedValue(row)
  await submit(confirm)
  expect(prepare).toHaveBeenCalledExactlyOnceWith(detail, text, 11, 16)
  expect(onSaved).toHaveBeenCalledExactlyOnceWith(row)
})

test('丢回执后收起再核对，后续明确拒绝或错位回读均不能换请求或当作成功', async () => {
  const { prepare, save, onSaved, editing } = mount()
  const row = result()
  save.mockRejectedValueOnce(new SessionRequestError('TIMEOUT'))
    .mockRejectedValueOnce(new SessionRequestError('VERSION_CONFLICT', 409, false, undefined, 0, false))
    .mockResolvedValueOnce(result(11, 16)).mockResolvedValueOnce(row)
  review()
  await submit(confirm)
  expect(screen.getByRole('alert').textContent).toContain('可能已保存')
  expect(editing).toHaveBeenLastCalledWith(true)
  click('暂时收起')
  expect(editing).toHaveBeenLastCalledWith(false)
  click('继续核对保存结果')
  expect(save).toHaveBeenCalledTimes(1)
  await submit(retry)
  await submit(retry)
  expect(screen.queryByRole('button', { name: '返回修改' })).toBeNull()
  expect(onSaved).not.toHaveBeenCalled()
  await submit(retry)
  expect(prepare).toHaveBeenCalledTimes(1)
  expect(save).toHaveBeenCalledTimes(4)
  expect(onSaved).toHaveBeenCalledExactlyOnceWith(row)
  expect(editing).toHaveBeenLastCalledWith(false)
})

test('已收到写入回执时，读回拒绝也不能解锁另发', async () => {
  const { save, prepare, onSaved } = mount()
  const command = { save, received: true }
  prepare.mockReturnValue(command)
  save.mockRejectedValueOnce(new SessionRequestError('NOT_FOUND', 404, false, undefined, 0, false))
    .mockResolvedValueOnce(result())
  review()
  await submit(confirm)
  expect(screen.getByRole('alert').textContent).toContain('已收到保存回执')
  expect(screen.queryByRole('textbox')).toBeNull()
  await submit(retry)
  expect(prepare).toHaveBeenCalledTimes(1)
  expect(onSaved).toHaveBeenCalledTimes(1)
})

test.each(['STALE_PREVIEW', 'VERSION_CONFLICT'])('首次 %s 可保留文字修改，会话失效则通知宿主并隐藏内容', async code => {
  const { save, onSaved, onLock, editing } = mount()
  save.mockRejectedValueOnce(new SessionRequestError(code, 409, false, undefined, 0, false))
    .mockRejectedValueOnce(new SessionRequestError('SESSION_EXPIRED', 401))
  review()
  await submit(confirm)
  expect(screen.getByRole('alert').textContent).toContain('版本已变化')
  expect(draft().value).toBe(text)
  click('预览整理')
  await submit(confirm)
  expect(onLock).toHaveBeenCalledTimes(1)
  expect(onSaved).not.toHaveBeenCalled()
  expect(editing).toHaveBeenLastCalledWith(false)
  expect(screen.queryByRole('region', { name: '人工整理' })).toBeNull()
})

test.each(['换版', '换来源', '卸载', '停止等待'])('%s 中断在途请求，迟到的成功回读无效', async action => {
  const { save, prepare, onSaved, editing, change, unmount } = mount()
  let resolve!: (value: SourceRead) => void
  save.mockImplementationOnce(() => new Promise<SourceRead>(done => { resolve = done }))
  review()
  click(confirm)
  expect(screen.queryByRole('button', { name: confirm })).toBeNull()
  expect(editing).toHaveBeenLastCalledWith(true)
  const signal = save.mock.calls[0]![0]
  if (action === '换版') change({ ...detail, version: 3, parentVersion: 2 })
  if (action === '换来源') change({ ...detail, sourceId: crypto.randomUUID() })
  if (action === '卸载') unmount()
  if (action === '停止等待') click('停止等待')
  expect(signal.aborted).toBe(true)
  await act(async () => { resolve(result()) })
  expect(onSaved).not.toHaveBeenCalled()
  if (action === '停止等待') {
    expect(editing).toHaveBeenLastCalledWith(true)
    save.mockResolvedValue(result())
    await submit(retry)
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(onSaved).toHaveBeenCalledTimes(1)
  } else {
    expect(screen.queryByRole('button', { name: retry })).toBeNull()
    expect(screen.queryByText(/甲和乙/)).toBeNull()
    expect(editing).toHaveBeenLastCalledWith(false)
  }
})
