// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { StrictMode, Suspense, useLayoutEffect, type ComponentProps } from 'react'
import { afterEach, expect, test } from 'vitest'
import { previewCounts, type BatchPreview, type BatchPreviewRequest } from '../../../contracts/batches.ts'
import { exampleSession } from '../../../contracts/examples.ts'
import { evaluateRawTable } from '../views/batch/batch-state.ts'
import { batchPreviewClient } from './batch-preview-client.ts'
import { BatchPreviewPanel } from './BatchPreviewPanel.tsx'

afterEach(cleanup)

type Props = ComponentProps<typeof BatchPreviewPanel>
type Draft = NonNullable<Props['draft']>
type Call = { path: string, body: BatchPreviewRequest, signal: AbortSignal, reply: (value: unknown) => void }

const samples = '状态\t名称\n常温\t同名\n未选\t对照\n冷藏\t同名'
const text = () => document.body.textContent ?? ''
const button = (name: string) => screen.getByRole('button', { name })
const select = (name: RegExp) => screen.getByRole('combobox', { name }) as HTMLSelectElement
const choose = (name: RegExp, value: string) => fireEvent.change(select(name), { target: { value } })

function session({ userId, spaceId, generation }: Props['scope']) {
  const calls: Call[] = []
  const lifetime = new AbortController()
  const client = batchPreviewClient((path, { body, signal }) => {
    return new Promise(resolve => calls.push({ path, body, signal, reply: resolve }))
  }, () => {}, lifetime.signal, code => Object.assign(new Error(code), { code }))
  return { client: { ...client, owner: { userId, spaceId, generation }, signal: lifetime.signal }, calls, lifetime }
}

async function complete({ body, reply }: Call, invalid = -1) {
  const { rowKind, batchId, rows } = body
  const result: BatchPreview = {
    batchId, rowKind, canCommit: invalid < 0, counts: previewCounts(rowKind, invalid < 0 ? rows.length : 0),
    rows: rows.map(({ rowId }, i) => i === invalid
      ? { rowId, status: 'invalid', error: 'INVALID_INPUT' } : { rowId, status: 'ready' }),
  }
  await act(async () => reply(result))
}

function draft(scope: Props['scope'], rawText = samples, rowKind: Draft['rowKind'] = 'sample'): Draft {
  return {
    ...evaluateRawTable(rawText, 'tsv'), scope, rawText, format: 'tsv', rowKind,
    selectedRowNumbers: [2, 4], committedRowNumbers: [],
  }
}

function mount(rawText = samples, rowKind: Draft['rowKind'] = 'sample') {
  const { userId, spaceId } = exampleSession
  const scope = { userId, spaceId, draftId: crypto.randomUUID(), generation: 1 }
  const initial = draft(scope, rawText, rowKind)
  const { client, calls } = session(scope)
  let props: Props = { scope, client, draft: initial }
  // Observe the first committed DOM, before passive effects can mask a stale result.
  const commits: string[] = []
  function Host() {
    useLayoutEffect(() => { commits.push(text()) })
    return <BatchPreviewPanel {...props} />
  }
  const draw = () => <StrictMode><Host /></StrictMode>
  const view = render(draw())
  function update(patch: Partial<Props>) {
    props = { ...props, ...patch }
    commits.length = 0
    view.rerender(draw())
    return commits[0]!
  }
  return { initial, scope, calls, update, unmount: view.unmount }
}

function reviewSamples() {
  choose(/样品名称/, '名称')
  choose(/样品状态/, '状态')
  fireEvent.click(button('复核所选行'))
}

function send() {
  fireEvent.click(button('确认预检'))
}

const line = (n: number) => screen.getAllByRole('listitem')
  .find(item => item.textContent?.includes('第 ' + n + ' 行'))!.textContent!

test('reviews only selected G11 rows and sends the exact two visible identities once', async () => {
  const h = mount()
  reviewSamples()
  const first = line(2), last = line(4)
  expect(first.includes('常温') && last.includes('冷藏')).toBe(true)
  expect(screen.getAllByRole('listitem').some(li => li.textContent?.includes('第 3 行'))).toBe(false)
  expect(h.calls.length).toBe(0)
  const confirm = button('确认预检')
  act(() => {
    fireEvent.click(confirm)
    fireEvent.click(confirm)
  })
  expect(h.calls.length).toBe(1)
  const call = h.calls[0]!
  const { batchId, rows } = call.body
  const a = rows[0]!.rowId, b = rows[1]!.rowId
  expect(first.includes(a) && last.includes(b) && a !== b).toBe(true)
  expect(call.path).toBe('/batches/preview')
  expect(call.body).toStrictEqual({
    batchId, rowKind: 'sample', selectedRowIds: [a, b], rows: [
      { rowId: a, changes: { label: '同名', state: '常温' } },
      { rowId: b, changes: { label: '同名', state: '冷藏' } },
    ],
  })
  await complete(call)
  expect(text().includes('预检通过')).toBe(true)
  expect(line(2).includes(a) && line(4).includes(b)).toBe(true)
  h.update({ draft: structuredClone(h.initial), scope: { ...h.scope } })
  expect(text().includes('预检通过')).toBe(true)
  expect(h.calls.length).toBe(1)
  const changed = h.update({ scope: { ...h.scope, userId: crypto.randomUUID() } })
  expect(changed.includes('预检通过') || changed.includes(a) || changed.includes('冷藏')).toBe(false)
})

