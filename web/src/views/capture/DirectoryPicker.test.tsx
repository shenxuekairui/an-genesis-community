// @vitest-environment jsdom
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { CapturePreview } from './CapturePreview.tsx'
import { AllowDirectory } from './DirectoryPicker.tsx'
import { directoryPath } from './directory-entry.ts'
import type { CaptureDraftState, CaptureLimits, CaptureSubmissionPayload } from './types.ts'

afterEach(cleanup)

function entry(path: string, contents = 'a') {
  const file = new File([contents], path.split('/').at(-1)!, { type: 'text/plain' })
  const readPath = vi.fn(() => path)
  Object.defineProperty(file, 'webkitRelativePath', { get: readPath })
  return { file, readPath }
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const directoryInput = () => screen.getByTestId('capture-directory-input') as HTMLInputElement
function openDirectory() {
  click('选择文件夹')
  return directoryInput()
}
const choose = (input: HTMLElement, ...files: File[]) => fireEvent.change(input, { target: { files } })

function setup(limits?: CaptureLimits) {
  const changed = vi.fn<(draft: CaptureDraftState) => void>()
  const submit = vi.fn<(payload: CaptureSubmissionPayload) => void>()
  const cancel = vi.fn()
  function Web({ draftKey = 'A', disabled = false }: { draftKey?: string, disabled?: boolean }) {
    const [draft, setDraft] = useState<CaptureDraftState>({ text: '合成草稿', items: [] })
    return <AllowDirectory.Provider value>
      <CapturePreview value={draft} draftKey={draftKey} disabled={disabled} limits={limits}
        onChange={next => { setDraft(next); changed(next) }} onSubmit={submit} onCancel={cancel} />
    </AllowDirectory.Provider>
  }
  const view = render(<Web />)
  return { changed, submit, cancel, update: (key: string, disabled = false) =>
    view.rerender(<Web draftKey={key} disabled={disabled} />) }
}

test('folder entry is opt-in and absent on native file pickers', () => {
  const nativeFiles = vi.fn()
  const props = { value: { text: '', items: [] }, onSubmit: vi.fn(), onChange: vi.fn(), onCancel: vi.fn() }
  const view = render(<CapturePreview {...props} />)
  expect(screen.queryByTestId('capture-directory-input')).toBeNull()
  expect(screen.queryByRole('button', { name: '选择文件夹' })).toBeNull()
  view.rerender(<AllowDirectory.Provider value>
    <CapturePreview {...props} onRequestNativeFiles={nativeFiles} />
  </AllowDirectory.Provider>)
  expect(screen.queryByTestId('capture-directory-input')).toBeNull()
  click('选择文件')
  expect(nativeFiles).toHaveBeenCalledTimes(1)
})

test('only an explicit folder selection appends relative paths alongside existing ordinary files', () => {
  const { changed, submit } = setup()
  const plain = entry('未授权/普通.txt')
  const a = entry('合成/甲/sample.txt'), b = entry('合成/乙/sample.txt', 'b')
  expect(directoryInput().hasAttribute('webkitdirectory')).toBe(true)
  expect(screen.getByText(/托管上传时会一同保存/)).toBeTruthy()
  choose(directoryInput(), plain.file)
  expect(changed).not.toHaveBeenCalled()
  click('选择文件')
  choose(screen.getByTestId('capture-files-input'), plain.file)
  expect(plain.readPath).not.toHaveBeenCalled()
  const input = openDirectory()
  choose(input, a.file, b.file)
  expect(changed).toHaveBeenCalledTimes(2)
  expect(screen.getByText('合成/甲/sample.txt').parentElement?.textContent).toContain('将随文件一同保存')
  expect(screen.getByText('合成/乙/sample.txt')).toBeTruthy()
  expect(screen.getAllByText('同名文件（独立保留）')).toHaveLength(2)
  expect(submit).not.toHaveBeenCalled()
  choose(input, plain.file)
  expect(plain.readPath).not.toHaveBeenCalled()
  click('确认录入清单')
  const payload = submit.mock.calls[0]![0]
  expect(payload.text).toBe('合成草稿')
  expect(payload.managedFiles.map(item => directoryPath(item.file))).toEqual([
    undefined, '合成/甲/sample.txt', '合成/乙/sample.txt',
  ])
  expect(payload.managedFiles[1]!.file).toBe(a.file)
  expect(payload.managedFiles[2]!.file).toBe(b.file)
})

test('dragging and replacing do not infer paths or inherit a previous folder selection', () => {
  const { submit } = setup()
  const first = entry('目录/原件.txt')
  const replacement = entry('未授权/原件.txt'), dropped = entry('未授权/拖放.txt')
  choose(openDirectory(), first.file)
  click('重拍/替换第 1 项：原件.txt')
  choose(screen.getByTestId('capture-retake-input'), replacement.file)
  fireEvent.drop(screen.getByTestId('capture-dropzone'), { dataTransfer: { files: [dropped.file] } })
  expect(screen.queryByText('目录/原件.txt')).toBeNull()
  click('确认录入清单')
  const files = submit.mock.calls[0]![0].managedFiles.map(item => item.file)
  expect(files[0]).toBe(replacement.file)
  expect(files[1]).toBe(dropped.file)
  expect(files.map(directoryPath)).toEqual([undefined, undefined])
  expect(replacement.readPath).not.toHaveBeenCalled()
  expect(dropped.readPath).not.toHaveBeenCalled()
})

test('invalid paths or mixed roots reject the full selection and preserve the existing draft', () => {
  const { changed, submit } = setup()
  const existing = entry('原目录/原件.txt')
  choose(openDirectory(), existing.file)
  for (const bad of ['另一个目录/文件.txt', '目录/../文件.txt', '目录/同名.TXT', '文件.txt']) {
    const a = entry('目录/同名.txt'), b = entry(bad)
    choose(openDirectory(), a.file, b.file)
    expect(screen.getByText(/未添加文件夹/)).toBeTruthy()
    expect(directoryPath(a.file)).toBeUndefined()
    expect(directoryPath(b.file)).toBeUndefined()
  }
  expect(changed).toHaveBeenCalledTimes(1)
  click('确认录入清单')
  const { managedFiles } = submit.mock.calls[0]![0]
  expect(managedFiles).toHaveLength(1)
  expect(managedFiles[0]!.file).toBe(existing.file)
})

test('cancelled, superseded, disabled and earlier-draft pickers cannot inspect a path or consume a fresh pick', () => {
  const { changed, update, cancel } = setup()
  const old = entry('旧目录/迟到.txt')
  const closed = openDirectory()
  fireEvent(closed, new Event('cancel'))
  choose(closed, old.file)
  const superseded = openDirectory()
  const pending = openDirectory()
  expect(pending).not.toBe(superseded)
  choose(superseded, old.file)
  click('取消')
  expect(cancel).toHaveBeenCalledTimes(1)
  choose(pending, old.file)
  const disabled = openDirectory()
  update('A', true)
  expect(directoryInput().disabled).toBe(true)
  update('A')
  choose(disabled, old.file)
  const draftA = openDirectory()
  update('B')
  const draftB = openDirectory()
  choose(draftA, old.file)
  expect(old.readPath).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
  choose(draftB, entry('新目录/新文件.txt').file)
  expect(changed).toHaveBeenCalledTimes(1)
  expect(screen.getByText('新目录/新文件.txt')).toBeTruthy()
})

test('directory files follow normal size decisions and external-only entries do not offer to save their paths', () => {
  const { submit } = setup({ promptBytes: 1, maxFileBytes: 3 })
  const confirm = entry('目录/确认.txt', 'ab'), large = entry('目录/过大.txt', 'abcd')
  choose(openDirectory(), confirm.file, large.file)
  expect(screen.getByRole('button', { name: '确认录入清单' }).matches(':disabled')).toBe(true)
  expect(screen.queryByText(/将随文件一同保存/)).toBeNull()
  click('仍托管上传')
  expect(screen.getByText('目录/确认.txt').parentElement?.textContent).toContain('将随文件一同保存')
  const card = screen.getByText('目录/过大.txt').closest('li')!
  fireEvent.click(within(card).getByRole('button', { name: '改为仅登记位置' }))
  expect(screen.queryByText('目录/过大.txt')).toBeNull()
  click('确认录入清单')
  const payload = submit.mock.calls[0]![0]
  expect(payload.managedFiles).toHaveLength(1)
  expect(payload.managedFiles[0]!.file).toBe(confirm.file)
  expect(payload.externalRefs.map(item => item.locator)).toEqual(['过大.txt'])
})
