// @vitest-environment jsdom
import { StrictMode, createRef } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { StructuredHit, StructuredPage, StructuredRequest } from '../../../../contracts/structured-search.ts'
import type { StoredView, ViewCommand } from '../../../../contracts/structured-views.ts'
import { createSyntheticBrowserCatalogSpace, HARNESS_ALPHA_IDS } from '../catalog/harness.ts'
import type { CatalogWorkspaceHandle } from '../catalog/index.ts'
import { CatalogHost, type Destination } from '../../platform/CatalogHost.tsx'
import type { StructuredPort } from './port.ts'
import { PinnedSearchViews } from './ViewLinks.tsx'
import { parseCriteria } from './criteria.ts'

afterEach(cleanup)
const q = '苹果酸 pH 2.5'
const target = HARNESS_ALPHA_IDS.recE018
const row: StructuredHit = {
  recordId: target, title: 'B-02 合成实验', version: 1, execution: 'ended', kind: 'experiment', filing: 'partial',
  occurred: { localDate: null, precision: 'unknown' }, modifiedAt: '2026-12-24T00:00:00.000Z',
  sourceCount: 1, sources: [{ kind: 'managed', sourceId: HARNESS_ALPHA_IDS.srcRawImage, version: 1, label: 'B-02.csv' }],
  keywordReason: '正文', value: { label: 'pH', unit: 'pH', raw: '2.50', status: 'confirmed', detection: 'quantified' },
}
function result(request: StructuredRequest, visible = true): StructuredPage {
  return { criteria: request.criteria, mode: request.mode, items: visible ? [row] : [], nextCursor: null,
    totalMatched: Number(visible), distinctRunCount: 0, asOf: row.modifiedAt,
    ...(request.checkRecordId && { includesChecked: visible }) }
}

function setup() {
  const create = vi.fn()
  let stored: StoredView | undefined
  const query = vi.fn<StructuredPort['query']>(async input => result(input))
  const save = vi.fn<StructuredPort['save']>(async (input: ViewCommand) => {
    if (input.action === 'remove') throw new Error('UNEXPECTED')
    stored = { id: input.action === 'create' ? crypto.randomUUID() : input.id, settings: input.settings,
      version: input.action === 'create' ? 1 : input.baseVersion + 1, removed: false }
    return stored
  })
  const list = vi.fn<StructuredPort['list']>(async () => ({ items: stored ? [stored] : [], nextCursor: null }))
  const port = { ...createSyntheticBrowserCatalogSpace('alpha').port, structured: { query, list, save } }
  const ref = createRef<CatalogWorkspaceHandle>()
  const host = (destination: Destination, catalog = port) => <StrictMode>
    <CatalogHost scopeKey="alpha" port={catalog} destination={destination} controllerRef={ref} embedInShell={false} onOpenCapture={create} />
  </StrictMode>
  const screen = render(host({ tab: 'find', query: q }))
  return { ...screen, ref, host, port, query, save, list, create }
}

test('from CatalogHost search, remove a condition, save a pinned view, switch to the library and reopen it', async () => {
  const s = setup()
  await screen.findByText('B-02 合成实验')
  expect(s.query.mock.calls.at(-1)?.[0]).toEqual({ mode: 'confirmed', criteria: parseCriteria(q) })
  expect(screen.getByText(/文件 · B-02.csv/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '移除条件 关键词 苹果酸' }))
  await waitFor(() => expect(s.query.mock.calls.at(-1)?.[0].criteria).toEqual({ field: parseCriteria(q)!.field }))
  fireEvent.click(screen.getByText('切换到实验表'))
  expect(await screen.findByTestId('experiment-table-section')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('视图名称'), { target: { value: '酸度视图' } })
  fireEvent.click(screen.getByLabelText('固定到首页'))
  s.save.mockRejectedValueOnce(new Error('LOST_REPLY'))
  fireEvent.click(screen.getByText('保存为智能视图'))
  fireEvent.click(await screen.findByText('重试保存'))
  expect(await screen.findByText('已保存智能视图「酸度视图」')).toBeTruthy()
  expect(s.save.mock.calls[1]![1]).toBe(s.save.mock.calls[0]![1])
  s.rerender(s.host({ tab: 'library' }))
  fireEvent.click(await screen.findByText('已固定 · 酸度视图'))
  expect(await screen.findByTestId('experiment-table-section')).toBeTruthy()
  expect(s.query.mock.calls.at(-1)?.[0].criteria.keyword).toBeUndefined()
  expect((screen.getByLabelText('固定到首页') as HTMLInputElement).checked).toBe(true)
  const home = render(<PinnedSearchViews catalog={s.port} open={vi.fn()} />)
  expect(await within(home.container).findByText('已固定 · 酸度视图')).toBeTruthy()
})

