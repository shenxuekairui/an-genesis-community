// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { RecordPicker } from './RecordPicker.tsx'
import type { RecordChoice, RecordPickerPort } from './record-picker-port.ts'

afterEach(cleanup)
type Page = Awaited<ReturnType<RecordPickerPort['list']>>

function choice(body: string): RecordChoice {
  return Object.freeze({
    id: crypto.randomUUID(), version: 2, body, kind: 'note',
    modifiedAt: '2026-12-24T11:22:30.000Z', merged: false,
  })
}

function setup() {
  const first = choice('第一份手记')
  const second = choice('第二份手记')
  const merged = { ...choice('旧版归档'), merged: true }
  const list = vi.fn<RecordPickerPort['list']>().mockImplementation(async after => after === null
    ? { items: [first, merged], nextCursor: 'page-2' }
    : { items: [second], nextCursor: null })
  const props = { port: { list }, version: 7, sending: false, onClose: vi.fn(), onConfirm: vi.fn(), onError: vi.fn() }
  return { first, second, list, props }
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const row = async (name: RegExp) => await screen.findByRole('checkbox', { name }) as HTMLInputElement

test('explicit selection retains rows across pages and checks the exact target versions before confirming', async () => {
  const { first, second, props, list } = setup()
  render(<RecordPicker {...props} />)
  expect(screen.getByRole('dialog', { name: '关联已有记录' }).textContent).toContain('草稿第 7 版')
  const one = await row(/第一份手记/)
  expect(one.checked).toBe(false)
  expect((await row(/旧版归档/)).disabled).toBe(true)
  expect(button('核对已选记录').disabled).toBe(true)
  fireEvent.click(one)
  fireEvent.click(button('下一页'))
  fireEvent.click(await row(/第二份手记/))
  expect(list.mock.calls.map(call => call[0])).toEqual([null, 'page-2'])
  fireEvent.click(button('核对已选记录'))
  expect(props.onConfirm).not.toHaveBeenCalled()
  for (const item of [first, second]) {
    const review = screen.getByText(item.id).closest('li')!
    expect(review.textContent).toContain(item.body)
    expect(review.textContent).toContain('版本 2')
  }
  expect(screen.queryByText('旧版归档')).toBeNull()
  fireEvent.click(button('返回选择'))
  expect((await row(/第二份手记/)).checked).toBe(true)
  fireEvent.click(button('核对已选记录'))
  fireEvent.click(button('确认关联并同步'))
  expect(props.onConfirm).toHaveBeenCalledOnce()
  const targets = props.onConfirm.mock.calls[0]![0]
  expect(targets).toHaveLength(2)
  expect(targets[0]).toBe(first)
  expect(targets[1]).toBe(second)
})

test('limits choices to ten, allowing removal and replacement', async () => {
  const { props, list } = setup()
  const items = Array.from({ length: 11 }, (_, i) => choice('观察 ' + i))
  list.mockResolvedValue({ items, nextCursor: null })
  render(<RecordPicker {...props} />)
  const rows = await screen.findAllByRole('checkbox') as HTMLInputElement[]
  for (const item of rows.slice(0, 10)) fireEvent.click(item)
  expect(rows[10]!.disabled).toBe(true)
  expect(screen.getByText('已选 10 / 10')).toBeTruthy()
  fireEvent.click(rows[4]!)
  expect(rows[10]!.disabled).toBe(false)
  fireEvent.click(rows[10]!)
  fireEvent.click(button('核对已选记录'))
  fireEvent.click(button('确认关联并同步'))
  expect(props.onConfirm).toHaveBeenCalledWith(items.filter((_, index) => index !== 4))
})

test('switching the port removes previous choices, aborts in-flight reads and ignores late results', async () => {
  const old = setup()
  const next = setup()
  let complete!: (page: Page) => void
  const view = render(<RecordPicker {...old.props} />)
  fireEvent.click(await row(/第一份手记/))
  old.list.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
  fireEvent.click(button('下一页'))
  const signal = old.list.mock.calls[1]![1]
  view.rerender(<RecordPicker {...next.props} />)
  expect(signal.aborted).toBe(true)
  await screen.findByText(next.first.id)
  await act(async () => { complete({ items: [old.second], nextCursor: null }) })
  expect(screen.queryByText(old.first.id)).toBeNull()
  expect(screen.queryByText(old.second.id)).toBeNull()
  expect(button('核对已选记录').disabled).toBe(true)
  expect(old.props.onError).not.toHaveBeenCalled()
  expect(next.props.onError).not.toHaveBeenCalled()
})

test('a draft version change dismisses review and clears the existing selection', async () => {
  const { props } = setup()
  const view = render(<RecordPicker {...props} />)
  fireEvent.click(await row(/第一份手记/))
  fireEvent.click(button('核对已选记录'))
  view.rerender(<RecordPicker {...props} version={8} />)
  expect((await row(/第一份手记/)).checked).toBe(false)
  expect(screen.queryByText('确认关联并同步')).toBeNull()
})

test('a target changed on the server must be selected again', async () => {
  const { first, props, list } = setup()
  render(<RecordPicker {...props} />)
  fireEvent.click(await row(/第一份手记/))
  fireEvent.click(button('下一页'))
  await row(/第二份手记/)
  list.mockResolvedValueOnce({ items: [{ ...first, version: 3 }], nextCursor: 'page-2' })
  fireEvent.click(button('上一页'))
  expect((await row(/版本 3/)).checked).toBe(false)
  expect(screen.getByRole('alert').textContent).toContain('重新核对')
  expect(button('核对已选记录').disabled).toBe(true)
})

test('read failure hides diagnostics, prevents confirmation and permits retry at the same cursor', async () => {
  const { props, list } = setup()
  render(<RecordPicker {...props} />)
  fireEvent.click(await row(/第一份手记/))
  list.mockRejectedValueOnce(new Error('private diagnostic'))
  fireEvent.click(button('下一页'))
  await screen.findByRole('alert')
  expect(props.onError).toHaveBeenCalledOnce()
  expect(screen.queryByText(/private diagnostic/)).toBeNull()
  expect(button('核对已选记录').disabled).toBe(true)
  fireEvent.click(button('重试'))
  await row(/第二份手记/)
  expect(list.mock.calls.map(call => call[0])).toEqual([null, 'page-2', 'page-2'])
  expect(screen.getByText('已选 1 / 10')).toBeTruthy()
})

test('looping pagination is rejected, and a late error after unmount cannot call the host', async () => {
  const { props, list } = setup()
  let reject!: (error: Error) => void
  const view = render(<RecordPicker {...props} />)
  await row(/第一份手记/)
  list.mockResolvedValueOnce({ items: [], nextCursor: 'page-2' })
  fireEvent.click(button('下一页'))
  await waitFor(() => expect(props.onError).toHaveBeenCalledOnce())
  list.mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
  fireEvent.click(button('重试'))
  view.unmount()
  await act(async () => { reject(new Error('late')) })
  expect(props.onError).toHaveBeenCalledOnce()
})

test('sending locks review, close and native cancel without dispatching a second confirmation', async () => {
  const { props } = setup()
  const view = render(<RecordPicker {...props} />)
  fireEvent.click(await row(/第一份手记/))
  fireEvent.click(button('核对已选记录'))
  fireEvent.click(button('确认关联并同步'))
  view.rerender(<RecordPicker {...props} sending />)
  expect(button('正在关联…').disabled).toBe(true)
  expect(button('返回选择').disabled).toBe(true)
  fireEvent.click(button('正在关联…'))
  fireEvent.click(button('关闭对话框'))
  fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }))
  expect(props.onClose).not.toHaveBeenCalled()
  expect(props.onConfirm).toHaveBeenCalledOnce()
  view.rerender(<RecordPicker {...props} />)
  fireEvent.click(button('关闭对话框'))
  expect(props.onClose).toHaveBeenCalledOnce()
})