test('changing a mapping or selection invalidates review, changing a cell hides success on first paint', async () => {
  const h = mount()
  reviewSamples()
  fireEvent.click(button('取消映射'))
  expect(screen.queryByRole('button', { name: '确认预检' })).toBe(null)
  reviewSamples()
  h.update({ draft: { ...h.initial, selectedRowNumbers: [4] } })
  expect(screen.queryByRole('button', { name: '确认预检' })).toBe(null)
  expect(h.calls.length).toBe(0)
  reviewSamples()
  send()
  const call = h.calls[0]!
  expect(call.body.rows.length).toBe(1)
  await complete(call)
  expect(text().includes('预检通过')).toBe(true)
  const edited = draft(h.scope, samples.replace('冷藏', '冷冻'))
  const first = h.update({ draft: { ...edited, selectedRowNumbers: [4] } })
  expect(first.includes('预检通过') || first.includes(call.body.rows[0]!.rowId)).toBe(false)
  expect(h.calls.length).toBe(1)
})

test('an old draft cannot cross users, and a late success cannot approve the next review', async () => {
  const h = mount()
  reviewSamples()
  send()
  const old = h.calls[0]!
  const scope = { ...h.scope, userId: crypto.randomUUID() }
  const next = session(scope)
  const first = h.update({ scope, client: next.client })
  expect(first.includes('冷藏') || first.includes(old.body.rows[0]!.rowId)).toBe(false)
  expect(old.signal.aborted).toBe(true)
  h.update({ draft: draft(scope) })
  expect(select(/样品名称/).value).toBe('')
  reviewSamples()
  await complete(old)
  expect(text().includes('预检通过')).toBe(false)
  expect(next.calls.length).toBe(0)
  send()
  const current = next.calls[0]!
  expect(current.body.batchId === old.body.batchId).toBe(false)
  await complete(current)
  expect(text().includes('预检通过')).toBe(true)
  act(() => next.lifetime.abort())
  expect(text().includes('预检通过') || text().includes(current.body.rows[0]!.rowId)).toBe(false)
})

test('a cancelled request cannot settle its replacement or remove the replacement cancel action', async () => {
  const h = mount()
  reviewSamples()
  send()
  const old = h.calls[0]!
  fireEvent.click(button('取消预检'))
  expect(old.signal.aborted).toBe(true)
  send()
  expect(h.calls.length).toBe(2)
  expect(h.calls[1]!.body).toStrictEqual(old.body)
  await complete(old)
  expect(text().includes('预检通过')).toBe(false)
  expect(button('取消预检').matches(':disabled')).toBe(false)
  await complete(h.calls[1]!)
  expect(text().includes('预检通过')).toBe(true)
})

test('a selected non-detection with explicit zero blocks the whole reading preview', async () => {
  const h = mount('项目\t状态\t量值\n电位\tpending\t\n对照\tpending\t\n浓度\tnot_detected\t0', 'reading')
  choose(/读数名称/, '项目')
  choose(/读数状态/, '状态')
  choose(/原始数值/, '量值')
  fireEvent.click(button('复核所选行'))
  send()
  const call = h.calls[0]!
  expect(call.body.rows[1]!.changes).toStrictEqual({ reading: { label: '浓度', status: 'not_detected', raw: '0' } })
  await complete(call, 1)
  expect(text().includes('未通过预检')).toBe(true)
  expect(line(2).includes('行值有效')).toBe(true)
  expect(line(4).includes('行值无效') && line(4).includes(call.body.rows[1]!.rowId)).toBe(true)
  expect(text().includes('预计新增运行 0、样品 0、读数 0')).toBe(true)
})

