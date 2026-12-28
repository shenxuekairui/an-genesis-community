// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { Folder } from '../../../contracts/catalog.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import { describeSelection, type ReportSnapshot, type ReportSourceKind } from '../../../contracts/report.ts'
import type { CatalogSearchPageResult } from '../features/catalog/index.ts'
import { ReportDesk } from './ReportDesk.tsx'
import type { ReportScopePort } from './ReportScope.tsx'

afterEach(cleanup)
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const input = (name: string) => screen.getByLabelText<HTMLInputElement>(name)
const change = (name: string, value: string) => fireEvent.change(input(name), { target: { value } })
const day = '2026-01-03'
const modifiedAt = day + 'T16:00:00.000Z'

function record(body: string, localDate: string | null = day): RecordDetail {
  return {
    recordId: crypto.randomUUID(), revisionId: crypto.randomUUID(), version: 2, kind: 'note',
    body, execution: 'draft', filing: 'unfiled', sections: {}, createdAt: modifiedAt, modifiedAt,
    occurred: { localDate, precision: localDate === null ? 'unknown' : 'day' },
    mergedInto: null, mergedIds: [], events: [], relatedIds: [], sourceRefs: [],
  }
}

function page(rows: RecordDetail[], nextCursor: string | null = null, totalMatched = rows.length): CatalogSearchPageResult {
  return {
    items: rows.map(row => ({ kind: row.kind, id: row.recordId, label: '检索标题', matchKind: 'date' as const,
      version: row.version, updatedAt: row.modifiedAt, occurred: row.occurred })),
    nextCursor, asOf: modifiedAt, distinctRunCount: 0, totalMatched,
  }
}

function setup(rows: RecordDetail[], manual = record('手选记录')) {
  const project: Folder = { id: crypto.randomUUID(), label: '苹果酸', kind: 'project', version: 2,
    recordIds: rows.map(row => row.recordId), removed: false }
  const listFolders = vi.fn<ReportScopePort['listFolders']>().mockResolvedValue([
    project, { ...project, id: crypto.randomUUID(), label: '已删除课题', removed: true },
    { ...project, id: crypto.randomUUID(), kind: 'folder' }, { ...project, id: crypto.randomUUID(), kind: 'tag' },
  ])
  const search = vi.fn<ReportScopePort['search']>().mockImplementation(async ({ cursor, limit = 20 }) => {
    const start = Number(cursor ?? 0), next = start + limit
    return page(rows.slice(start, next), next < rows.length ? String(next) : null, rows.length)
  })
  const readRecord = vi.fn<ReportScopePort['readRecord']>().mockImplementation(async id =>
    rows.find(row => row.recordId === id)!)
  const picker = { list: vi.fn(async () => ({ items: [{ id: manual.recordId, version: manual.version,
    kind: manual.kind, body: manual.body, modifiedAt: manual.modifiedAt, merged: false }], nextCursor: null })) }
  const preview = vi.fn<(ids: string[], signal: AbortSignal, sourceKind?: ReportSourceKind) => Promise<ReportSnapshot>>()
    .mockImplementation(async (ids, _signal, sourceKind): Promise<ReportSnapshot> => ({
      ...(sourceKind && { sourceKind }),
      title: '范围简报', version: 1, selection: describeSelection(ids.length, sourceKind), asOf: modifiedAt,
      citations: ids.map((_, i) => ({ code: 'R-' + (i + 1), version: 2, label: '笔记' })),
      statements: [{ kind: 'executed', text: '核对记录', refs: ids.map((_, i) => 'R-' + (i + 1)) }], comparisons: [],
    }))
  const owner = new AbortController()
  const props = { picker, catalog: { search, listFolders, readRecord }, preview, signal: owner.signal,
    active: true, offline: false, onDirtyChange: vi.fn() }
  return { props, project, search, readRecord, preview }
}

async function open() {
  click('按日期或课题选择')
  await screen.findByRole('option', { name: '苹果酸' })
  await waitFor(() => expect(input('开始日期').disabled).toBe(false))
}
async function inspect() {
  click('预览范围')
  await waitFor(() => expect(button('全选全部结果').disabled).toBe(false))
}