test('returning from the real detail tab checks membership independently of the first page and preserves the target', async () => {
  const s = setup()
  fireEvent.click(await screen.findByText('B-02 合成实验'))
  await waitFor(() => expect(s.ref.current?.getState().activeRecordId).toBe(target))
  s.query.mockImplementation(async req => result(req, false))
  fireEvent.click(await screen.findByText('返回筛选结果'))
  expect(await screen.findByText(/已离开当前视图/)).toBeTruthy()
  expect(s.query.mock.calls.at(-1)?.[0].checkRecordId).toBe(target)
  // The same editor is already mounted. Hold its fresh read so the cached
  // body is visible before openRecord finishes and sets the detail tab again.
  const read = s.port.readRecord
  let resume!: () => void
  const barrier = new Promise<void>(resolve => { resume = resolve })
  vi.spyOn(s.port, 'readRecord').mockImplementationOnce(async (...args) => {
    await barrier
    return read(...args)
  })
  fireEvent.click(screen.getByText('回到原记录'))
  await waitFor(() => expect(s.ref.current?.getState().activeTab).toBe('detail'))
  expect(screen.getByLabelText('自由正文').closest('[hidden]')).toBeNull()
  const back = screen.getByText('返回筛选结果') as HTMLButtonElement
  fireEvent.click(back)
  expect(s.ref.current?.getState().activeTab).toBe('detail')
  expect(back.disabled).toBe(true)
  resume()
  await waitFor(() => expect(back.disabled).toBe(false))
  fireEvent.click(back)
  await screen.findByText(/已离开当前视图/)
  expect(s.ref.current?.getState().activeTab).toBe('find')
  expect(screen.getByLabelText('移除条件 pH = 2.5 pH')).toBeTruthy()
  expect(s.query.mock.calls.at(-1)?.[0]).toMatchObject({ criteria: parseCriteria(q), checkRecordId: target })
})

test('a late card return keeps focus in the find input the user has started editing', async () => {
  const s = setup()
  fireEvent.click(await screen.findByText(row.title))
  const back = await screen.findByText('返回筛选结果') as HTMLButtonElement
  await waitFor(() => expect(back.disabled).toBe(false))
  expect(s.ref.current?.getState().activeRecordId).toBe(target)

  // StrictMode can restart the membership check. Hold every return read until
  // the user has moved on, then let the live request render the selected card.
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  s.query.mockImplementation(async request => {
    if (request.checkRecordId === target) await pending
    return result(request)
  })
  fireEvent.click(back)
  await screen.findByText('正在查询全库…')
  const [request, signal] = s.query.mock.calls.at(-1)!
  expect(request).toMatchObject({ checkRecordId: target, criteria: parseCriteria(q) })
  expect(screen.queryByText(row.title)).toBeNull()
  const input = within(screen.getByTestId('find-view')).getByLabelText('关键词、实验编号或文件名') as HTMLInputElement
  input.focus()
  const blur = vi.fn()
  input.addEventListener('blur', blur)
  fireEvent.change(input, { target: { value: '下一次查找' } })
  expect(document.activeElement).toBe(input)

  await act(async () => { release(); await pending })
  const card = await screen.findByText(row.title)
  expect(signal.aborted).toBe(false)
  expect(card.getAttribute('aria-current')).toBe('true')
  expect(document.activeElement).toBe(input)
  expect(blur).not.toHaveBeenCalled()
  expect(input.value).toBe('下一次查找')
})

test('closing linked evidence during a read returns to its button and ignores late metadata', async () => {
  const s = setup()
  const source = await screen.findByText(/文件 · B-02.csv/)
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const signals: AbortSignal[] = []
  const read = s.port.readSourceVersion!
  s.port.readSourceVersion = async (id, version, signal) => {
    if (signal) signals.push(signal)
    await pending
    return read(id, version)
  }
  fireEvent.click(source)
  const close = await screen.findByText('关闭来源')
  expect(document.activeElement).toBe(close)
  expect(signals.some(s => !s.aborted)).toBe(true)
  fireEvent.keyDown(close, { key: 'Escape' })
  expect(document.activeElement).toBe(source)
  expect(signals.every(s => s.aborted)).toBe(true)
  const input = within(screen.getByTestId('find-view')).getByLabelText('关键词、实验编号或文件名')
  input.focus()
  await act(async () => { release(); await pending })
  expect(screen.queryByRole('region', { name: '关联来源详情' })).toBeNull()
  expect(document.activeElement).toBe(input)
})

