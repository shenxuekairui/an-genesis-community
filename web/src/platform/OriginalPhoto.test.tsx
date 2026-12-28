// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer'
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { OriginalPhoto } from './OriginalPhoto.tsx'

const props = {
  position: 2, fileId: '00000000-0000-4000-8000-000000000041', name: '合成原件.png',
  sha256: 'a'.repeat(64), mediaType: 'image/png',
}
const png = Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
const original = () => new Blob([png], { type: 'application/octet-stream' })
const create = vi.fn((_blob: Blob) => 'blob:synthetic')
const revoke = vi.fn()
const onLock = vi.fn()
const open = () => fireEvent.click(screen.getByRole('button', { name: '查看原图' }))

beforeEach(() => {
  vi.stubGlobal('Blob', NodeBlob)
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = create
    static revokeObjectURL = revoke
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

test('loads only on demand and releases the original on close, replacement and unmount', async () => {
  const load = vi.fn().mockResolvedValue(original())
  const view = (fileId: string) => <StrictMode><OriginalPhoto {...props}
    fileId={fileId} bytes={png.length} load={load} onLock={onLock} /></StrictMode>
  const { rerender, unmount } = render(view(props.fileId))
  expect(load).not.toHaveBeenCalled()
  open()
  const photo = await screen.findByRole('img', { name: props.name })
  expect(photo.getAttribute('src')).toBe('blob:synthetic')
  expect(load).toHaveBeenCalledWith(props.fileId, png.length, props.sha256, expect.any(AbortSignal))
  expect(create.mock.calls[0]![0].type).toBe('image/png')
  expect(new Uint8Array(await create.mock.calls[0]![0].arrayBuffer())).toEqual(png)
  fireEvent.click(screen.getByRole('button', { name: '关闭原图' }))
  expect(revoke).toHaveBeenCalledWith('blob:synthetic')
  expect(screen.queryByRole('img')).toBeNull()
  open()
  await screen.findByRole('img')
  rerender(view('00000000-0000-4000-8000-000000000042'))
  expect(screen.queryByRole('img')).toBeNull()
  expect(revoke).toHaveBeenCalledTimes(2)
  open()
  await screen.findByRole('img')
  unmount()
  expect(revoke).toHaveBeenCalledTimes(3)
})

test('SVG and arbitrary media are never requested, even under a PNG filename', () => {
  const load = vi.fn()
  for (const mediaType of ['image/svg+xml', 'text/html', 'image/gif', 'image/png;charset=utf-8']) {
    const view = render(<OriginalPhoto {...props} bytes={png.length} mediaType={mediaType}
      load={load} onLock={onLock} />)
    expect(screen.queryByRole('button')).toBeNull()
    view.unmount()
  }
  expect(load).not.toHaveBeenCalled()
})

test('denied access, wrong size, unexpected type and forged signatures never yield a URL', async () => {
  const load = vi.fn()
    .mockRejectedValueOnce({ status: 403, code: 'FORBIDDEN', message: 'secret detail' })
    .mockResolvedValueOnce(new Blob([png, 'x'], { type: 'application/octet-stream' }))
    .mockResolvedValueOnce(new Blob([png], { type: 'text/html' }))
    .mockResolvedValueOnce(new Blob(['<svg/>'.padEnd(png.length)], { type: 'application/octet-stream' }))
    .mockResolvedValueOnce(new Blob([Uint8Array.of(255, 216, 255), png.slice(3)], { type: 'application/octet-stream' }))
  render(<OriginalPhoto {...props} bytes={png.length} load={load} onLock={onLock} />)
  for (let i = 0; i < 5; i++) {
    open()
    expect((await screen.findByRole('alert')).textContent).not.toContain('secret detail')
    expect(screen.queryByRole('img')).toBeNull()
    const save = screen.queryByRole('button', { name: '下载附件 2' })
    if (i < 3) expect(save).toBeNull()
    else expect(save).not.toBeNull()
  }
  expect(load).toHaveBeenCalledTimes(5)
  expect(create).not.toHaveBeenCalled()
  expect(onLock).not.toHaveBeenCalled()
})

test.each(['STALE_SESSION', 'SESSION_EXPIRED'])('locks on %s without exposing the payload', async code => {
  const load = vi.fn().mockRejectedValue({ code, message: 'secret detail' })
  render(<OriginalPhoto {...props} bytes={png.length} load={load} onLock={onLock} />)
  open()
  expect((await screen.findByRole('alert')).textContent).toContain('登录已失效')
  expect(onLock).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('button')).toBeNull()
  expect(create).not.toHaveBeenCalled()
})

test('late bytes after cancellation and old login failures cannot affect the next binding', async () => {
  let finish!: (value: Blob) => void
  let fail!: (error: unknown) => void
  const load = vi.fn()
    .mockReturnValueOnce(new Promise<Blob>(resolve => { finish = resolve }))
    .mockReturnValueOnce(new Promise<Blob>((_, reject) => { fail = reject }))
  const { rerender } = render(<OriginalPhoto {...props} bytes={png.length} load={load} onLock={onLock} />)
  open()
  fireEvent.click(screen.getByRole('button', { name: '取消加载' }))
  expect(load.mock.calls[0]![3].aborted).toBe(true)
  open()
  await act(async () => finish(original()))
  expect(create).not.toHaveBeenCalled()
  rerender(<OriginalPhoto {...props} bytes={png.length} load={async () => original()} onLock={onLock} />)
  expect(load.mock.calls[1]![3].aborted).toBe(true)
  open()
  await screen.findByRole('img')
  await act(async () => fail({ code: 'STALE_SESSION' }))
  expect(screen.getByRole('img')).toBeTruthy()
  expect(onLock).not.toHaveBeenCalled()
})

test.each([
  ['image/jpeg', [255, 216, 255, 224]],
  ['image/webp', [82, 73, 70, 70, 8, 0, 0, 0, 87, 69, 66, 80, 86, 80, 56, 88]],
] as const)('%s with a matching signature but failed decoding revokes its URL', async (mediaType, header) => {
  const load = async () => new Blob([Uint8Array.from(header)], { type: 'application/octet-stream' })
  render(<OriginalPhoto {...props} bytes={header.length} mediaType={mediaType} load={load} onLock={onLock} />)
  open()
  fireEvent.error(await screen.findByRole('img'))
  expect(create.mock.calls[0]![0].type).toBe(mediaType)
  expect(revoke).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('img')).toBeNull()
  expect(screen.getByRole('alert')).toBeTruthy()
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.getByRole('button', { name: '下载附件 2' })).toBeTruthy()
})

