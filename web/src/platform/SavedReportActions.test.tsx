// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { SavedReport } from '../../../contracts/report-history.ts'
import { SavedReports } from './SavedReports.tsx'
import { SavedReportActions, SnapshotActions } from './SavedReportActions.tsx'
import type { ReportHistoryClient } from './report-history-client.ts'
import { SessionRequestError } from './request-error.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const click = (name: string) => fireEvent.click(button(name))
const download = () => act(async () => { click('下载 PDF') })
const pdf = () => new Blob(['%PDF-1.7\n% Synthetic client response\n%%EOF\n'], { type: 'application/pdf' })

function setup() {
  const owner = new AbortController()
  const report: SavedReport = {
    reportId: crypto.randomUUID(), version: 3, restores: null, body: '已保存正文',
    snapshot: {
      title: '实验简报', version: 3, selection: '手选 1 条记录', asOf: '2026-12-27T12:00:00.000Z',
      citations: [{ code: 'R-1', label: '实验', version: 2 }], comparisons: [],
      statements: [{ kind: 'executed', text: '已结束', refs: ['R-1'] }],
    },
  }
  const older = { ...report, version: 2, body: '旧版正文', snapshot: { ...report.snapshot, version: 2 } }
  const downloadPdf = vi.fn<(report: SavedReport, signal: AbortSignal) => Promise<Blob>>()
  const read = vi.fn<ReportHistoryClient['read']>().mockResolvedValue(older)
  const client = { downloadPdf, read } as unknown as ReportHistoryClient
  const props = { report, signal: owner.signal, busy: false, offline: false, client }
  const create = vi.fn((_blob: Blob) => 'blob:synthetic')
  const revoke = vi.fn(), issued = vi.fn()
  vi.useFakeTimers()
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: create, revokeObjectURL: revoke }))
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function(this: HTMLAnchorElement) {
    issued(this.download, this.getAttribute('href'))
  })
  return { props, owner, older, downloadPdf, read, create, revoke, issued }
}

test('only the open saved revision is passed to the client, including when looking back with an unsaved draft', async () => {
  const { props, older, downloadPdf, read, create, revoke, issued } = setup()
  const latestFile = pdf(), priorFile = pdf()
  downloadPdf.mockResolvedValueOnce(latestFile).mockResolvedValueOnce(priorFile)
  render(<SavedReports client={props.client} signal={props.signal} initial={props.report} initialDraft="未保存的草稿"
    active offline={false} onClose={vi.fn()} onDirtyChange={vi.fn()} />)
  expect(downloadPdf).not.toHaveBeenCalled()
  expect(screen.queryByText(/不直接下载 PDF/)).toBeNull()
  await download()
  expect(downloadPdf.mock.calls[0]![0]).toBe(props.report)
  expect(create.mock.calls[0]![0]).toBe(latestFile)
  await act(async () => { click('查看此版') })
  expect(read).toHaveBeenCalledWith(props.report.reportId, 2, expect.anything())
  await download()
  expect(downloadPdf.mock.calls[1]![0]).toBe(older)
  expect(create.mock.calls[1]![0]).toBe(priorFile)
  expect(issued.mock.calls).toEqual([
    ['an-genesis-report-v3.pdf', 'blob:synthetic'], ['an-genesis-report-v2.pdf', 'blob:synthetic'],
  ])
  vi.advanceTimersByTime(1000)
  expect(revoke).toHaveBeenCalledTimes(2)
  click('返回最新版')
  expect(screen.getByDisplayValue('未保存的草稿')).toBeTruthy()
})

test('plain previews retain local printing only and missing PDF support explains alternatives', () => {
  const { props } = setup()
  const page = render(<SnapshotActions signal={props.signal} busy={false} snapshot={props.report.snapshot} download={vi.fn()} />)
  expect(screen.queryByRole('button', { name: '下载 PDF' })).toBeNull()
  expect(screen.getByText(/不直接下载 PDF/)).toBeTruthy()
  page.rerender(<SavedReportActions {...props} client={{}} />)
  expect(button('下载 PDF').disabled).toBe(true)
  expect(screen.getByText(/未启用 PDF 下载/).textContent).toContain('下载 HTML')
  expect(button('系统打印或另存为 PDF').disabled).toBe(false)
})

test.each(['offline', 'busy', 'version', 'account', 'abort', 'unmount'])('late PDF delivery is ignored on %s', async why => {
  const { props, owner, older, downloadPdf, create, issued } = setup()
  let finish!: (value: Blob) => void
  downloadPdf.mockImplementationOnce(() => new Promise<Blob>(resolve => { finish = resolve }))
  const page = render(<SavedReportActions {...props} />)
  click('下载 PDF')
  expect(button('下载 PDF').disabled).toBe(true)
  click('下载 PDF')
  expect(downloadPdf).toHaveBeenCalledOnce()
  if (why === 'offline') {
    page.rerender(<SavedReportActions {...props} offline />)
    expect(button('下载 PDF').disabled).toBe(true)
    expect(button('下载 HTML').disabled).toBe(false)
    expect(button('系统打印或另存为 PDF').disabled).toBe(false)
  }
  if (why === 'busy') page.rerender(<SavedReportActions {...props} busy />)
  if (why === 'version') page.rerender(<SavedReportActions {...props} report={older} />)
  if (why === 'account') page.rerender(<SavedReportActions {...props} client={{ downloadPdf: vi.fn() }} />)
  if (why === 'abort') act(() => owner.abort())
  if (why === 'unmount') page.unmount()
  expect(downloadPdf.mock.calls[0]![1].aborted).toBe(true)
  await act(async () => finish(pdf()))
  expect(create).not.toHaveBeenCalled()
  expect(issued).not.toHaveBeenCalled()
})

test('a cancelled request cannot replace the result or clear the busy state of its retry', async () => {
  const { props, downloadPdf, create, issued } = setup()
  let late!: (value: Blob) => void, finish!: (value: Blob) => void
  downloadPdf.mockImplementationOnce(() => new Promise<Blob>(resolve => { late = resolve }))
    .mockImplementationOnce(() => new Promise<Blob>(resolve => { finish = resolve }))
  render(<SavedReportActions {...props} />)
  click('下载 PDF')
  click('取消 PDF 下载')
  expect(downloadPdf.mock.calls[0]![1].aborted).toBe(true)
  click('下载 PDF')
  await act(async () => late(pdf()))
  expect(create).not.toHaveBeenCalled()
  expect(button('下载 PDF').disabled).toBe(true)
  const file = pdf()
  await act(async () => finish(file))
  expect(create.mock.calls[0]![0]).toBe(file)
  expect(issued).toHaveBeenCalledOnce()
})

test.each([413, 503])('failure %i preserves local alternatives without downloading an error response', async status => {
  const { props, downloadPdf, create, issued } = setup()
  downloadPdf.mockRejectedValueOnce(new SessionRequestError(status === 503 ? 'TEMPORARY_FAILURE' : 'FILE_TOO_LARGE',
    status, status === 503, { detail: '内部错误内容' })).mockResolvedValueOnce(pdf())
  render(<SavedReportActions {...props} />)
  await download()
  const alert = screen.getByRole('alert').textContent
  expect(alert).toContain('系统打印')
  expect(alert).toContain('下载 HTML')
  expect(alert).not.toContain('内部错误内容')
  expect(create).not.toHaveBeenCalled()
  expect(button('下载 HTML').disabled).toBe(false)
  await download()
  expect(issued).toHaveBeenCalledOnce()
  expect(screen.queryByRole('alert')).toBeNull()
})
