// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { MobileCatalog } from './MobileCatalog.tsx'

const bridge = vi.hoisted(() => ({ searchCatalog: vi.fn(), catalogHistory: vi.fn() }))
vi.mock('@capacitor/core', () => ({ registerPlugin: () => bridge, Capacitor: {} }))
afterEach(() => { cleanup(); vi.resetAllMocks() })

const uuid = () => crypto.randomUUID()
const recordId = uuid()
const now = '2026-12-25T02:00:00.000Z'
const query = '温度'
const props = () => ({ signal: new AbortController().signal, generation: uuid(), offline: false,
  disabled: false, onExpired: vi.fn() })
const row = (version: number) => {
  const revisionId = uuid()
  return {
    version, revisionId, authorId: uuid(), createdAt: now, action: version === 1 ? 'create' : 'edit',
    evidence: [], undoes: null, restores: null, reason: null,
    snapshot: { version, revisionId, recordId, createdAt: now, modifiedAt: now,
      kind: 'observation', body: '合成正文 ' + version, sourceRefs: [], events: [], sections: {},
      occurred: { localDate: null, precision: 'unknown' }, execution: 'draft',
      filing: 'unfiled', relatedIds: [], mergedIds: [], mergedInto: null },
  }
}
async function open() {
  const hit = { id: recordId, label: '台站记录', kind: 'observation', version: 2, matchKind: 'body', matchReason: '正文' }
  bridge.searchCatalog.mockResolvedValueOnce({ parsedChips: [], totalMatched: 2, nextCursor: null,
    distinctRunCount: 0, asOf: now, items: [hit, { ...hit, kind: 'file', id: uuid(), label: '原件' }],
    scope: { query, mode: 'literal', folderId: null, dateFrom: null, dateTo: null,
      unfiledOnly: false, untranscribedImagesOnly: false } })
  const current = props()
  const view = render(<StrictMode><MobileCatalog {...current} /></StrictMode>)
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: query } })
  fireEvent.click(screen.getByText('查找全库'))
  const button = await screen.findByRole('button', { name: '查看历史 · 台站记录' })
  expect(screen.queryByRole('button', { name: '查看历史 · 原件' })).toBeNull()
  fireEvent.click(button)
  await act(async () => {})
  expect(bridge.catalogHistory).toHaveBeenCalledExactlyOnceWith({ generation: current.generation, recordId, version: 2 })
  return { view, current }
}

test('opens the exact hit under StrictMode, even when a third revision exists, and handles native Back', async () => {
  bridge.catalogHistory.mockResolvedValueOnce({ items: [row(1), row(2), row(3)] })
  await open()
  expect(await screen.findByText('合成正文 2')).toBeTruthy()
  expect(screen.queryByText('合成正文 3')).toBeNull()
  fireEvent.change(screen.getByLabelText('电脑端版本'), { target: { value: '2' } })
  expect(screen.getByText('合成正文 3')).toBeTruthy()
  act(() => { expect(window.dispatchEvent(new Event('eln-device-back', { cancelable: true }))).toBe(false) })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByDisplayValue(query)).toBeTruthy()
  expect(bridge.searchCatalog).toHaveBeenCalledTimes(1)
})

test.each(['missing', 'wrong-id', 'wrong-kind', 'untrusted-error'])('refuses %s without fallback', async failure => {
  const second = row(2)
  if (failure === 'wrong-id') second.snapshot.recordId = uuid()
  if (failure === 'wrong-kind') second.snapshot.kind = 'note'
  if (failure === 'untrusted-error') bridge.catalogHistory.mockRejectedValueOnce(new Error('private-synthetic'))
  else bridge.catalogHistory.mockResolvedValueOnce({ items: failure === 'missing' ? [row(1)] : [row(1), second] })
  await open()
  expect((await screen.findByRole('alert')).textContent).not.toContain('private-synthetic')
  expect(screen.queryByText(/合成正文/)).toBeNull()
})

test('a delayed history response cannot follow a switch to another account', async () => {
  let resolve!: (data: unknown) => void
  bridge.catalogHistory.mockReturnValueOnce(new Promise(ok => { resolve = ok }))
  const { view } = await open()
  view.rerender(<StrictMode><MobileCatalog {...props()} /></StrictMode>)
  await act(async () => { resolve({ items: [row(1), row(2)] }) })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText(/合成正文|台站记录/)).toBeNull()
  expect(screen.queryByDisplayValue(query)).toBeNull()
})

test('expiry closes both the results and the history', async () => {
  bridge.catalogHistory.mockRejectedValueOnce(new Error('SESSION_EXPIRED'))
  const { current } = await open()
  expect(current.onExpired).toHaveBeenCalledOnce()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText('台站记录')).toBeNull()
})

