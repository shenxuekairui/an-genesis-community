// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { FindView } from './FindView.tsx'
import type { FindFilters, FindSearchRequest } from './types.ts'

afterEach(cleanup)
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const value = (name: string) => screen.getByLabelText<HTMLInputElement | HTMLSelectElement>(name).value
const submit = () => screen.getByRole<HTMLButtonElement>('button', { name: '查找' })

function setup(filters: FindFilters = {}) {
  const search = vi.fn<(request: FindSearchRequest) => void>()
  const view = (scope: string, options: FindFilters, enabled = true) =>
    <FindView findKey={scope} items={[]} query="" showFindConditions={enabled} filters={options} onSearch={search} />
  const { rerender } = render(view('one', filters))
  click('更多查找条件')
  return { search, show: (...args: Parameters<typeof view>) => rerender(view(...args)) }
}

test('模式、类型和双端日期统一提交，保留已有目录，按原话时不带智能推断', () => {
  const { search } = setup({ folderId: 'folder', chips: [
    { id: 'predicted', kind: 'auto_parsed', autoParsed: true, label: '推断', value: '推断', removable: true },
  ] })
  change('匹配方式', 'literal')
  change('查找类型', 'experiment')
  change('起始日期', '2026-12-28')
  change('结束日期', '2026-12-28')
  expect(search).not.toHaveBeenCalled()
  fireEvent.click(submit())
  expect(search).toHaveBeenCalledExactlyOnceWith({
    query: '', mode: 'literal', filters: { folderId: 'folder', kinds: ['experiment'],
      dateFrom: '2026-12-28', dateTo: '2026-12-28' },
  })
})

test('日期反序时点击和回车都不提交，修正后回车按所选文件类型和原话查找', () => {
  const { search } = setup()
  const input = screen.getByRole('searchbox')
  fireEvent.change(input, { target: { value: '附件.pdf' } })
  change('查找类型', 'file')
  change('匹配方式', 'literal')
  change('起始日期', '2026-12-28')
  change('结束日期', '2026-12-27')
  expect(submit().disabled).toBe(true)
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(search).not.toHaveBeenCalled()
  change('起始日期', '')
  change('结束日期', '')
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(search).toHaveBeenCalledExactlyOnceWith({ query: '附件.pdf', mode: 'literal', filters: { kinds: ['file'] } })
})

test('不覆盖原有多选，收起保留待提交选择，撤回或切换账号清除未提交条件', () => {
  const { search, show } = setup({ kinds: ['source', 'file'], dateFrom: '2026-12-20' })
  expect(value('查找类型')).toBe('multiple')
  change('匹配方式', 'literal')
  click('更多查找条件')
  fireEvent.click(submit())
  expect(search).toHaveBeenCalledExactlyOnceWith({ query: '', mode: 'literal',
    filters: { kinds: ['source', 'file'], dateFrom: '2026-12-20' } })
  click('撤回条件修改')
  click('更多查找条件')
  expect(value('匹配方式')).toBe('smart')
  change('查找类型', 'experiment')
  show('two', {})
  click('更多查找条件')
  expect(value('查找类型')).toBe('')
  expect(value('起始日期')).toBe('')
  show('two', {}, false)
  expect(screen.queryByRole('button', { name: '更多查找条件' })).toBeNull()
})
