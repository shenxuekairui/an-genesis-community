// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { MobileCatalog } from './MobileCatalog.tsx'

const { search, create } = vi.hoisted(() => ({ search: vi.fn(), create: vi.fn() }))
vi.mock('./mobile-catalog.ts', () => ({ createMobileSearch: create }))
afterEach(() => { cleanup(); vi.resetAllMocks() })

function setup() {
  const life = new AbortController()
  create.mockReturnValue(search)
  return { life, props: { generation: crypto.randomUUID(), signal: life.signal, offline: false,
    disabled: false, onExpired: vi.fn() } }
}
function result(label: string, nextCursor: string | null = null) {
  return { items: [{ id: crypto.randomUUID(), kind: 'note', version: 3, label, matchKind: 'body',
    matchReason: '正文命中', snippet: '合成浓度 0.01 μM' }], nextCursor, totalMatched: 2, distinctRunCount: 0 }
}
function input(value: string) {
  fireEvent.change(screen.getByRole('searchbox'), { target: { value } })
}
function submit() {
  fireEvent.submit(screen.getByRole('search'))
}
function switchMode() {
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'smart' } })
}
function next() {
  fireEvent.click(screen.getByRole('button', { name: '下一页' }))
}
function deferred() {
  let resolve!: (data: unknown) => void, reject!: (error: Error) => void
  search.mockReturnValueOnce(new Promise((ok, fail) => { resolve = ok; reject = fail }))
  return { resolve, reject }
}

test('only explicit searches run, show evidence and exact versions, and keep a cursor within its criteria', async () => {
  const { props } = setup()
  search.mockResolvedValueOnce(result('电脑录入', 'page2')).mockResolvedValueOnce(result('另一条记录'))
    .mockResolvedValueOnce({ items: [], parsedChips: [{ label: '本周' }], nextCursor: null })
  render(<MobileCatalog {...props} />)
  input('  合成  ')
  expect(search).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '查找全库' }))
  await screen.findByText('电脑录入')
  expect(search).toHaveBeenCalledWith('合成', 'literal', null, expect.any(AbortSignal))
  expect(screen.getByText('笔记 · 第 3 版')).toBeTruthy()
  expect(screen.getByText('正文命中')).toBeTruthy()
  expect(screen.getByText('合成浓度 0.01 μM')).toBeTruthy()
  next()
  await screen.findByText('另一条记录')
  expect(screen.queryByText('电脑录入')).toBeNull()
  expect(search).toHaveBeenLastCalledWith('合成', 'literal', 'page2', expect.any(AbortSignal))
  expect(screen.queryByText('下一页')).toBeNull()
  switchMode()
  expect(screen.queryByText('另一条记录')).toBeNull()
  expect(search).toHaveBeenCalledTimes(2)
  submit()
  await screen.findByText(/没有匹配结果/)
  expect(screen.getByText(/自动识别条件.*本周/)).toBeTruthy()
  expect(search).toHaveBeenLastCalledWith('合成', 'smart', null, expect.any(AbortSignal))
})

test('empty or oversized terms are blocked without splitting a Unicode character', async () => {
  const { props } = setup()
  search.mockResolvedValueOnce(result('合法边界'))
  render(<MobileCatalog {...props} />)
  input('     ')
  submit()
  input('🧪'.repeat(513))
  submit()
  expect(screen.getByRole('alert').textContent).toContain('512')
  expect(search).not.toHaveBeenCalled()
  input('🧪'.repeat(512))
  submit()
  await screen.findByText('合法边界')
  expect(search).toHaveBeenCalledTimes(1)
})

test('typing aborts old requests, repeated submit is ignored, and a late result cannot overwrite a new one', async () => {
  const { props } = setup()
  const slow = deferred()
  search.mockResolvedValueOnce(result('新结果', 'next'))
  render(<MobileCatalog {...props} />)
  input('旧词')
  submit()
  submit()
  expect(search).toHaveBeenCalledTimes(1)
  input('新词')
  expect(search.mock.calls[0]![3].aborted).toBe(true)
  submit()
  await screen.findByText('新结果')
  await act(async () => slow.resolve(result('旧结果')))
  expect(screen.getByText('新结果')).toBeTruthy()
  expect(screen.queryByText('旧结果')).toBeNull()
  input('其他')
  expect(screen.queryByText('新结果')).toBeNull()
  expect(screen.queryByText('下一页')).toBeNull()
})

test('session change removes search text, results and pending pagination including stale rejection', async () => {
  const { props } = setup(), another = setup()
  search.mockResolvedValueOnce(result('第一账号记录', 'next'))
  const old = deferred()
  const view = render(<MobileCatalog {...props} />)
  input('私有词')
  submit()
  await screen.findByText('第一账号记录')
  next()
  view.rerender(<MobileCatalog {...props} generation={another.props.generation} />)
  expect(screen.queryByText('第一账号记录')).toBeNull()
  expect(screen.queryByDisplayValue('私有词')).toBeNull()
  input('换代前')
  view.rerender(<MobileCatalog {...another.props} />)
  expect(screen.queryByDisplayValue('换代前')).toBeNull()
  expect(create).toHaveBeenLastCalledWith(another.props.generation, another.props.signal)
  await act(async () => old.reject(new Error('SESSION_EXPIRED')))
  expect(props.onExpired).not.toHaveBeenCalled()
  expect(another.props.onExpired).not.toHaveBeenCalled()
  expect(screen.queryByText('下一页')).toBeNull()
  act(() => another.life.abort())
  expect(screen.queryByRole('searchbox')).toBeNull()
})

test('offline and disabled prevent submit, abort pending reads and never auto-search on reconnect', async () => {
  const { props } = setup(), old = deferred()
  const view = render(<MobileCatalog {...props} />)
  input('离线测试')
  submit()
  view.rerender(<MobileCatalog {...props} offline />)
  submit()
  expect(screen.getByText(/目前离线/)).toBeTruthy()
  expect(search.mock.calls[0]![3].aborted).toBe(true)
  await act(async () => old.resolve(result('失效结果')))
  view.rerender(<MobileCatalog {...props} disabled />)
  submit()
  view.rerender(<MobileCatalog {...props} />)
  expect(screen.queryByText('失效结果')).toBeNull()
  expect(search).toHaveBeenCalledTimes(1)
})

test.each(['SESSION_EXPIRED', 'STALE_SESSION'])('a current %s revokes all displayed results and notifies the host', async code => {
  const { props } = setup()
  search.mockResolvedValueOnce(result('过期账号', 'next')).mockRejectedValueOnce(new Error(code))
  render(<MobileCatalog {...props} />)
  input('词')
  submit()
  await screen.findByText('过期账号')
  await act(async () => next())
  expect(props.onExpired).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('过期账号')).toBeNull()
  expect(screen.queryByRole('searchbox')).toBeNull()
})

test('ordinary errors are redacted and a looping cursor never replaces the previous page', async () => {
  const { props } = setup()
  search.mockRejectedValueOnce(new Error('私密后端细节')).mockResolvedValueOnce(result('第一页', 'next'))
    .mockResolvedValueOnce(result('错误页面', 'next')).mockResolvedValueOnce(result('第二页'))
  render(<MobileCatalog {...props} />)
  input('词')
  submit()
  await screen.findByRole('alert')
  expect(document.body.textContent).not.toContain('私密后端细节')
  submit()
  await screen.findByText('第一页')
  next()
  await screen.findByText(/下一页暂时无法读取/)
  expect(screen.queryByText('错误页面')).toBeNull()
  expect(screen.getByText('第一页')).toBeTruthy()
  next()
  await screen.findByText('第二页')
})