test('an explicit whole ID opens the newest version, never a partial match or an automatic read', async () => {
  const current = props()
  const view = render(<StrictMode><MobileCatalog {...current} /></StrictMode>)
  const lookup = '按记录号打开最新版'
  const input = screen.getByRole('searchbox')
  for (const value of [recordId.slice(0, 8), recordId + '/revisions', 'a' + recordId]) {
    fireEvent.change(input, { target: { value } })
    expect(screen.queryByText(lookup)).toBeNull()
  }
  fireEvent.change(input, { target: { value: ' ' + recordId.toUpperCase() + ' ' } })
  expect(bridge.catalogHistory).not.toHaveBeenCalled()
  bridge.catalogHistory.mockResolvedValueOnce({ items: [row(1), row(2), row(3)] })
  fireEvent.click(screen.getByText(lookup))
  expect(await screen.findByText('合成正文 3')).toBeTruthy()
  expect(bridge.catalogHistory).toHaveBeenCalledExactlyOnceWith({ generation: current.generation, recordId, latest: true })
  expect(screen.getByDisplayValue(recordId)).toHaveProperty('readOnly', true)
  view.rerender(<StrictMode><MobileCatalog {...current} offline /></StrictMode>)
  expect(screen.getByText(lookup)).toHaveProperty('disabled', true)
  expect(screen.queryByText('合成正文 3')).toBeNull()
  fireEvent.click(screen.getByText(lookup))
  expect(bridge.catalogHistory).toHaveBeenCalledTimes(1)
  expect(bridge.searchCatalog).not.toHaveBeenCalled()
})

test('direct lookup rejects a different record without displaying the returned text', async () => {
  bridge.catalogHistory.mockResolvedValueOnce({ items: [row(1)] })
  render(<MobileCatalog {...props()} />)
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: uuid() } })
  fireEvent.click(screen.getByText('按记录号打开最新版'))
  expect(await screen.findByRole('alert')).toBeTruthy()
  expect(screen.queryByText('合成正文 1')).toBeNull()
  expect(screen.queryByDisplayValue(recordId)).toBeNull()
  expect(bridge.searchCatalog).not.toHaveBeenCalled()
})

const compare = '对比两版正文'
const earlier = '较早版本'
const later = '较新版本'
const version = (name: string) => screen.getByRole('combobox', { name }) as HTMLSelectElement
const pick = (name: string, value: string) => fireEvent.change(version(name), { target: { value } })
const body = (n: number) => screen.getByRole('region', { name: '第 ' + n + ' 版正文' }).textContent

test('a line break is locatable without marking the whole body or changing the stored text', async () => {
  const before = row(1), after = row(2)
  before.snapshot.body = '合成仪器记录'.repeat(160)
  after.snapshot.body = before.snapshot.body + '\n'
  bridge.catalogHistory.mockResolvedValueOnce({ items: [before, after] })
  await open()
  fireEvent.click(await screen.findByRole('button', { name: compare }))
  expect(screen.getByText(/差异含空白或隐藏字符/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: '定位第 1 版首处差异' })).toBeNull()
  fireEvent.click(screen.getByRole('checkbox', { name: '显示空白符' }))
  fireEvent.click(screen.getByRole('button', { name: '定位第 2 版首处差异' }))
  expect(document.activeElement?.tagName).toBe('MARK')
  expect(document.activeElement?.textContent).toBe('\\n')
  expect(body(1)).toBe(before.snapshot.body)
  expect(body(2)).toBe(before.snapshot.body + '\\n')
  expect(after.snapshot.body).toBe(before.snapshot.body + '\n')
  expect(bridge.catalogHistory).toHaveBeenCalledOnce()
})

test('compares the hit with the latest revision locally and preserves the single-version selection', async () => {
  bridge.catalogHistory.mockResolvedValueOnce({ items: [row(1), row(2), row(3)] })
  await open()
  const toggle = await screen.findByRole('button', { name: compare })
  expect(screen.queryByRole('combobox', { name: earlier })).toBeNull()
  pick('电脑端版本', '0')
  fireEvent.click(toggle)
  expect([version(earlier).value, version(later).value]).toEqual(['2', '3'])
  expect(body(2)).toBe('合成正文 2')
  expect(body(3)).toBe('合成正文 3')
  expect(Array.from(screen.getByRole('dialog').querySelectorAll('mark'), mark => mark.textContent)).toEqual(['2', '3'])
  expect(screen.getByText(/^正文不同/)).toBeTruthy()
  expect(screen.queryByRole('combobox', { name: '电脑端版本' })).toBeNull()
  for (const term of ['本机草稿', '电脑', '原件', '其他字段']) {
    expect(screen.getByRole('dialog').textContent).toContain(term)
  }
  for (const end of ['2', '1']) {
    pick(later, end)
    expect(screen.queryByRole('region', { name: /^第 \d+ 版正文$/ })).toBeNull()
    expect(screen.queryByText(/^正文(?:相同|不同)/)).toBeNull()
  }
  pick(earlier, '1')
  pick(later, '2')
  expect(body(1)).toBe('合成正文 1')
  expect(body(2)).toBe('合成正文 2')
  fireEvent.click(screen.getByRole('button', { name: '返回单版' }))
  expect(version('电脑端版本').value).toBe('0')
  expect(screen.queryByRole('region', { name: /^第 \d+ 版正文$/ })).toBeNull()
  expect(bridge.catalogHistory).toHaveBeenCalledTimes(1)
})