test('keeps parse errors and unselected lines apart from the exact reviewed run values', async () => {
  const h = mount('记录\n"001.20"\n错列\t多余\n后续\n未选择的正文', 'run')
  h.update({ draft: { ...h.initial, selectedRowNumbers: [2, 3, 4] } })
  expect(screen.getByRole('alert').textContent?.includes('第 3 行')).toBe(true)
  expect(text().includes('未送验的行号为 5')).toBe(true)
  choose(/运行正文/, '记录')
  fireEvent.click(button('复核所选行'))
  expect(line(2).includes('"001.20"')).toBe(true)
  expect(text().includes('未选择的正文')).toBe(false)
  send()
  const call = h.calls[0]!
  expect(call.body.rows.map(r => r.changes)).toStrictEqual([{ body: '001.20' }, { body: '后续' }])
  expect(line(4).includes(call.body.rows[1]!.rowId)).toBe(true)
  await complete(call)
  expect(text().includes('预计新增运行 2、样品 0、读数 0')).toBe(true)
})

test('unselected input edits and A-B-A transitions revoke review even when selected values are identical', async () => {
  const h = mount()
  reviewSamples()
  send()
  const first = h.calls[0]!
  h.update({ draft: draft(h.scope, samples.replace('对照', '改名')) })
  expect(first.signal.aborted).toBe(true)
  h.update({ draft: h.initial })
  expect(screen.queryByRole('button', { name: '确认预检' })).toBe(null)
  reviewSamples()
  send()
  const next = h.calls[1]!
  expect(next.body).toStrictEqual(first.body)
  await complete(next)
  await act(async () => first.reply({ message: 'PRIVATE_LATE' }))
  expect(text().includes('预检通过')).toBe(true)
  expect(screen.queryByRole('alert')).toBe(null)
  h.update({ disabled: true })
  expect(text().includes('预检通过') || text().includes('冷藏')).toBe(false)
})

test('rejects previously committed, inconsistent or cross-session drafts and ignores a detached client', async () => {
  const h = mount()
  const forged = structuredClone(h.initial)
  forged.parsed.rows[0]![0]!.text = '替换值'
  for (const candidate of [
    forged, { ...h.initial, validInputMatch: false }, { ...h.initial, committedRowNumbers: [3] },
    { ...h.initial, selectedRowNumbers: [2, 2] }, { ...h.initial, selectedRowNumbers: [2, 5] },
  ]) {
    h.update({ draft: candidate })
    expect(screen.queryByRole('button', { name: '复核所选行' })).toBe(null)
  }
  const scope = { ...h.scope, generation: 2 }
  h.update({ scope, draft: draft(scope) })
  expect(screen.queryByRole('button', { name: '复核所选行' })).toBe(null)
  const current = session(scope)
  h.update({ client: current.client })
  reviewSamples()
  send()
  expect(h.calls.length).toBe(0)
  const call = current.calls[0]!
  h.unmount()
  expect(call.signal.aborted).toBe(true)
  await complete(call)
  expect(text().includes('预检通过')).toBe(false)
})

test('a wrong row identity is never shown as success, and session expiry removes private review data', async () => {
  const h = mount()
  reviewSamples()
  send()
  const { body, reply } = h.calls[0]!
  await act(async () => reply({
    batchId: body.batchId, rowKind: body.rowKind, canCommit: true, counts: previewCounts('sample', 2),
    rows: body.rows.toReversed().map(({ rowId }) => ({ rowId, status: 'ready' })),
  }))
  expect(text().includes('预检通过')).toBe(false)
  expect(screen.getByRole('alert').textContent?.includes('未取得有效预检结果')).toBe(true)
  h.update({ client: { ...session(h.scope).client, preview: async () => { throw new Error('SESSION_EXPIRED') } } })
  reviewSamples()
  await act(async () => send())
  expect(text().includes('冷藏') || text().includes('SESSION_EXPIRED')).toBe(false)
  expect(screen.queryByRole('button', { name: '确认预检' })).toBe(null)
})

test('G11-07 a Suspense-hidden precheck can immediately retry without an old result unlocking the new request', async () => {
  const { userId, spaceId } = exampleSession
  const scope = { userId, spaceId, draftId: crypto.randomUUID(), generation: 1 }
  const { client, calls } = session(scope)
  const props = { scope, client, draft: draft(scope) }
  const block = new Promise<void>(() => {})
  function Gate({ hidden }: { hidden: boolean }) {
    if (hidden) throw block
    return null
  }
  const draw = (hidden: boolean) => <StrictMode><Suspense fallback={<p>已隐藏</p>}>
    <BatchPreviewPanel {...props} /><Gate hidden={hidden} />
  </Suspense></StrictMode>
  const page = render(draw(false))
  reviewSamples()
  send()
  page.rerender(draw(true))
  expect(calls[0]!.signal.aborted).toBe(true)
  page.rerender(draw(false))
  send()
  expect(calls[1]!.body).toEqual(calls[0]!.body)
  await complete(calls[0]!)
  expect(screen.queryByText('送验行预检通过')).toBeNull()
  expect(button('取消预检')).toBeTruthy()
  await complete(calls[1]!)
  expect(screen.getByText('送验行预检通过')).toBeTruthy()
})
