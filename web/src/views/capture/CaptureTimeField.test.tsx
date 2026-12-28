// @vitest-environment jsdom
import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { AllowDirectory } from './DirectoryPicker.tsx'
import { CapturePreview } from './CapturePreview.tsx'
import type { CaptureDraftState, CaptureSubmissionPayload } from './types.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const when = (index: number) => screen.getByLabelText(`第 ${index} 项采集日期和时间`) as HTMLInputElement
const zone = (index: number) => screen.getByLabelText(`第 ${index} 项采集时区`) as HTMLSelectElement
const fraction = (index: number) => screen.getByLabelText(`第 ${index} 项小数秒`) as HTMLInputElement
const change = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } })
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const photo = (bytes: string) => new File([bytes], '站点.jpg', { type: 'image/jpeg', lastModified: 123456789 })
const first = '2026-12-27T23:59:59.000000001+08:00'
const second = '2026-12-28T00:00:01-03:30'

function mount(...files: File[]) { return mountWithLimit(26_214_400, ...files) }

function mountWithLimit(promptBytes: number, ...files: File[]) {
  const save = vi.fn<(payload: CaptureSubmissionPayload) => void>()
  function Web() {
    const [draft, setDraft] = useState<CaptureDraftState>({ text: '', items: [] })
    return <AllowDirectory.Provider value>
      <CapturePreview limits={{ promptBytes, maxFileBytes: 104_857_600 }} value={draft} onChange={setDraft} onSubmit={save} onCancel={vi.fn()} />
    </AllowDirectory.Provider>
  }
  render(<Web />)
  fireEvent.click(button('选择文件'))
  fireEvent.change(screen.getByTestId('capture-files-input'), { target: { files } })
  return save
}

test('desktop times belong to individual originals through reordering, clearing and replacement', () => {
  const previews = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:synthetic')
  const a = photo('one'), b = photo('two')
  const modified = vi.fn(() => 123456789)
  Object.defineProperty(a, 'lastModified', { get: modified })
  const save = mount(a, b, new File(['data'], '记录.txt', { type: 'text/plain' }))
  fireEvent.click(button('第 1 项采集时间'))
  fireEvent.click(button('第 2 项采集时间'))
  expect(when(1).type).toBe('datetime-local')
  expect(when(1).value).toBe('')
  expect(zone(1).value).toBe('')
  expect(when(2).value).toBe('')
  expect(screen.queryByLabelText('第 3 项采集时间')).toBeNull()
  change(when(1), first.slice(0, 19))
  change(zone(1), '+08:00')
  change(fraction(1), '000000001')
  change(when(2), second.slice(0, 19))
  change(zone(2), '-03:30')
  fireEvent.click(button('上移第 2 项：站点.jpg'))
  expect([...document.querySelectorAll('time')].map(t => t.dateTime)).toEqual([second, first])
  expect(zone(1).value).toBe('-03:30')
  expect(fraction(2).value).toBe('000000001')
  expect(previews).toHaveBeenCalledTimes(2)
  expect(modified).not.toHaveBeenCalled()
  fireEvent.click(button('确认录入清单'))
  const items = save.mock.calls[0]![0].managedFiles
  expect(items[0]!.file).toBe(b)
  expect(items[1]!.file).toBe(a)
  expect(items.map(item => item.capturedAt)).toEqual([second, first, undefined])
  fireEvent.click(button('第 1 项清除采集时间'))
  fireEvent.click(button('重拍/替换第 2 项：站点.jpg'))
  fireEvent.change(screen.getByTestId('capture-retake-input'), { target: { files: [photo('new')] } })
  expect(when(2).value).toBe('')
  fireEvent.click(button('确认录入清单'))
  expect(save.mock.calls[1]![0].managedFiles.every(item => !('capturedAt' in item))).toBe(true)
})

test('partial controls block submission, and selected UTC is explicit even at zero seconds', () => {
  const save = mount(photo('one'))
  const submit = button('确认录入清单')
  fireEvent.click(button('第 1 项采集时间'))
  change(when(1), '2026-12-27T13:00')
  expect(zone(1).getAttribute('aria-invalid')).toBe('true')
  expect(submit.disabled).toBe(true)
  change(zone(1), 'Z')
  change(when(1), '')
  expect(when(1).getAttribute('aria-invalid')).toBe('true')
  expect(submit.disabled).toBe(true)
  change(when(1), '2026-12-27T13:00')
  change(fraction(1), '1234567890')
  expect(submit.disabled).toBe(true)
  fireEvent.click(submit)
  expect(save).not.toHaveBeenCalled()
  change(fraction(1), '')
  fireEvent.click(submit)
  expect(save.mock.calls[0]![0].managedFiles[0]!.capturedAt).toBe('2026-12-27T13:00:00Z')
})

test('changing a hosted photo to a location requires clearing its capture time explicitly', () => {
  const save = mountWithLimit(1, photo('station'))
  fireEvent.click(button('仍托管上传'))
  fireEvent.click(button('第 1 项采集时间'))
  change(when(1), first.slice(0, 19))
  change(zone(1), '+08:00')
  const prior = when(1).value
  expect(prior.slice(0, 19)).toBe(first.slice(0, 19))
  const external = button('改为仅登记位置')
  expect(external.disabled).toBe(true)
  fireEvent.click(external)
  expect(when(1).value).toBe(prior)
  expect(zone(1).value).toBe('+08:00')
  expect(screen.getByText(/请先清除这张照片的采集时间/)).toBeTruthy()
  fireEvent.click(button('第 1 项清除采集时间'))
  expect(external.disabled).toBe(false)
  fireEvent.click(external)
  expect(external.getAttribute('aria-pressed')).toBe('true')
  expect(save).not.toHaveBeenCalled()
})
