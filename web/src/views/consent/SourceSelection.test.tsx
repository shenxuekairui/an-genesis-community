// @vitest-environment jsdom
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { isPreviewRequest, type SelectedSource } from '../../../../contracts/model-preview.ts'
import type { SourcePage } from '../../../../contracts/source-catalog.ts'
import { SourceSelection } from './SourceSelection.tsx'

afterEach(cleanup)

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const common = { createdAt: '2026-12-27T00:00:00.000Z', note: null, version: 3 }
const note = {
  ...common, sourceId: id(1), files: [],
  source: { kind: 'text', title: '观察记录', text: '😀\r\n甲🧪乙 丙' },
} as const
const pictures = {
  ...common, sourceId: id(2),
  files: [1, 2, 3].map(n => ({
    localFileId: id(n + 10), fileId: id(n + 20), state: n === 1 ? 'pending' as const : 'verified' as const,
  })),
  source: { kind: 'managed', title: '合成记录页', files: [1, 2, 3].map(n => ({
    localFileId: id(n + 10), bytes: 512, mediaType: 'image/png', name: '记录' + n + '.png', sha256: 'a'.repeat(64),
  })) },
} as const
const page: SourcePage = { items: [note, pictures], nextCursor: null }

function control(name: string) {
  return screen.getByRole('button', { name }) as HTMLButtonElement
}
function change(name: string, value: string) {
  fireEvent.change(screen.getByLabelText(name), { target: { value } })
}
function choose(name: RegExp) {
  change('已保存的来源', (screen.getByRole('option', { name }) as HTMLOptionElement).value)
}
function setup() {
  const changed = vi.fn<(refs: SelectedSource[]) => void>()
  function Host() {
    const [selected, setSelected] = useState<SelectedSource[]>([])
    return <SourceSelection page={page} selected={selected} disabled={false} onChange={next => {
      changed(next)
      setSelected(next)
    }} />
  }
  render(<Host />)
  return changed
}

test('G21-04 明确选取多段原文，按原文码点保留换行、表情和空格，可移除单项或清空', () => {
  const changed = setup()
  expect((screen.getByLabelText('已保存的来源') as HTMLSelectElement).value).toBe('')
  choose(/观察记录/)
  const field = screen.getByLabelText('来源原文') as HTMLTextAreaElement
  expect(field.readOnly).toBe(true)
  expect(control('添加文字片段').disabled).toBe(true)
  field.focus()
  field.setSelectionRange(3, 6)
  fireEvent.select(field)
  expect(changed).not.toHaveBeenCalled()
  fireEvent.click(control('添加文字片段'))
  expect(control('添加文字片段').disabled).toBe(true)
  field.setSelectionRange(6, 8)
  fireEvent.select(field)
  fireEvent.click(control('添加文字片段'))
  const first = { sourceId: id(1), version: 3, locator: { kind: 'text', start: 3, end: 5 } }
  const second = { sourceId: id(1), version: 3, locator: { kind: 'text', start: 5, end: 7 } }
  expect(changed).toHaveBeenLastCalledWith([first, second])
  const list = within(screen.getByRole('list'))
  expect(list.getByText('甲🧪')).toBeTruthy()
  expect(list.getByText('乙').textContent).toBe('乙 ')
  expect(screen.getByRole('list').textContent).not.toContain('丙')
  fireEvent.click(control('移除第 1 项'))
  expect(changed).toHaveBeenLastCalledWith([second])
  fireEvent.click(control('清空选区'))
  expect(changed).toHaveBeenLastCalledWith([])
  expect(screen.queryByRole('list')).toBeNull()
})

test('G21-04 保留原件页码，局部与整页分别添加，填写坐标期间不误选整页', () => {
  const changed = setup()
  choose(/合成记录页/)
  expect((screen.getByRole('option', { name: /第 1 页/ }) as HTMLOptionElement).disabled).toBe(true)
  change('图片页码', '2')
  expect(control('添加局部').disabled).toBe(true)
  change('左边距', '0.1')
  change('上边距', '0')
  change('宽度', '1')
  change('高度', '0.5')
  expect(control('添加局部').disabled).toBe(true)
  expect(control('添加整页').disabled).toBe(true)
  change('宽度', '0.9')
  expect(changed).not.toHaveBeenCalled()
  fireEvent.click(control('添加局部'))
  expect(control('添加局部').disabled).toBe(true)
  expect(screen.getByRole('list').textContent).toContain('左 0.1 · 上 0 · 宽 0.9 · 高 0.5')
  change('图片页码', '3')
  expect((screen.getByLabelText('宽度') as HTMLInputElement).value).toBe('')
  fireEvent.click(control('添加整页'))
  choose(/观察记录/)
  fireEvent.click(control('添加全文'))
  expect(changed).toHaveBeenLastCalledWith([
    { sourceId: id(2), version: 3, locator: { kind: 'region', page: 2, x: 0.1, y: 0, w: 0.9, h: 0.5 } },
    { sourceId: id(2), version: 3, locator: { kind: 'page', page: 3 } },
    { sourceId: id(1), version: 3, locator: { kind: 'text', start: 0, end: 8 } },
  ])
  expect(isPreviewRequest({ modelId: 'test', context: '', sourceRefs: changed.mock.lastCall?.[0], targetVersions: [] })).toBe(true)
})

test('G21-04 选区由宿主管理，满 16 项可移除，禁用时不可编辑', () => {
  const selected: SelectedSource[] = Array.from({ length: 16 }, (_, i) => ({
    sourceId: id(2), version: 3, locator: { kind: 'region', page: 2, x: 0, y: 0, w: (i + 1) / 20, h: 1 },
  }))
  const onChange = vi.fn()
  const { rerender } = render(<SourceSelection page={page} selected={selected} disabled onChange={onChange} />)
  fireEvent.click(control('移除第 1 项'))
  fireEvent.click(control('清空选区'))
  expect(onChange).not.toHaveBeenCalled()
  rerender(<SourceSelection page={page} selected={selected} disabled={false} onChange={onChange} />)
  expect(screen.getByLabelText('已保存的来源').matches(':disabled')).toBe(true)
  fireEvent.click(control('移除第 1 项'))
  expect(onChange).toHaveBeenCalledWith(selected.slice(1))
  expect(screen.getAllByRole('listitem')).toHaveLength(16)
  rerender(<SourceSelection page={page} selected={selected.slice(1)} disabled={false} onChange={onChange} />)
  expect(screen.getByLabelText('已保存的来源').matches(':disabled')).toBe(false)
})

test('G21-07 来源升版时不以新版内容替代旧版选区', () => {
  const selected: SelectedSource[] = [{ sourceId: id(1), version: 3, locator: { kind: 'text', start: 3, end: 5 } }]
  const props = { selected, disabled: false, onChange: vi.fn() }
  const { rerender } = render(<SourceSelection page={page} {...props} />)
  choose(/观察记录/)
  expect(screen.getByRole('list').textContent).toContain('甲🧪')
  const updated = { ...note, version: 4, source: { ...note.source, text: '第一个新片段' } }
  rerender(<SourceSelection page={{ items: [updated], nextCursor: null }} {...props} />)
  expect(screen.queryByLabelText('来源原文')).toBeNull()
  expect(screen.getByRole('list').textContent).toContain('本页无法核对原文')
  expect(screen.getByRole('list').textContent).not.toMatch(/甲🧪|新片/)
  expect(props.onChange).not.toHaveBeenCalled()
})
