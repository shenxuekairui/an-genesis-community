// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { RecordReceipt } from '../../../contracts/records.ts'
import { DesktopPhotoDrafts, type DesktopPhotoDraftOption } from './DesktopPhotoDrafts.tsx'

afterEach(cleanup)

function pending() {
  let resolve!: (receipt: RecordReceipt) => void
  const promise = new Promise<RecordReceipt>(done => { resolve = done })
  return { resolve, promise }
}

function fixture() {
  const controller = new AbortController()
  const options = ['合并稿', '蓝瓶', '白瓶'].map(label => ({
    label, report: { body: label + '实验', transcript: '两组各静置十分钟', warnings: ['请核对室温'],
      sections: { observation: label + '观察' } },
    save: vi.fn<DesktopPhotoDraftOption['save']>().mockResolvedValue({
      recordId: crypto.randomUUID(), version: 1, revisionId: crypto.randomUUID(),
    }),
  }))
  const preview = { previewId: crypto.randomUUID(), scopeDigest: 'a'.repeat(64), modelId: 'deepseek-flash',
    expiresAt: new Date().toISOString(), renderedInputs: { context: '', items: [
      { kind: 'image' as const, pngBase64: 'YWJjZGVmZ2hp' },
      { kind: 'image' as const, pngBase64: 'YWJjZGVmZ2hq' },
    ] } }
  const props = { options, preview, active: true, signal: controller.signal }
  return { props, controller, options }
}

const toggle = '核对实验草稿'
const save = '确认保存为实验草稿'
const retry = '核对本次保存'
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const click = (name: string) => fireEvent.click(button(name))
const confirm = () => screen.getByRole('checkbox') as HTMLInputElement
const input = (label: string) => screen.getByLabelText(label) as HTMLTextAreaElement
function open() {
  click(toggle)
  for (const img of screen.getAllByRole('img')) {
    Object.defineProperties(img, { naturalWidth: { value: 2 }, naturalHeight: { value: 2 } })
    fireEvent.load(img)
  }
}

test('no automatic save, review requires loaded originals and an explicit check', () => {
  const { props, options } = fixture()
  render(<DesktopPhotoDrafts {...props} />)
  expect(screen.queryByRole('textbox')).toBeNull()
  click(toggle)
  expect(screen.getByText('两组各静置十分钟')).toBeTruthy()
  expect(screen.getByText('请核对室温')).toBeTruthy()
  expect(screen.getByText(/重复/)).toBeTruthy()
  expect(confirm().disabled).toBe(true)
  expect(button(save).disabled).toBe(true)
  const first = screen.getByAltText('原图 1')
  expect(first.getAttribute('src')).toBe('data:image/png;base64,YWJjZGVmZ2hp')
  fireEvent.error(first)
  expect(screen.getByRole('alert').textContent).toContain('原图')
  expect(confirm().disabled).toBe(true)
  expect(options.every(o => !o.save.mock.calls.length)).toBe(true)
  click('收起实验草稿')
  open()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(confirm().disabled).toBe(false)
})

test('edits and checks are per draft, editing clears consent and successful saves stay locked', async () => {
  const { props, options } = fixture()
  render(<DesktopPhotoDrafts {...props} />)
  open()
  click('蓝瓶')
  fireEvent.click(confirm())
  fireEvent.change(input('观察'), { target: { value: '浅蓝色' } })
  expect(confirm().checked).toBe(false)
  fireEvent.click(confirm())
  click('白瓶')
  expect(confirm().checked).toBe(false)
  expect(input('观察').value).toBe('白瓶观察')
  fireEvent.change(input('正文'), { target: { value: '白瓶修改' } })
  click('蓝瓶')
  expect(confirm().checked).toBe(true)
  expect(input('观察').value).toBe('浅蓝色')
  click(save)
  await screen.findByText(/已保存为未执行草稿/)
  expect(options[1]!.save).toHaveBeenCalledTimes(1)
  expect(options[1]!.save.mock.calls[0]![0].sections.observation).toBe('浅蓝色')
  expect(options[1]!.report.sections.observation).toBe('蓝瓶观察')
  expect(input('正文').readOnly).toBe(true)
  click('白瓶')
  expect(input('正文').value).toBe('白瓶修改')
  click('蓝瓶')
  expect(screen.queryByRole('button', { name: save })).toBeNull()
  expect(options[0]!.save).not.toHaveBeenCalled()
  expect(options[2]!.save).not.toHaveBeenCalled()
})