test('dismissing a source after changing views focuses its current card or table row', async () => {
  setup()
  const file = /文件 · B-02.csv/
  const original = await screen.findByText(file)
  fireEvent.click(original)
  fireEvent.click(screen.getByText('切换到实验表'))
  fireEvent.click(screen.getByText('逐条查看'))
  const replacement = screen.getByText(file)
  expect(replacement).not.toBe(original)
  fireEvent.click(screen.getByText('关闭来源'))
  expect(document.activeElement).toBe(replacement)
  fireEvent.click(replacement)
  fireEvent.click(screen.getByText('切换到实验表'))
  fireEvent.click(screen.getByText('关闭来源'))
  expect(document.activeElement).toBe(screen.getByLabelText('打开详情：' + row.title))
})

test('a switched account never shows late field results or saved names', async () => {
  const s = setup()
  await screen.findByText('B-02 合成实验')
  let done: ((page: StructuredPage) => void) | undefined
  s.query.mockImplementation(() => new Promise(resolve => { done = resolve }))
  fireEvent.click(screen.getByText('查看原值和争议'))
  await waitFor(() => expect(done).toBeDefined())
  const beta = createSyntheticBrowserCatalogSpace('beta')
  s.rerender(<CatalogHost scopeKey="beta" port={beta.port} destination={{ tab: 'library' }}
    controllerRef={s.ref} embedInShell={false} />)
  expect(s.query.mock.calls.at(-1)![1].aborted).toBe(true)
  done!(result(s.query.mock.calls.at(-1)![0]))
  await waitFor(() => expect(s.ref.current?.getState().recordCount).toBe(1))
  expect(screen.queryByText('B-02 合成实验')).toBeNull()
  expect(screen.queryByLabelText('视图名称')).toBeNull()
})

test('explicit ranges require matching units, ordinary codes stay literal', () => {
  expect(parseCriteria('E-019')).toBeNull()
  expect(parseCriteria('page12.png')).toBeNull()
  expect(parseCriteria(q)).toEqual({ keyword: '苹果酸', field: { label: 'pH', min: '2.5', max: '2.5', unit: 'pH' } })
  expect(parseCriteria('E-019 电位 >= −1.400 V')).toEqual({
    keyword: 'E-019', field: { label: '电位', min: '−1.400', unit: 'V' },
  })
})

test('the real table keeps automatic differences after common columns are collapsed and more matches arrive', async () => {
  const s = setup()
  await screen.findByText(row.title)
  const extra = (title: string, raw: string): StructuredHit => ({
    ...row, title, recordId: crypto.randomUUID(), value: { ...row.value!, raw },
  })
  const same = extra('相同读数', '2.50')
  const different = extra('不同读数', '2.500')
  s.query.mockImplementation(async req => ({ ...result(req), totalMatched: 3,
    items: req.cursor ? [different] : [row, same], nextCursor: req.cursor ? null : 'next' }))
  fireEvent.click(screen.getByText('刷新结果'))
  await screen.findByText('相同读数')
  fireEvent.click(screen.getByText('切换到实验表'))
  const table = await screen.findByTestId('experiment-table-section')
  const reading = () => table.querySelector('th[data-column-key="reading"]')
  expect(reading()).toBeNull()
  fireEvent.click(within(table).getByText(/展开共同列/))
  expect(reading()?.getAttribute('data-column-role')).toBe('common')
  fireEvent.click(within(table).getByText('收起共同列'))
  expect(reading()).toBeNull()
  fireEvent.click(within(table).getByText('调整显示列'))
  fireEvent.click(within(table).getByText('仅看差异列'))
  fireEvent.click(screen.getByText('加载更多字段结果'))
  await screen.findByText('不同读数')
  expect(reading()?.getAttribute('data-column-role')).toBe('difference')
  expect(table.querySelector('th[data-column-key="state"]')).toBeNull()
  fireEvent.click(screen.getByText('打开录入（不带入条件）'))
  expect(s.create.mock.calls).toEqual([[]])
  expect(screen.getByLabelText('移除条件 pH = 2.5 pH')).toBeTruthy()
})

