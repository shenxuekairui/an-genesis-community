// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { StrictMode, type ComponentProps } from 'react'
import { afterEach, expect, test } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { normalizeHeaderKey } from '../../../modules/ingest/index.ts'
import {
  buildBatchCommitPlan, evaluateRawTable, generateClientToken, materializeCommitPayload,
} from '../views/batch/batch-state.ts'
import { createBatchIdentity } from './batch-identity.ts'
import { mapBatchPreview } from './batch-mapping.ts'
import { BatchMappingFields, currentBatchMapping, type BatchMappingDraft } from './BatchMappingFields.tsx'

afterEach(cleanup)

type Props = Omit<ComponentProps<typeof BatchMappingFields>, 'onChange'>
const field = (name: RegExp) => screen.getByRole('combobox', { name }) as HTMLSelectElement
const cancel = () => screen.getByRole('button', { name: '取消映射' }) as HTMLButtonElement
const change = (name: RegExp, value: string) => fireEvent.change(field(name), { target: { value } })

// The host, not the event handler, decides when a proposed draft becomes current.
function mount(rowKind: Props['rowKind'], headers: string[]) {
  let props: Props = { rowKind, headers, contextKey: 1, value: null }
  const changes: (BatchMappingDraft | null)[] = []
  const draw = () => <StrictMode><BatchMappingFields {...props} onChange={next => changes.push(next)} /></StrictMode>
  const view = render(draw())
  expect(changes.length).toBe(0)
  function update(patch: Partial<Props>) {
    const count = changes.length
    props = { ...props, ...patch }
    view.rerender(draw())
    expect(changes.length).toBe(count)
  }
  function choose(name: RegExp, value: string) {
    const count = changes.length
    change(name, value)
    expect(changes.length).toBe(count + 1)
    update({ value: changes[count]! })
  }
  return { update, choose, changes, current: () => currentBatchMapping(props) }
}

test('even a single run column needs explicit host acceptance and cancellation', () => {
  const host = mount('run', ['运行正文'])
  expect(field(/运行正文/).value).toBe('')
  expect(host.current()).toBe(null)
  expect(Boolean(screen.getByRole('status').textContent)).toBe(true)
  change(/运行正文/, '运行正文')
  expect(host.changes.length).toBe(1)
  host.update({})
  expect(field(/运行正文/).value).toBe('')
  expect(host.current()).toBe(null)
  host.update({ value: host.changes[0]! })
  expect(host.current()).toStrictEqual({ rowKind: 'run', body: '运行正文' })
  expect(Boolean(screen.getByRole('status').textContent)).toBe(true)
  expect(cancel().type).toBe('button')
  fireEvent.click(cancel())
  expect(host.changes.length).toBe(2)
  expect(host.changes[1]).toBe(null)
  host.update({ value: null })
  expect(field(/运行正文/).value).toBe('')
  expect(host.current()).toBe(null)
})

test('sample fields reserve their columns until cleared and can be reassigned in either order', () => {
  const host = mount('sample', ['甲', '乙'])
  const reserved = () => Array.from(field(/样品状态/).options).find(option => option.value === '乙')!.disabled
  host.choose(/样品名称/, '乙')
  expect(reserved()).toBe(true)
  expect(host.current()).toBe(null)
  host.choose(/样品状态/, '甲')
  expect(host.current()).toStrictEqual({ rowKind: 'sample', label: '乙', state: '甲' })
  host.choose(/样品名称/, '')
  expect(reserved()).toBe(false)
  expect(host.current()).toBe(null)
  host.choose(/样品状态/, '乙')
  host.choose(/样品名称/, '甲')
  expect(host.current()).toStrictEqual({ rowKind: 'sample', label: '甲', state: '乙' })
})

test('the five named reading controls deliver one exact G11 selection to K3 only after full coverage', () => {
  const { parsed } = evaluateRawTable('量值\t项目\t时点\t标记\t量纲\n−0.00\t电位\t10 min\tquantified\tmV', 'tsv')
  const plan = buildBatchCommitPlan(parsed, 'reading', new Set([2]), new Set(), new Set(), new Set(), false, new Set())
  const payload = materializeCommitPayload(plan, 'reading', generateClientToken('batch'), generateClientToken('op'))
  const { userId, spaceId } = exampleSession
  const ticket = createBatchIdentity({ userId, spaceId, draftId: crypto.randomUUID(), generation: 1 }).prepare(payload)
  const host = mount('reading', payload.rows[0]!.cells.map(cell => cell.header))
  host.choose(/读数状态/, '标记')
  host.choose(/读数名称/, '项目')
  host.choose(/单位/, '量纲')
  host.choose(/原始数值/, '量值')
  expect(host.current()).toBe(null)
  host.choose(/读数时点/, '时点')
  const mapping = host.current()
  if (!mapping) throw new Error('Missing complete reading mapping')
  expect(mapBatchPreview(payload, ticket, mapping)).toStrictEqual({
    batchId: ticket.batchId, rowKind: 'reading', selectedRowIds: ticket.selectedRowIds,
    rows: [{ rowId: ticket.rows[0]!.rowId, changes: { reading: {
      label: '电位', status: 'quantified', timepoint: '10 min', raw: '−0.00', unit: 'mV',
    } } }],
  })
})

test('disabling preserves the visible draft but blocks preview, edits and cancellation', () => {
  const host = mount('run', ['记录'])
  host.choose(/运行正文/, '记录')
  host.update({ disabled: true })
  expect(field(/运行正文/).value).toBe('记录')
  expect(field(/运行正文/).matches(':disabled')).toBe(true)
  expect(cancel().matches(':disabled')).toBe(true)
  expect(host.current()).toBe(null)
  change(/运行正文/, '')
  fireEvent.click(cancel())
  expect(host.changes.length).toBe(1)
  host.update({ disabled: false })
  expect(host.current()).toStrictEqual({ rowKind: 'run', body: '记录' })
})