test('literal whitespace and backslashes remain distinguishable and a new session clears both bodies', async () => {
  const first = row(1), second = row(2), third = row(3)
  const raw = '−0.00 \r\n\\s'
  first.snapshot.body = raw
  second.snapshot.body = raw
  third.snapshot.body = raw + ' '
  second.snapshot.sections = { result: '另一个字段' }
  third.snapshot.sections = { result: '另一个字段' }
  bridge.catalogHistory.mockResolvedValueOnce({ items: [first, second, third] })
  const { view, current } = await open()
  fireEvent.click(await screen.findByRole('button', { name: compare }))
  expect(body(2)).toBe(raw)
  expect(body(3)).toBe(raw + ' ')
  expect(screen.getByText(/^正文不同/)).toBeTruthy()
  const spaces = screen.getByRole('checkbox', { name: '显示空白符' })
  fireEvent.click(spaces)
  expect(body(2)).toBe('−0.00\\s\\r\\n\\\\s')
  expect(body(3)).toBe('−0.00\\s\\r\\n\\\\s\\s')
  fireEvent.click(spaces)
  expect(body(2)).toBe(raw)
  pick(earlier, '1')
  pick(later, '2')
  expect(screen.getByText(/^正文相同/)).toBeTruthy()
  view.rerender(<StrictMode><MobileCatalog {...current} generation={uuid()} /></StrictMode>)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.body.textContent).not.toContain('−0.00')
  expect(bridge.catalogHistory).toHaveBeenCalledTimes(1)
})

test('direct lookup compares the two newest revisions, including an empty body, but never invents a pair', async () => {
  const third = row(3)
  third.snapshot.body = ''
  bridge.catalogHistory.mockResolvedValueOnce({ items: [row(1), row(2), third, row(4)] })
  render(<MobileCatalog {...props()} />)
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: recordId } })
  const lookup = screen.getByRole('button', { name: '按记录号打开最新版' })
  fireEvent.click(lookup)
  fireEvent.click(await screen.findByRole('button', { name: compare }))
  expect([version(earlier).value, version(later).value]).toEqual(['3', '4'])
  expect(body(3)).toBe('无正文')
  expect(screen.getByRole('heading', { name: '第 3 版正文（空）' })).toBeTruthy()
  expect(body(4)).toBe('合成正文 4')
  fireEvent.click(screen.getByRole('button', { name: '关闭对话框' }))
  const only = row(1)
  only.snapshot.recordId = uuid()
  bridge.catalogHistory.mockResolvedValueOnce({ items: [only] })
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: only.snapshot.recordId } })
  fireEvent.click(screen.getByRole('button', { name: '按记录号打开最新版' }))
  expect(await screen.findByText('合成正文 1')).toBeTruthy()
  expect(screen.queryByRole('button', { name: compare })).toBeNull()
  expect(bridge.catalogHistory).toHaveBeenCalledTimes(2)
})

test('a different record kind outside the search hit disqualifies the entire comparison', async () => {
  const third = row(3)
  third.snapshot.kind = 'note'
  bridge.catalogHistory.mockResolvedValueOnce({ items: [row(1), row(2), third] })
  await open()
  expect(await screen.findByRole('alert')).toBeTruthy()
  expect(screen.queryByText(/合成正文/)).toBeNull()
  expect(screen.queryByRole('button', { name: compare })).toBeNull()
})

test.each(['gap', 'continued', 'kind'])('direct lookup never compares a partial or mixed history (%s)', async issue => {
  const last = row(3)
  if (issue === 'kind') last.snapshot.kind = 'discussion'
  const items = issue === 'gap' ? [row(1), last] : [row(1), row(2), last]
  bridge.catalogHistory.mockResolvedValueOnce(issue === 'continued' ? { items, nextCursor: 'more' } : { items })
  render(<MobileCatalog {...props()} />)
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: recordId } })
  fireEvent.click(screen.getByText('按记录号打开最新版'))
  expect(await screen.findByRole('alert')).toBeTruthy()
  expect(screen.queryByRole('button', { name: compare })).toBeNull()
  expect(document.body.textContent).not.toContain('合成正文')
  expect(bridge.catalogHistory).toHaveBeenCalledTimes(1)
})

test('pause preserves a pair within one grant, then revocation clears the dialog and both bodies', async () => {
  const grant = new AbortController()
  const current = { ...props(), signal: grant.signal }
  const view = render(<MobileCatalog {...current} />)
  bridge.catalogHistory.mockResolvedValueOnce({ items: [row(1), row(2), row(3)] })
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: recordId } })
  fireEvent.click(screen.getByText('按记录号打开最新版'))
  fireEvent.click(await screen.findByRole('button', { name: compare }))
  pick(earlier, '1')
  view.rerender(<MobileCatalog {...current} paused />)
  expect(screen.queryByRole('dialog')).toBeNull()
  view.rerender(<MobileCatalog {...current} />)
  expect(body(1)).toBe('合成正文 1')
  expect(body(3)).toBe('合成正文 3')
  act(() => grant.abort())
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.body.textContent).not.toContain('合成正文')
  expect(bridge.catalogHistory).toHaveBeenCalledTimes(1)
})