test('return re-reads later pages and restores the same table row, scroll position and card focus', async ({ onTestFinished }) => {
  const s = setup()
  await screen.findByText(row.title)
  const another = { ...row, recordId: crypto.randomUUID(), title: '首条记录' }
  s.query.mockImplementation(async req => ({ ...result(req), totalMatched: 2,
    items: req.cursor ? [row] : [another], nextCursor: req.cursor ? null : req.checkRecordId ? 'fresh' : 'first' }))
  fireEvent.click(screen.getByText('刷新结果'))
  fireEvent.click(await screen.findByText('加载更多字段结果'))
  await screen.findByText(row.title)
  fireEvent.click(screen.getByText('切换到实验表'))
  const viewport = screen.getByTestId('experiment-table-scroll')
  viewport.scrollLeft = 200
  viewport.scrollTop = 61
  fireEvent.scroll(viewport)
  const label = '打开详情：' + row.title
  fireEvent.click(screen.getByLabelText(label))
  await waitFor(() => expect(s.ref.current?.getState().activeRecordId).toBe(target))
  // jsdom has no layout. Model a browser aligning the sticky button's 10px
  // inset to a 16px scroll padding when revealing the selected row.
  const proto = HTMLButtonElement.prototype
  const prior = Object.getOwnPropertyDescriptor(proto, 'scrollIntoView')
  const reveal = vi.fn(function (this: HTMLButtonElement) {
    const table = this.closest('[data-testid="experiment-table-scroll"]')
    if (table) table.scrollLeft -= 6
  })
  Object.defineProperty(proto, 'scrollIntoView', { configurable: true, value: reveal })
  onTestFinished(() => {
    if (prior) Object.defineProperty(proto, 'scrollIntoView', prior)
    else Reflect.deleteProperty(proto, 'scrollIntoView')
  })
  fireEvent.click(await screen.findByText('返回筛选结果'))
  const button = await screen.findByLabelText(label)
  expect(reveal).toHaveBeenCalled()
  expect(s.query.mock.calls.at(-1)![0]).toMatchObject({ checkRecordId: target, cursor: 'fresh' })
  expect(screen.getByTestId('experiment-table-scroll').scrollLeft).toBe(200)
  expect(screen.getByTestId('experiment-table-scroll').scrollTop).toBe(61)
  expect(button.getAttribute('aria-current')).toBe('true')
  expect(document.activeElement).toBe(button)
  fireEvent.click(screen.getByText('逐条查看'))
  expect(document.activeElement).toBe(screen.getByText(row.title))
  expect(screen.getByText(row.title).getAttribute('aria-current')).toBe('true')
})

test('the table distinguishes missing measurements from confirmed not-detected and below-LOQ readings', async () => {
  const s = setup()
  await screen.findByText(row.title)
  const measurement = (title: string, detection: 'not_detected' | 'below_loq'): StructuredHit => ({
    ...row, title, recordId: crypto.randomUUID(), value: { label: 'pH', detection, status: 'confirmed' },
  })
  s.query.mockImplementation(async req => {
    const status = req.criteria.field?.detection === 'below_loq' ? 'below_loq' : 'not_detected'
    return { ...result(req), items: [measurement('合成甲', status), measurement('合成乙', status)], totalMatched: 2 }
  })
  fireEvent.click(screen.getByText('切换到实验表'))
  for (const [code, label] of [['not_detected', '未检出'], ['below_loq', '低于定量限']] as const) {
    fireEvent.click(screen.getByText('设置字段、范围和样品'))
    for (const name of ['下限', '上限', '原单位']) {
      fireEvent.change(screen.getByLabelText(name), { target: { value: '' } })
    }
    fireEvent.change(screen.getByLabelText('检测状态'), { target: { value: code } })
    fireEvent.click(screen.getByText('查询全库'))
    await screen.findByLabelText('移除条件 pH ' + label)
    const table = await screen.findByTestId('experiment-table-section')
    expect(table.querySelector('th[data-column-key="state"]')).toBeNull()
    fireEvent.click(within(table).getByText(/展开共同列/))
    const readings = table.querySelectorAll('td[data-column-key="reading"]')
    expect([...readings].map(cell => cell.textContent)).toEqual([label, label])
    fireEvent.click(within(table).getByText('收起共同列'))
  }
})