test('a header reorder, new draft or row kind synchronously clears incompatible choices', () => {
  const headers = ['名称', '状态']
  const host = mount('sample', headers)
  host.choose(/样品名称/, '名称')
  host.choose(/样品状态/, '状态')
  host.update({ headers: [...headers] })
  expect(host.current()).toStrictEqual({ rowKind: 'sample', label: '名称', state: '状态' })
  headers.reverse()
  host.update({ headers })
  expect(host.changes[1]!.headers).toStrictEqual(['名称', '状态'])
  expect(host.current()).toBe(null)
  expect(field(/样品名称/).value).toBe('')
  host.update({ headers: ['名称', '状态'], contextKey: 2 })
  expect(field(/样品状态/).value).toBe('')
  expect(host.current()).toBe(null)
  host.choose(/样品名称/, '名称')
  host.choose(/样品状态/, '状态')
  host.update({ rowKind: 'reading' })
  expect(field(/读数名称/).value).toBe('')
  expect(host.current()).toBe(null)
  host.choose(/读数名称/, '名称')
  host.choose(/读数状态/, '状态')
  expect(host.current()).toStrictEqual({ rowKind: 'reading', label: '名称', status: '状态' })
})

test('unmappable headers show an accessible error without editable controls or implicit callbacks', () => {
  const host = mount('sample', ['名称', '状态'])
  host.choose(/样品名称/, '名称')
  host.choose(/样品状态/, '状态')
  for (const headers of [
    [], ['名称'], ['名称', '名称'], ['名称', ''], ['名称', '状态', '备注'],
    ['名称', ' 状态'], ['名称', 'e\u0301'], ['名称', '\u202e状态'],
  ]) {
    host.update({ headers })
    expect(screen.queryAllByRole('combobox').length).toBe(0)
    expect(Boolean(screen.getByRole('alert').textContent)).toBe(true)
    expect(host.current()).toBe(null)
  }
})

test('G11 normalization can expand a valid header beyond the original cell length limit', () => {
  const body = normalizeHeaderKey('\u0958'.repeat(8193))
  const scope = { rowKind: 'run', contextKey: 1, headers: [body] } as const
  const mapping = currentBatchMapping({ ...scope, value: { ...scope, fields: { body } } })
  expect(mapping).toStrictEqual({ rowKind: 'run', body })
})

test('a duplicate, removed or inaccessible column invalidates the whole previous draft', () => {
  const host = mount('sample', ['甲', '乙'])
  host.choose(/样品名称/, '甲')
  host.choose(/样品状态/, '乙')
  const valid = host.changes[1]!
  const unreadable = Object.defineProperty(['甲', '乙'], 0, { get() { throw new Error('stale column') } })
  // React development diagnostics may inspect props. Test the pure guard before rendering such a draft.
  expect(currentBatchMapping({ ...valid, value: { ...valid, headers: unreadable } })).toBe(null)
  for (const value of [
    { ...valid, fields: { label: '甲', state: '甲' } },
    { ...valid, fields: { label: '甲', state: '丙' } },
    { ...valid, fields: { ...valid.fields, unit: '甲' } },
    { ...valid, headers: ['甲'] },
  ]) {
    host.update({ value })
    expect(host.current()).toBe(null)
    expect(field(/样品名称/).value).toBe('')
    expect(field(/样品状态/).value).toBe('')
    expect(screen.getByRole('alert').textContent?.includes('重新分配')).toBe(true)
  }
  host.choose(/样品状态/, '乙')
  expect(host.changes.at(-1)!.fields).toStrictEqual({ state: '乙' })
})

test('covering every reading column with optional fields cannot replace the required pair', () => {
  const host = mount('reading', ['__proto__', 'constructor'])
  host.choose(/原始数值/, '__proto__')
  host.choose(/单位/, 'constructor')
  expect(host.current()).toBe(null)
  expect(screen.getByRole('status').textContent?.includes('读数名称、读数状态')).toBe(true)
  host.choose(/原始数值/, '')
  host.choose(/单位/, '')
  host.choose(/读数名称/, 'constructor')
  host.choose(/读数状态/, '__proto__')
  expect(host.current()).toStrictEqual({ rowKind: 'reading', label: 'constructor', status: '__proto__' })
})

test('native controls expose complete header text, keyboard focus and cancellation across generations', async () => {
  const user = userEvent.setup()
  const headers = ['=项目\t甲', '=项目\n甲']
  const host = mount('sample', headers)
  const first = field(/样品名称/)
  await user.tab()
  expect(document.activeElement === first).toBe(true)
  expect(first.getAttribute('aria-required')).toBe('true')
  expect(first.options[1]!.textContent).toBe('第 1 列 · ' + headers[0])
  expect(first.options[2]!.textContent).toBe('第 2 列 · ' + headers[1])
  await user.selectOptions(first, headers[1]!)
  host.update({ value: host.changes[0]! })
  await user.tab()
  expect(document.activeElement === field(/样品状态/)).toBe(true)
  cancel().focus()
  await user.keyboard('{Enter}')
  expect(host.changes[1]).toBe(null)
  host.update({ contextKey: 2 })
  expect(first.isConnected).toBe(false)
  fireEvent.change(first, { target: { value: headers[0] } })
  expect(host.changes.length).toBe(2)
  expect(field(/样品名称/).value).toBe('')
})
