// @vitest-environment jsdom
import { createRef, StrictMode, useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { SavedReport } from '../../../contracts/report-history.ts'
import { ReportProsePicker } from './ReportProsePicker.tsx'
import { SelectableText } from './SelectableText.tsx'
import type { ReportProseSelection } from './report-prose-selection.ts'

afterEach(cleanup)

const open = '选择整理范围'
const choose = '使用所选原文'
const confirm = '确认范围，进入下一步'
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const area = (name: string) => screen.getByRole<HTMLTextAreaElement>('textbox', { name })
const list = () => screen.getByRole('list', { name: '句群原文预览' })
const noConfirm = () => expect(screen.queryByRole('button', { name: confirm })).toBeNull()
const points = (text: string) => Array.from(text).length

function saved(body = '甲。乙。', version = 2): SavedReport {
  return { reportId: '00000000-0000-4000-8000-000000000001', version, body, restores: null, snapshot: {
    title: '实验简报', version, selection: '手选一条记录', asOf: '2026-12-27T12:00:00.000Z',
    citations: [{ code: 'R-1', label: '实验', version: 3 }], comparisons: [],
    statements: [{ kind: 'executed', text: '已完成', refs: ['R-1'] }],
  } }
}

function select(start: number, end: number) {
  area('已保存的简报正文').setSelectionRange(start, end)
  click(choose)
}

function split(group: number, end: number, start = end) {
  area('第 ' + group + ' 组原文').setSelectionRange(start, end)
  click('在此分组')
}

function handOff() {
  click(open)
  select(0, 4)
  split(1, 2)
  click(confirm)
}

const beforeInput = (field: HTMLTextAreaElement, inputType = 'deleteContentBackward') =>
  fireEvent(field, new InputEvent('beforeinput', { cancelable: true, inputType }))

function checkSelection(field: HTMLTextAreaElement, start: number, end: number) {
  const displayed = field.value
  expect(document.activeElement).toBe(field)
  expect(field.getAttribute('aria-readonly')).toBe('true')
  expect(field.inputMode).toBe('none')
  // jsdom does not move the caret on keydown. Verify that native keyboard
  // selection is available, then supply the browser's resulting range.
  expect(field.readOnly).toBe(false)
  expect(fireEvent.keyDown(field, { key: 'ArrowRight' })).toBe(true)
  expect(fireEvent.keyDown(field, { key: 'ArrowLeft', shiftKey: true })).toBe(true)
  field.setSelectionRange(start, end, 'backward')
  const direction = field.selectionDirection
  expect(fireEvent.copy(field)).toBe(true)
  expect(fireEvent.cut(field)).toBe(false)
  expect(fireEvent.paste(field)).toBe(false)
  expect(fireEvent.dragStart(field)).toBe(false)
  expect(fireEvent.drop(field)).toBe(false)
  expect(beforeInput(field)).toBe(false)
  expect(beforeInput(field, 'insertText')).toBe(false)
  fireEvent(field, new InputEvent('beforeinput', { inputType: 'insertCompositionText', cancelable: false }))
  fireEvent.input(field, { inputType: 'insertCompositionText', target: { value: '候选输入' } })
  expect(field.value).toBe(displayed)
  expect([field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual([start, end, direction])
  fireEvent.change(field, { target: { value: '替换输入' } })
  expect(field.value).toBe(displayed)
  expect([field.selectionStart, field.selectionEnd]).toEqual([start, end])
  expect(document.activeElement).toBe(field)
}

test('只读选段与手动切分后仅展示所选原句，核对前不交付，核对后只交付原版码点范围', () => {
  const prefix = '未选前言🧪。\r\n  '
  const first = 'R-1 已记录 0.125 V。'
  const second = '𠀀组待复测！'
  const head = saved(prefix + first + '\r\n　' + second + '\r\n未选结尾。')
  const notify = vi.fn()
  render(<ReportProsePicker head={head} draft={head.body} available onSelection={notify} />)
  expect(screen.queryByRole('textbox')).toBeNull()
  click(open)
  const full = area('已保存的简报正文')
  expect(full.selectionStart).toBe(full.selectionEnd)
  click(choose)
  expect(screen.getByRole('alert').textContent).toContain('拖选')
  checkSelection(full, full.value.indexOf(first), full.value.indexOf(second) + second.length)
  expect(notify).not.toHaveBeenCalled()
  click(choose)
  expect(beforeInput(full)).toBe(true)
  expect(screen.getAllByRole('textbox')).toHaveLength(1)
  const group = area('第 1 组原文')
  expect(group.value).toBe(first + '\n　' + second)
  checkSelection(group, 0, first.length)
  noConfirm()
  click('在此分组')
  expect(beforeInput(group)).toBe(true)
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(within(list()).getAllByRole('listitem')).toHaveLength(2)
  expect(within(list()).getByText(first)).toBeTruthy()
  expect(within(list()).getByText(second)).toBeTruthy()
  expect(list().textContent).not.toContain('未选')
  expect(notify).not.toHaveBeenCalled()
  click(confirm)
  const start = points(prefix + first + '\r\n　')
  expect(notify.mock.calls).toStrictEqual([[{ reportId: head.reportId, version: 2, ranges: [
    { start: points(prefix), end: points(prefix + first) }, { start, end: start + points(second) },
  ] }]])
  noConfirm()
  expect(screen.getByRole('status').textContent).toContain('另行确认')
  click('调整分组')
  expect(notify).toHaveBeenLastCalledWith(undefined)
  click('第 1 组与下一组合并')
  noConfirm()
  fireEvent.keyDown(area('第 1 组原文'), { key: 'Escape' })
  expect(document.activeElement).toBe(button(open))
  expect(notify).toHaveBeenCalledTimes(2)
})

test('小数或代理对中间不能切分，可修正、继续拆分和合并，保留组内原始换行', () => {
  const first = '电位 0.125 V。', second = '🧪乙。', last = '乙。'
  const head = saved(first + '\r\n' + second + '  ' + last)
  const notify = vi.fn()
  render(<ReportProsePicker head={head} draft={head.body} available onSelection={notify} />)
  click(open)
  select(0, area('已保存的简报正文').value.length)
  split(1, first.indexOf('.') + 1)
  expect(screen.getByRole('alert').textContent).toContain('小数')
  split(1, first.length + 2)
  expect(screen.getByRole('alert').textContent).toContain('切开了一个字符')
  noConfirm()
  split(1, first.length)
  click('继续拆分第 2 组')
  expect(area('第 2 组原文').value).toBe(second + '  ' + last)
  noConfirm()
  click('保持原分组')
  click('继续拆分第 2 组')
  checkSelection(area('第 2 组原文'), second.length, second.length)
  click('在此分组')
  expect(within(list()).getAllByRole('listitem')).toHaveLength(3)
  click('第 1 组与下一组合并')
  expect(within(list()).getAllByRole('listitem')).toHaveLength(2)
  expect(notify).not.toHaveBeenCalled()
  click(confirm)
  const end = points(first + '\r\n' + second)
  expect(notify).toHaveBeenCalledExactlyOnceWith({ reportId: head.reportId, version: 2,
    ranges: [{ start: 0, end }, { start: end + 2, end: points(head.body) }] })
})

test('重选和关闭即时作废，取消未确认的选择不会通知宿主', () => {
  const head = saved(), notify = vi.fn()
  render(<ReportProsePicker head={head} draft={head.body} available onSelection={notify} />)
  click(open)
  select(0, 4)
  click('取消选择')
  expect(notify).not.toHaveBeenCalled()
  handOff()
  click('重新选段')
  expect(notify).toHaveBeenLastCalledWith(undefined)
  const field = area('已保存的简报正文')
  expect(field.selectionStart).toBe(field.selectionEnd)
  select(0, 4)
  split(1, 2)
  click(confirm)
  click(open)
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('list')).toBeNull()
  expect(notify).toHaveBeenCalledTimes(4)
  expect(notify).toHaveBeenLastCalledWith(undefined)
})

test('草稿未保存、换版、换简报、内容改变或不可用时立即失效，恢复可用也不重选', () => {
  const head = saved(), onSelection = vi.fn()
  const props = { head, available: true, draft: head.body, onSelection }
  const { rerender } = render(<ReportProsePicker {...props} draft="私有草稿" />)
  expect(button(open).disabled).toBe(true)
  expect(screen.getByText(/未保存的修改/)).toBeTruthy()
  expect(document.body.textContent).not.toContain('私有草稿')
  expect(onSelection).not.toHaveBeenCalled()
  for (const change of [
    { draft: '私有草稿' }, { head: saved(head.body, 3) }, { available: false },
    { head: { ...head, reportId: '00000000-0000-4000-8000-000000000002' } },
    { head: saved('丙。丁。'), draft: '丙。丁。' },
  ]) {
    rerender(<ReportProsePicker {...props} />)
    expect(button(open).getAttribute('aria-expanded')).toBe('false')
    onSelection.mockClear()
    handOff()
    rerender(<ReportProsePicker {...props} {...change} />)
    expect(screen.queryByRole('list')).toBeNull()
    expect(button(open).getAttribute('aria-expanded')).toBe('false')
    expect(onSelection).toHaveBeenCalledTimes(2)
    expect(onSelection).toHaveBeenLastCalledWith(undefined)
  }
})

test('宿主内联回调及同版对象重建不重复交付，卸载仅作废一次', () => {
  const notify = vi.fn()
  function Host() {
    const [value, setValue] = useState<ReportProseSelection>()
    const head = saved()
    return <div data-current={value?.version}>
      <ReportProsePicker head={head} draft={head.body} available onSelection={next => {
        notify(next)
        setValue(next)
      }} />
    </div>
  }
  const { rerender, unmount } = render(<StrictMode><Host /></StrictMode>)
  handOff()
  rerender(<StrictMode><Host /></StrictMode>)
  expect(notify).toHaveBeenCalledOnce()
  expect(button('调整分组')).toBeTruthy()
  unmount()
  expect(notify).toHaveBeenCalledTimes(2)
  expect(notify).toHaveBeenLastCalledWith(undefined)
})

test('共用文本框切换 ref 保留焦点和选区，换值后只恢复新的原文，卸载移除监听', () => {
  const first = createRef<HTMLTextAreaElement>(), next = createRef<HTMLTextAreaElement>()
  const field = (ref: typeof first, value: string) => <StrictMode>
    <SelectableText ref={ref} value={value} rows={3} aria-label="合成原文" />
  </StrictMode>
  const { rerender, unmount } = render(field(first, '甲。\r\n乙。'))
  const node = first.current!
  node.focus()
  node.setSelectionRange(0, 2)
  rerender(field(next, '甲。\r\n乙。'))
  expect(first.current).toBeNull()
  expect(next.current).toBe(node)
  expect([node.selectionStart, node.selectionEnd]).toEqual([0, 2])
  checkSelection(node, 3, 5)
  rerender(field(next, '丙。\r丁。'))
  expect(node.value).toBe('丙。\n丁。')
  checkSelection(node, 2, 2)
  unmount()
  expect(next.current).toBeNull()
  expect(beforeInput(node)).toBe(true)
})