test('intersects exact project and inclusive occurrence dates, excluding entry-time and later return hits', async () => {
  const other = record('次日才回传', '2026-01-01')
  other.events.push({ id: crypto.randomUUID(), kind: 'return', body: '补测', occurred: { localDate: day, precision: 'day' },
    recordedAt: modifiedAt })
  const unknown = record('仅录入日符合', null)
  const start = record('起始实验', '2026-01-02'), end = record('结束实验')
  const merged = { ...record('已并入'), mergedInto: start.recordId }
  const { props, project, readRecord, search, preview } = setup([other, unknown, start, end, merged])
  render(<ReportDesk {...props} />)
  expect(props.catalog.listFolders).not.toHaveBeenCalled()
  await open()
  expect(screen.getAllByRole('option')).toHaveLength(2)
  expect(button('预览范围').disabled).toBe(true)
  change('课题', project.id)
  change('开始日期', '2026-01-04')
  change('结束日期', day)
  expect(button('预览范围').disabled).toBe(true)
  expect(search).not.toHaveBeenCalled()
  change('开始日期', '2026-01-02')
  await inspect()
  expect(search.mock.calls[0]![0]).toMatchObject({
    mode: 'literal', query: '', filters: { folderId: project.id, dateFrom: '2026-01-02', dateTo: day },
  })
  expect(readRecord.mock.calls.map(([id]) => id)).toEqual([start.recordId, end.recordId, merged.recordId])
  expect(screen.queryByText(other.body)).toBeNull()
  expect(screen.queryByText(unknown.body)).toBeNull()
  expect(screen.getByLabelText<HTMLInputElement>(/已并入/).disabled).toBe(true)
  expect(screen.getByLabelText(/起始实验.*发生于 2026-01-02/)).toBeTruthy()
  click('全选本页')
  await waitFor(() => expect(button('生成简报预览').disabled).toBe(false))
  click('生成简报预览')
  await screen.findByText('范围简报')
  expect(preview.mock.calls[0]![0]).toEqual([start.recordId, end.recordId])
  expect(preview).toHaveBeenCalledWith([start.recordId, end.recordId], expect.anything(), 'date-project')
})

test('project-only search reads an undated version even without a versioned hit and preserves manual order', async () => {
  const manual = record('手选记录'), extra = record('课题无日期', null)
  const { props, project, search, readRecord, preview } = setup([extra, manual], manual)
  search.mockResolvedValueOnce({ ...page([extra, manual]), items: [
    { id: extra.recordId, kind: 'note', matchKind: 'tag_or_folder', label: '只有目录标题' },
    ...page([manual]).items,
  ] })
  render(<ReportDesk {...props} />)
  fireEvent.click(await screen.findByLabelText(/手选记录/))
  await open()
  change('课题', project.id)
  await inspect()
  expect(readRecord.mock.calls[0]![0]).toBe(extra.recordId)
  expect(screen.getByLabelText(/课题无日期.*第 2 版.*发生日期待补/)).toBeTruthy()
  click('全选全部结果')
  await screen.findByText('已选 2 / 100 条')
  click('返回手选')
  await waitFor(() => expect(button('生成简报预览').disabled).toBe(false))
  click('生成简报预览')
  await screen.findByText('范围简报')
  expect(preview.mock.calls[0]![0]).toEqual([manual.recordId, extra.recordId])
  expect(preview.mock.calls[0]).toHaveLength(2)
})

test('课题同数换员不能把缓存首页与新末页一起全选', async () => {
  const rows = Array.from({ length: 21 }, (_, i) => record('项目组 ' + i))
  const { props, project, search, preview } = setup(rows)
  render(<ReportDesk {...props} />)
  await open()
  change('课题', project.id)
  await inspect()
  rows[0] = record('新首页')
  rows[20] = record('新末页')
  props.catalog.listFolders.mockResolvedValue([{ ...project, version: 4, recordIds: rows.map(r => r.recordId) }])
  click('全选全部结果')
  await screen.findByText(/检索结果已变化/)
  expect(search).toHaveBeenCalledOnce()
  expect(screen.getByText('已选 0 / 100 条')).toBeTruthy()
  expect(preview).not.toHaveBeenCalled()
  await inspect()
  click('全选全部结果')
  await screen.findByText('已选 21 / 100 条')
  click('生成简报预览')
  await screen.findByText('范围简报')
  expect(preview.mock.calls[0]![0]).toEqual(rows.map(r => r.recordId))
  expect(preview).toHaveBeenCalledWith(rows.map(r => r.recordId), expect.anything(), 'project')
})

