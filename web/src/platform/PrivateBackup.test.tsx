// @vitest-environment jsdom
import { createRef, type ComponentProps } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { BackupReady } from '../../../contracts/recovery.ts'
import { PrivateBackup } from './PrivateBackup.tsx'

afterEach(cleanup)
const job: BackupReady = {
  jobId: crypto.randomUUID(), kind: 'backup', state: 'succeeded', stage: 'ready', bytes: 511,
  downloadReady: true, expiresAt: '2034-01-01T00:00:00.000Z', sha256: '1'.repeat(64),
}
function props(): ComponentProps<typeof PrivateBackup> {
  return {
    port: { create: async () => job, download: vi.fn() },
    transfers: { list: async () => ({ items: [], after: null }), resume: vi.fn() },
    offline: false, signal: new AbortController().signal, onPending: vi.fn(),
  }
}
const button = (name: string) => screen.getByRole('button', { name })

test('offline and unsynced copies remain separate from the server-only snapshot', async () => {
  const p = props()
  const list = vi.fn()
    .mockResolvedValueOnce({ items: [], after: { draftId: 'a', version: 1 } })
    .mockResolvedValueOnce({ items: [{ text: 'PRIVATE_DRAFT' }], after: null })
  const create = vi.fn()
  render(<PrivateBackup {...p} transfers={{ ...p.transfers, list }} port={{...p.port, create}} offline />)
  expect(await screen.findByText(/本机有待续传项/)).toBeTruthy()
  expect(screen.queryByText(/PRIVATE_DRAFT/)).toBeNull()
  expect(screen.getByText(/未加密/)).toBeTruthy()
  fireEvent.click(button('创建备份'))
  expect(create).not.toHaveBeenCalled()
  fireEvent.click(button('查看待续传'))
  expect(p.onPending).toHaveBeenCalledTimes(1)
})

test('counts local-only drafts separately from resumable and partially received versions across pages', async () => {
  const p = props()
  const list = vi.fn()
    .mockResolvedValueOnce({ local: 2, items: [], after: { draftId: 'a', version: 30 } })
    .mockResolvedValueOnce({ local: 1, items: [
      { text: 'PRIVATE_DRAFT' }, { received: true }, { damaged: true },
    ], after: null })
  render(<PrivateBackup {...p} transfers={{ ...p.transfers, list }} />)
  expect(await screen.findByText(/有 3 份草稿仅保存在本机/)).toBeTruthy()
  expect(screen.getByText(/1 个版本等待确认/)).toBeTruthy()
  expect(screen.getByText(/1 个版本已有来源回执/)).toBeTruthy()
  expect(screen.getByText(/1 个版本待核实/)).toBeTruthy()
  expect(screen.queryByText(/PRIVATE_DRAFT/)).toBeNull()
  expect(screen.queryByText('本机暂无待续传项。')).toBeNull()
  expect(list).toHaveBeenCalledTimes(2)
})

test('reports local-only drafts even when no transfer was started', async () => {
  const p = props()
  p.transfers.list = async () => ({ items: [], local: 1, after: null })
  render(<PrivateBackup {...p} />)
  await screen.findByText(/有 1 份草稿仅保存在本机/)
  expect(screen.queryByText(/本机暂无待续传项|本机有待续传项/)).toBeNull()
})

test('an incomplete scan never announces an empty or complete queue', async () => {
  const p = props()
  const list = vi.fn().mockResolvedValue({ items: [], local: 1, after: { draftId: 'a', version: 30 } })
  render(<PrivateBackup {...p} transfers={{ ...p.transfers, list }} />)
  await screen.findByText(/暂时无法核实/)
  expect(screen.queryByText(/本机暂无待续传项|草稿仅保存在本机/)).toBeNull()
})

test('cancel and immediately retry with the same key, ignore an old success after a switch', async () => {
  const p = props()
  const requests: { key: string, signal: AbortSignal, resolve: (value: BackupReady) => void }[] = []
  p.port.create = (key, signal) => new Promise(resolve => requests.push({ key, signal, resolve }))
  const view = render(<PrivateBackup {...p} />)
  await screen.findByText('本机暂无待续传项。')
  fireEvent.click(button('创建备份'))
  fireEvent.click(button('取消'))
  fireEvent.click(button('重试创建'))
  expect(requests).toHaveLength(2)
  expect(requests[1]!.key).toBe(requests[0]!.key)
  expect(requests[0]!.signal.aborted).toBe(true)
  await act(async () => requests[0]!.resolve(job))
  expect(screen.queryByText(job.sha256)).toBeNull()
  const other = props()
  view.rerender(<PrivateBackup {...other} />)
  expect(requests[1]!.signal.aborted).toBe(true)
  await act(async () => requests[1]!.resolve(job))
  expect(screen.queryByText(job.sha256)).toBeNull()
  expect(screen.queryByRole('button', { name: '下载备份' })).toBeNull()
})

