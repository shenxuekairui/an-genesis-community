// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AttachmentDownload } from './AttachmentDownload.tsx'

const create = vi.fn(() => 'blob:synthetic')
const revoke = vi.fn()
const onLock = vi.fn()
const props = { fileId: 'synthetic', bytes: 3, sha256: 'a'.repeat(64), mediaType: 'text/html', position: 2, onLock }
const click = () => fireEvent.click(screen.getByRole('button', { name: '下载附件 2' }))
const blob = () => new Blob(['abc'], { type: 'application/octet-stream' })
const saved: string[] = []
beforeEach(() => {
  vi.stubGlobal('Blob', NodeBlob)
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = create
    static revokeObjectURL = revoke
  })
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    saved.push(this.download)
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  saved.length = 0
})

test('only a deliberate click saves an opaque file, with a generated name and no inline rendering', async () => {
  const load = vi.fn().mockResolvedValue(blob())
  const { unmount } = render(<AttachmentDownload {...props} load={load} />)
  expect(load).not.toHaveBeenCalled()
  await act(async () => { click() })
  expect(load).toHaveBeenCalledWith(props.fileId, 3, props.sha256, expect.any(AbortSignal))
  expect(saved).toEqual(['an-genesis-2-aaaaaaaaaaaa.bin'])
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByRole('img')).toBeNull()
  unmount()
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:synthetic')
})

test('cancellation, a different slot, a different login and closing discard late downloads', async () => {
  const pending: Array<(value: Blob) => void> = []
  const load = vi.fn(() => new Promise<Blob>(resolve => pending.push(resolve)))
  const view = render(<AttachmentDownload {...props} load={load} />)
  click()
  fireEvent.click(screen.getByRole('button', { name: '取消下载附件 2' }))
  click()
  view.rerender(<AttachmentDownload {...props} fileId="other" load={load} />)
  click()
  view.rerender(<AttachmentDownload {...props} fileId="other" load={() => load()} />)
  click()
  view.unmount()
  expect(pending).toHaveLength(4)
  await act(async () => { for (const resolve of pending) resolve(blob()) })
  expect(create).not.toHaveBeenCalled()
  expect(saved).toEqual([])
})

test('invalid transfers never start a download, retry remains possible until expiry', async () => {
  const load = vi.fn().mockRejectedValueOnce({ code: 'INVALID_RESPONSE' })
    .mockResolvedValueOnce(new Blob(['ab'], { type: 'application/octet-stream' }))
    .mockResolvedValueOnce(new Blob(['abc'], { type: 'text/html' }))
    .mockRejectedValueOnce({ code: 'SESSION_EXPIRED' })
  render(<AttachmentDownload {...props} load={load} />)
  for (let i = 0; i < 3; i++) {
    await act(async () => { click() })
    expect(screen.getByRole('alert').textContent).toContain('无法下载')
  }
  await act(async () => { click() })
  expect(onLock).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('button')).toBeNull()
  expect(create).not.toHaveBeenCalled()
  expect(saved).toEqual([])
})
