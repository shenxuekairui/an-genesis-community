// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { ReportEdit, ReportPage, ReportRestore, SavedReport } from '../../../contracts/report-history.ts'
import type { ReportHistoryClient } from './report-history-client.ts'
import { SessionRequestError } from './request-error.ts'
import { SavedReports } from './SavedReports.tsx'

vi.mock('./SavedReportActions.tsx', () => ({
  SavedReportActions: ({ report, busy }: { report: SavedReport, busy: boolean }) =>
    <button disabled={busy} data-testid="export">{report.version}/{report.body}</button>,
}))
vi.mock('./ReportEvidence.tsx', () => ({
  ReportEvidence: ({ code, report, onClose }: { code: string, report: SavedReport, onClose: () => void }) =>
    <button onClick={onClose} data-testid="evidence">{report.reportId}/{report.version}/{code}</button>,
}))

afterEach(cleanup)

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const draft = () => screen.getByLabelText('正文草稿') as HTMLTextAreaElement
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const click = (name: string) => fireEvent.click(button(name))
const noWrite = (code: string, status: number) => new SessionRequestError(code, status, false, undefined, 0, false)

function saved(reportId: string, version: number, body: string, restores: number | null = null): SavedReport {
  return { reportId, version, body, restores, snapshot: {
    title: '实验简报', version, selection: '手选 1 条记录', asOf: '2026-12-27T12:00:00.000Z',
    citations: [
      { code: 'R-1', label: '实验', version: 3 }, { code: 'M-1', label: '测量', version: 1 },
      { code: 'A-1', label: '分析', version: 4, analysisVersion: 2 },
    ],
    comparisons: [],
    statements: [{ kind: 'executed', text: '已完成', refs: ['R-1', 'M-1', 'A-1'] }],
  } }
}

function setup() {
  const id = crypto.randomUUID()
  const initial = saved(id, 1, '')
  const owner = new AbortController()
  const save = vi.fn<(signal: AbortSignal) => Promise<SavedReport>>()
  const command = { confirmed: false, save }
  const read = vi.fn<(id: string, version: number | undefined, signal: AbortSignal) => Promise<SavedReport>>()
  const list = vi.fn<(after: string | null, signal: AbortSignal) => Promise<ReportPage>>()
    .mockResolvedValue({ items: [], next: null })
  const prepareEdit = vi.fn((_id: string, _edit: ReportEdit) => command)
  const prepareRestore = vi.fn((_id: string, _restore: ReportRestore) => command)
  const client = { list, read, prepareEdit, prepareRestore } as unknown as ReportHistoryClient
  const props = { client, active: true, signal: owner.signal, offline: false, onDirtyChange: vi.fn(), onClose: vi.fn() }
  return { id, initial, owner, props, command, save, list, read, prepareEdit, prepareRestore }
}

test('opens a current head from a later list page and resolves each citation only on request', async () => {
  const { props, id, list, read, initial } = setup()
  const after = crypto.randomUUID()
  const item = { reportId: id, version: 2, title: initial.snapshot.title, asOf: initial.snapshot.asOf }
  list.mockResolvedValueOnce({ items: [{ ...item, reportId: after }], next: after })
    .mockResolvedValue({ items: [item], next: null })
  read.mockResolvedValueOnce(saved(id, 3, '最新正文'))
  render(<SavedReports {...props} />)
  await screen.findByText(after)
  click('下一页')
  fireEvent.click(await screen.findByText(id))
  await screen.findByDisplayValue('最新正文')
  expect(read).toHaveBeenCalledWith(id, undefined, expect.anything())
  expect(screen.getByTestId('export').textContent).toBe('3/最新正文')
  for (const code of ['R-1', 'M-1', 'A-1']) {
    change('切换来源', code)
    expect(screen.queryByTestId('evidence')).toBeNull()
    click('打开此版依据')
    expect(screen.getByTestId('evidence').textContent).toBe(id + '/3/' + code)
    fireEvent.click(screen.getByTestId('evidence'))
  }
  click('返回简报列表')
  await screen.findByText(id)
  expect(list.mock.calls.map(([cursor]) => cursor)).toEqual([null, after, after])
})