test('同一日期范围分页追加保留来源，改动筛选框不改已选来源', async () => {
  const rows = Array.from({ length: 21 }, (_, i) => record('日期记录 ' + i))
  const { props, project, preview } = setup(rows)
  render(<ReportDesk {...props} />)
  await open()
  change('结束日期', day)
  await inspect()
  await act(async () => { click('全选本页') })
  expect(screen.getByText('已选 20 / 100 条')).toBeTruthy()
  await act(async () => { click('下一页') })
  await act(async () => { click('全选本页') })
  expect(screen.getByText('已选 21 / 100 条')).toBeTruthy()
  change('课题', project.id)
  await act(async () => { click('生成简报预览') })
  expect(preview.mock.calls).toEqual([[rows.map(r => r.recordId), expect.anything(), 'date']])
  expect(screen.getByText('范围简报')).toBeTruthy()
})

test('跨两次日期筛选追加的记录按手选处理，保留原顺序', async () => {
  const first = record('首日', '2026-01-01'), second = record('末日')
  const { props, preview } = setup([first, second])
  render(<ReportDesk {...props} />)
  await open()
  change('开始日期', day)
  await inspect()
  await act(async () => { click('全选全部结果') })
  expect(screen.getByText('已选 1 / 100 条')).toBeTruthy()
  change('开始日期', '2026-01-01')
  await inspect()
  await act(async () => { click('全选全部结果') })
  await act(async () => { click('生成简报预览') })
  expect(preview.mock.calls).toEqual([[[second.recordId, first.recordId], expect.anything()]])
  expect(screen.getByText('范围简报')).toBeTruthy()
})

test('全选后手工取消再勾回同一条，仍然以手选生成', async () => {
  const rows = [record('保留的记录'), record('重新加入')]
  const { props, preview } = setup(rows)
  render(<ReportDesk {...props} />)
  await open()
  change('开始日期', day)
  await inspect()
  await act(async () => { click('全选全部结果') })
  const last = screen.getByLabelText<HTMLInputElement>(/重新加入/, { selector: 'input' })
  expect(last.checked).toBe(true)
  fireEvent.click(last)
  expect(last.checked).toBe(false)
  fireEvent.click(last)
  await act(async () => { click('生成简报预览') })
  expect(preview.mock.calls).toEqual([[rows.map(r => r.recordId), expect.anything()]])
  expect(screen.getByText('范围简报')).toBeTruthy()
})

test.each(['before', 'during'])('课题可见成员在生成前或生成中改变时只保留手选记录 %s', async timing => {
  const row = record('课题记录')
  const { props, project, preview } = setup([row])
  render(<ReportDesk {...props} />)
  fireEvent.click(await screen.findByLabelText(/手选记录/))
  await open()
  change('课题', project.id)
  await inspect()
  fireEvent.click(screen.getByLabelText(/课题记录/))
  if (timing === 'during') props.catalog.listFolders.mockResolvedValueOnce([project])
  props.catalog.listFolders.mockResolvedValue([{ ...project, recordIds: [] }])
  click('生成简报预览')
  await screen.findByText(/课题成员已变化/)
  expect(preview).toHaveBeenCalledTimes(timing === 'during' ? 1 : 0)
  expect(screen.getByText('已选 1 / 100 条')).toBeTruthy()
  expect(screen.queryByText('范围简报')).toBeNull()
})

test('all pages follow the same filters and cursor, deduplicate earlier checks and retain citation order', async () => {
  const rows = Array.from({ length: 42 }, (_, i) => record('合成组 ' + (i + 1)))
  const { props, search, preview } = setup(rows)
  render(<ReportDesk {...props} />)
  await open()
  change('开始日期', day)
  await inspect()
  click('下一页')
  await screen.findByText('第 2 页')
  fireEvent.click(screen.getByLabelText(/合成组 22/))
  click('上一页')
  click('全选全部结果')
  await screen.findByText('已选 42 / 100 条')
  expect(search.mock.calls.map(([q]) => [q.cursor, q.filters.dateFrom])).toEqual([[null, day], ['20', day], ['40', day]])
  click('生成简报预览')
  expect(preview.mock.calls[0]![0]).toEqual([rows[21]!.recordId, ...rows.filter((_, i) => i !== 21).map(row => row.recordId)])
  expect(preview.mock.calls[0]).toHaveLength(2)
  await screen.findByText('范围简报')
})