test('saving the combined version requires fresh confirmation in overlapping groups', async () => {
  const { props } = fixture()
  render(<DesktopPhotoDrafts {...props} />)
  open()
  click('蓝瓶')
  fireEvent.click(confirm())
  click('合并稿')
  fireEvent.click(confirm())
  click(save)
  await screen.findByText(/已保存为未执行草稿/)
  click('蓝瓶')
  expect(screen.getByText(/另一种整理方式已提交/)).toBeTruthy()
  expect(confirm().checked).toBe(false)
  expect(button(save).disabled).toBe(true)
})

test('unconfirmed write keeps one immutable request across draft changes, collapse and receipt checks', async () => {
  const { props, options } = fixture()
  const write = options[0]!.save
  write.mockRejectedValueOnce(new Error('SAVE_UNCONFIRMED')).mockRejectedValueOnce(new Error('INVALID_INPUT'))
  render(<DesktopPhotoDrafts {...props} />)
  open()
  fireEvent.click(confirm())
  click(save)
  await screen.findByText(retry)
  expect(input('正文').readOnly).toBe(true)
  click('白瓶')
  expect(input('正文').readOnly).toBe(false)
  click('收起实验草稿')
  click(toggle)
  click('合并稿')
  click(retry)
  await waitFor(() => expect(button(retry).disabled).toBe(false))
  expect(input('正文').readOnly).toBe(true)
  click(retry)
  await screen.findByText(/已保存为未执行草稿/)
  expect(write.mock.calls[2]![0]).toBe(write.mock.calls[0]![0])
  expect(write).toHaveBeenCalledTimes(3)
})

test('locally rejected content can be fixed, offline state and double clicks cannot issue new writes', async () => {
  const { props, options } = fixture()
  const write = options[0]!.save
  const deferred = pending()
  write.mockRejectedValueOnce(new Error('INVALID_INPUT')).mockReturnValueOnce(deferred.promise)
  const view = render(<DesktopPhotoDrafts {...props} />)
  open()
  fireEvent.click(confirm())
  click(save)
  await screen.findByRole('alert')
  expect(confirm().checked).toBe(false)
  expect(input('正文').readOnly).toBe(false)
  fireEvent.change(input('正文'), { target: { value: '核对后' } })
  fireEvent.click(confirm())
  view.rerender(<DesktopPhotoDrafts {...props} active={false} />)
  expect(button(save).disabled).toBe(true)
  view.rerender(<DesktopPhotoDrafts {...props} />)
  if (!confirm().checked) fireEvent.click(confirm())
  const submit = button(save)
  fireEvent.click(submit)
  fireEvent.click(submit)
  expect(write).toHaveBeenCalledTimes(2)
  view.unmount()
  expect(write.mock.calls[1]![1].aborted).toBe(true)
})

test('retiring the session hides all draft contents and ignores late receipts', async () => {
  const { props, options, controller } = fixture()
  const deferred = pending()
  options[0]!.save.mockReturnValueOnce(deferred.promise)
  const view = render(<DesktopPhotoDrafts {...props} />)
  open()
  fireEvent.click(confirm())
  click(save)
  act(() => controller.abort())
  expect(view.container.textContent).toBe('')
  await act(async () => { deferred.resolve({ recordId: crypto.randomUUID(), revisionId: crypto.randomUUID(), version: 1 }) })
  expect(view.container.textContent).toBe('')
})