test('initial prose is a dirty draft only, kept offline and across navigation until saved or explicitly discarded', async () => {
  const { props, initial, list, save, prepareEdit, id } = setup()
  const seed = { ...props, initial, initialDraft: '未保存的说明' }
  const page = render(<SavedReports {...seed} />)
  expect(list).not.toHaveBeenCalled()
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(true)
  expect(screen.getByTestId('export').textContent).toBe('1/')
  click('关闭已保存简报')
  click('保留草稿')
  expect(props.onClose).not.toHaveBeenCalled()
  page.rerender(<SavedReports {...seed} active={false} />)
  expect(screen.queryByDisplayValue(seed.initialDraft)).toBeNull()
  page.rerender(<SavedReports {...seed} offline />)
  expect(draft().value).toBe(seed.initialDraft)
  expect(screen.queryByRole('button', { name: '保存简报版本' })).toBeNull()
  expect(screen.queryByRole('button', { name: '打开此版依据' })).toBeNull()
  change('正文草稿', '保留 R-1')
  page.rerender(<SavedReports {...seed} />)
  save.mockResolvedValueOnce(saved(id, 2, '保留 R-1'))
  click('保存简报版本')
  await screen.findByText('已保存第 2 版')
  expect(prepareEdit).toHaveBeenCalledWith(id, { baseVersion: 1, body: '保留 R-1' })
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(false)
  expect(screen.getByTestId('export').textContent).toBe('2/保留 R-1')
  change('正文草稿', '')
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  expect(event.defaultPrevented).toBe(true)
  click('返回简报列表')
  click('确认放弃')
  await screen.findByText('本页暂无已保存的简报。')
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(false)
  click('关闭已保存简报')
  expect(props.onClose).toHaveBeenCalledOnce()
})

test('old versions are read only, cannot replace a draft, and restore appends only after confirmation', async () => {
  const { props, id, read, save, prepareRestore } = setup()
  read.mockResolvedValue(saved(id, 2, '历史说明'))
  save.mockResolvedValue(saved(id, 4, '历史说明', 2))
  render(<SavedReports {...props} initial={saved(id, 3, '新版说明')} />)
  change('正文草稿', '未完成')
  click('查看此版')
  await screen.findByText('历史说明')
  expect(read).toHaveBeenCalledWith(id, 2, expect.anything())
  expect(screen.queryByLabelText('正文草稿')).toBeNull()
  expect(button('恢复此版').disabled).toBe(true)
  expect(screen.getByTestId('export').textContent).toBe('2/历史说明')
  click('打开此版依据')
  expect(screen.getByTestId('evidence').textContent).toBe(id + '/2/R-1')
  fireEvent.click(screen.getByTestId('evidence'))
  click('返回最新版')
  expect(draft().value).toBe('未完成')
  change('正文草稿', '新版说明')
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(false)
  click('查看此版')
  await screen.findByText('历史说明')
  click('恢复此版')
  click('取消恢复')
  expect(prepareRestore).not.toHaveBeenCalled()
  click('恢复此版')
  click('确认恢复')
  await screen.findByText('已保存第 4 版')
  expect(prepareRestore).toHaveBeenCalledWith(id, { baseVersion: 3, fromVersion: 2 })
  expect(draft().value).toBe('历史说明')
  expect(screen.getByText(/恢复自第 2 版/)).toBeTruthy()
})

test('a conflict preserves prose for comparison and requires an explicit choice of the new base', async () => {
  const { props, initial, id, prepareEdit, save, read } = setup()
  save.mockRejectedValueOnce(noWrite('VERSION_CONFLICT', 409)).mockResolvedValueOnce(saved(id, 3, '本地草稿'))
  read.mockResolvedValueOnce(saved(id, 2, '另一端保存的正文'))
  render(<SavedReports {...props} initial={initial} initialDraft="本地草稿" />)
  click('保存简报版本')
  await screen.findByText(/简报已有更新/)
  click('读取最新版')
  await screen.findByText('另一端保存的正文')
  expect(draft().value).toBe('本地草稿')
  expect(screen.queryByRole('button', { name: '保存简报版本' })).toBeNull()
  click('在第 2 版上继续编辑')
  expect(screen.getByTestId('export').textContent).toBe('2/另一端保存的正文')
  click('保存简报版本')
  await screen.findByText('已保存第 3 版')
  expect(prepareEdit.mock.calls.map(([, input]) => input)).toEqual([
    { baseVersion: 1, body: '本地草稿' }, { baseVersion: 2, body: '本地草稿' },
  ])
})