test('a failed preview offers a new authenticated, verified download, never the old bytes', async () => {
  const load = vi.fn()
    .mockResolvedValueOnce(new Blob(['x'.repeat(png.length)], { type: 'application/octet-stream' }))
    .mockRejectedValueOnce({ code: 'INVALID_RESPONSE' })
    .mockRejectedValueOnce({ code: 'SESSION_EXPIRED' })
  render(<OriginalPhoto {...props} bytes={png.length} load={load} onLock={onLock} />)
  open()
  const save = await screen.findByRole('button', { name: '下载附件 2' })
  expect(load).toHaveBeenCalledOnce()
  await act(async () => { fireEvent.click(save) })
  expect(load).toHaveBeenNthCalledWith(2, props.fileId, png.length, props.sha256, expect.any(AbortSignal))
  expect(screen.getByText(/无法下载这份附件/)).toBeTruthy()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '下载附件 2' })) })
  expect(onLock).toHaveBeenCalledOnce()
  expect(screen.queryByRole('button')).toBeNull()
  expect(create).not.toHaveBeenCalled()
})

test('offers only the verified and decoded original, with a safe suggested name, until closed', async () => {
  const load = vi.fn().mockResolvedValue(original())
  render(<OriginalPhoto {...props} name="../not-an-extension.exe" bytes={png.length} load={load} onLock={onLock} />)
  open()
  const img = await screen.findByRole('img')
  expect(screen.queryByRole('link')).toBeNull()
  fireEvent.load(img)
  expect(screen.queryByRole('button', { name: '下载附件 2' })).toBeNull()
  const link = screen.getByRole('link', { name: '下载原图' })
  expect(link.getAttribute('download')).toBe('an-genesis-aaaaaaaaaaaa.png')
  expect(link.getAttribute('href')).toBe(img.getAttribute('src'))
  fireEvent.click(screen.getByRole('button', { name: '关闭原图' }))
  expect(screen.queryByRole('link')).toBeNull()
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:synthetic')
  expect(load).toHaveBeenCalledOnce()
})