test('a 101st distinct record blocks the entire bulk action, retaining the prior pick, snapshot and draft', async () => {
  const rows = Array.from({ length: 100 }, (_, i) => record('记录 ' + i))
  const { props, preview } = setup(rows)
  render(<ReportDesk {...props} />)
  fireEvent.click(await screen.findByLabelText(/手选记录/))
  click('生成简报预览')
  await screen.findByLabelText('正文草稿')
  change('正文草稿', '独立正文')
  click('调整选择')
  await open()
  change('结束日期', day)
  await inspect()
  click('全选全部结果')
  await screen.findByText(/全选后将超过 100 条/)
  expect(screen.getByText('已选 1 / 100 条')).toBeTruthy()
  expect(screen.getByText('范围简报')).toBeTruthy()
  expect(screen.getByDisplayValue('独立正文')).toBeTruthy()
  expect(preview).toHaveBeenCalledOnce()
  click('清空选择')
  click('全选全部结果')
  await screen.findByText('已选 100 / 100 条')
  expect(screen.queryByText('范围简报')).toBeNull()
  expect(screen.getByDisplayValue('独立正文')).toBeTruthy()
  expect(props.onDirtyChange).toHaveBeenLastCalledWith(true)
})

test.each(['manual', 'offline', 'account'])('late range reads cannot apply after switching to %s', async reason => {
  const one = record('前账号结果')
  const { props, readRecord } = setup([one])
  let finish!: (value: RecordDetail) => void
  readRecord.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const view = render(<ReportDesk {...props} />)
  await open()
  change('开始日期', day)
  click('预览范围')
  await waitFor(() => expect(readRecord).toHaveBeenCalledOnce())
  if (reason === 'manual') click('返回手选')
  if (reason === 'offline') view.rerender(<ReportDesk {...props} offline />)
  if (reason === 'account') view.rerender(<ReportDesk {...setup([]).props} />)
  expect(readRecord.mock.calls[0]![1]!.aborted).toBe(true)
  await act(async () => finish(one))
  expect(screen.queryByText(one.body)).toBeNull()
  expect(button('生成简报预览').disabled).toBe(true)
})

test('a changed authorized read and a repeated cursor fail closed without retaining incomplete results', async () => {
  const one = record('不应入选'), two = record('另一条')
  const { props, readRecord, search } = setup([one, two])
  readRecord.mockResolvedValueOnce({ ...one, version: 3 })
  render(<ReportDesk {...props} />)
  await open()
  change('开始日期', day)
  click('预览范围')
  await screen.findByText(/检索结果已变化/)
  expect(screen.queryByText(two.body)).toBeNull()
  search.mockResolvedValueOnce(page([one], 'repeat', 3)).mockResolvedValueOnce(page([two], 'repeat', 3))
  await inspect()
  click('全选全部结果')
  await screen.findByText(/检索结果已变化/)
  expect(screen.getByText('已选 0 / 100 条')).toBeTruthy()
  expect(button('生成简报预览').disabled).toBe(true)
})

test('a newer version of a manual pick cannot silently enter the selection and expired access conceals all choices', async () => {
  const old = record('手选旧版')
  const current = { ...old, body: '检索新版', version: 3 }
  const { props, search } = setup([current], old)
  render(<ReportDesk {...props} />)
  fireEvent.click(await screen.findByLabelText(/手选旧版/))
  await open()
  change('开始日期', day)
  click('预览范围')
  await screen.findByText(/所选记录已变化/)
  expect(screen.getByText('已选 0 / 100 条')).toBeTruthy()
  expect(screen.queryByText(current.body)).toBeNull()
  search.mockRejectedValueOnce({ status: 403 })
  click('预览范围')
  await screen.findByText(/当前会话已失效/)
  expect(screen.queryByText('苹果酸')).toBeNull()
  expect(screen.queryByText(old.body)).toBeNull()
})