test('lost reply, rejected retry and confirmed readback failure retain the same prepared operation', async () => {
  const { props, initial, id, save, command, prepareEdit } = setup()
  save.mockRejectedValueOnce(new Error('private')).mockRejectedValueOnce(noWrite('FORBIDDEN', 403))
    .mockImplementationOnce(async () => { command.confirmed = true; throw new Error('private') })
    .mockResolvedValueOnce(saved(id, 2, '待核对'))
  const seed = { ...props, initial, initialDraft: '待核对' }
  const page = render(<SavedReports {...seed} />)
  click('保存简报版本')
  await screen.findByText('重试原提交')
  expect(button('关闭已保存简报').disabled).toBe(true)
  expect(draft().disabled).toBe(true)
  page.rerender(<SavedReports {...seed} offline />)
  expect(button('重试原提交').disabled).toBe(true)
  page.rerender(<SavedReports {...seed} />)
  click('重试原提交')
  await waitFor(() => expect(button('重试原提交').disabled).toBe(false))
  click('重试原提交')
  await screen.findByText('重读已保存版本')
  expect(document.body.textContent).not.toContain('private')
  click('重读已保存版本')
  await screen.findByText('已保存第 2 版')
  expect(prepareEdit).toHaveBeenCalledOnce()
  expect(save).toHaveBeenCalledTimes(4)
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(false)
})

test('switching sessions drops even a retained seed and ignores the previous save response', async () => {
  const { props, id, initial, save } = setup()
  let done!: (value: SavedReport) => void
  save.mockImplementationOnce(() => new Promise<SavedReport>(resolve => { done = resolve }))
  const seed = { ...props, initial, initialDraft: '甲的草稿' }
  const page = render(<SavedReports {...seed} />)
  click('保存简报版本')
  page.rerender(<SavedReports {...seed} active={false} />)
  expect(save.mock.calls[0]![0].aborted).toBe(false)
  const next = setup()
  page.rerender(<SavedReports {...seed} {...next.props} />)
  expect(save.mock.calls[0]![0].aborted).toBe(true)
  await act(async () => done(saved(id, 2, '甲的草稿')))
  await screen.findByText('本页暂无已保存的简报。')
  expect(document.body.textContent).not.toContain(id)
  expect(screen.queryByDisplayValue('甲的草稿')).toBeNull()
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(false)
  act(() => next.owner.abort())
  expect(screen.getByRole('alert').textContent).toContain('重新登录')
})

test('an interrupted old-version read or mismatched response cannot replace the displayed version', async () => {
  const { props, id, read } = setup()
  let done!: (report: SavedReport) => void
  read.mockImplementationOnce(() => new Promise<SavedReport>(resolve => { done = resolve }))
    .mockResolvedValueOnce(saved(crypto.randomUUID(), 1, '错误的简报'))
  const seed = { ...props, initial: saved(id, 2, '正在编辑'), initialDraft: '仍需保留' }
  const page = render(<SavedReports {...seed} />)
  click('查看此版')
  page.rerender(<SavedReports {...seed} offline />)
  expect(read.mock.calls[0]![2].aborted).toBe(true)
  page.rerender(<SavedReports {...seed} />)
  await act(async () => done(saved(id, 1, '')))
  expect(draft().value).toBe(seed.initialDraft)
  click('查看此版')
  await screen.findByRole('alert')
  expect(document.body.textContent).not.toContain('错误的简报')
  expect(draft().value).toBe(seed.initialDraft)
})