test('a locked session cancels the download and hides all old receipts', async () => {
  const p = props()
  const life = new AbortController()
  const seen = createRef<{ signal: AbortSignal }>()
  p.port.download = (_, signal) => new Promise(resolve => {
    seen.current = { signal }
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
  render(<PrivateBackup {...p} signal={life.signal} />)
  await screen.findByText('本机暂无待续传项。')
  fireEvent.click(button('创建备份'))
  fireEvent.click(await screen.findByRole('button', { name: '下载备份' }))
  await act(async () => life.abort())
  expect(seen.current?.signal.aborted).toBe(true)
  expect(screen.queryByText(job.sha256)).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain('登录已失效')
})

test('leaving cancels work, returning rescans drafts and reconciles the same operation before download', async () => {
  const p = props()
  p.transfers.list = vi.fn()
    .mockResolvedValueOnce({ items: [], after: null })
    .mockResolvedValue({ items: [{ text: 'not for display' }], after: null })
  const calls: { key: string, signal: AbortSignal }[] = []
  p.port.create = async (key, signal) => {
    calls.push({ key, signal })
    if (calls.length === 1) await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }))
    return job
  }
  let download: AbortSignal | undefined
  p.port.download = async (_, signal) => {
    download = signal
    await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }))
  }
  const view = render(<PrivateBackup {...p} />)
  await screen.findByText(/本机暂无/)
  fireEvent.click(button('创建备份'))
  view.rerender(<PrivateBackup {...p} active={false} />)
  expect(calls[0]!.signal.aborted).toBe(true)
  view.rerender(<PrivateBackup {...p} />)
  await screen.findByText(/本机有待续传项/)
  expect(screen.queryByText(job.sha256)).toBeNull()
  fireEvent.click(button('重试创建'))
  fireEvent.click(await screen.findByRole('button', { name: '下载备份' }))
  expect(calls[1]!.key).toBe(calls[0]!.key)
  view.rerender(<PrivateBackup {...p} active={false} />)
  expect(download?.aborted).toBe(true)
  expect(screen.queryByText(job.sha256)).toBeNull()
  view.rerender(<PrivateBackup {...p} />)
  await screen.findByText(/本机有待续传项/)
  expect(screen.getByText(job.sha256)).toBeTruthy()
  expect(screen.queryByText(/已提交浏览器下载/)).toBeNull()
})

test.each(['NOT_FOUND', 'OPERATION_REUSED'])('a failed new request cannot relabel an older backup as current (%s)', async code => {
  const p = props()
  const replacement = { ...job, sha256: '2'.repeat(64), jobId: crypto.randomUUID() }
  const create = vi.fn<typeof p.port.create>()
    .mockResolvedValueOnce(job)
    .mockRejectedValueOnce(new Error('NETWORK_INTERRUPTED'))
    .mockRejectedValueOnce(new Error(code))
    .mockResolvedValueOnce(replacement)
  render(<PrivateBackup {...p} port={{ ...p.port, create }} />)
  fireEvent.click(button('创建备份'))
  await screen.findByText('备份已创建')
  fireEvent.click(button('创建备份'))
  fireEvent.click(await screen.findByRole('button', { name: '重试创建' }))
  await screen.findByRole('button', { name: '创建备份' })
  expect(screen.getByRole('alert')).toBeTruthy()
  expect(screen.queryByText('备份已创建')).toBeNull()
  expect(screen.getByText('上一次创建的备份')).toBeTruthy()
  expect(screen.getByText(job.sha256)).toBeTruthy()
  expect(create.mock.calls[1]![0]).toBe(create.mock.calls[2]![0])
  fireEvent.click(button('下载上一次的备份'))
  expect(p.port.download).toHaveBeenCalledWith(job, expect.any(AbortSignal))
  await screen.findByText(/已提交浏览器下载/)
  fireEvent.click(button('创建备份'))
  await screen.findByText('备份已创建')
  expect(create.mock.calls[3]![0]).not.toBe(create.mock.calls[2]![0])
  expect(screen.queryByText(job.sha256)).toBeNull()
  expect(screen.getByText(replacement.sha256)).toBeTruthy()
})
