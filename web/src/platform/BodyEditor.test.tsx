// @vitest-environment jsdom
import { CapacitorException } from '@capacitor/core'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode, type ComponentProps } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import type { RecordDetail } from '../../../contracts/records.ts'
import { exampleSession } from '../../../contracts/examples.ts'
import type { BodyChange } from './body-edits.ts'
import { BodyEditor } from './BodyEditor.tsx'
import { openDeviceDrafts } from './device-drafts.ts'

const edit = vi.hoisted(() => ({ read: vi.fn(), send: vi.fn() }))
vi.mock('./body-edits.ts', () => ({ currentBodyEdit: edit.read, sendBodyEdit: edit.send }))
afterEach(() => { cleanup(); vi.resetAllMocks() })

type Props = ComponentProps<typeof BodyEditor>
const uuid = () => crypto.randomUUID()
const now = '2026-12-25T09:00:00.000Z'
const first: RecordDetail = {
  recordId: uuid(), revisionId: uuid(), version: 1, createdAt: now, modifiedAt: now,
  kind: 'note', body: '合成原文', sourceRefs: [{ sourceId: uuid(), version: 1 }],
  occurred: { localDate: null, precision: 'unknown' },
  execution: 'draft', sections: {}, relatedIds: [], events: [], filing: 'unfiled', mergedInto: null, mergedIds: [],
}
const latest = { ...first, revisionId: uuid(), version: 2, body: '电脑合成修改' }
const pending: BodyChange = {
  baseVersion: 1, baseRevisionId: first.revisionId, body: '手机合成修改', state: 'pending',
}
const conflict = { ...pending, state: 'conflict' }
const body = '  合成修改\n第二行  '

function setup() {
  const owner = new AbortController()
  const props: Props = {
    store: { generation: uuid() } as Props['store'], signal: owner.signal,
    row: { recordId: first.recordId, version: 17, operationId: uuid(), draftId: uuid(), state: 'confirmed', notBefore: 0 },
    versions: [first, latest], onExpired: vi.fn(), onRefresh: vi.fn(),
  }
  return { props, owner }
}

async function enter() {
  fireEvent.click(await screen.findByText('编辑最新正文'))
  const field = screen.getByRole('textbox') as HTMLTextAreaElement
  expect(field.value).toBe(latest.body)
  fireEvent.change(field, { target: { value: body } })
  return field
}

test.each([null, { ...pending, state: 'confirmed' }])(
  'explicit edits use the latest revision once and preserve whitespace, local status %o', async local => {
    const { props } = setup()
    let resolve!: () => void
    edit.read.mockResolvedValue(local)
    edit.send.mockImplementation(() => new Promise<void>(done => { resolve = done }))
    render(<StrictMode><BodyEditor {...props} /></StrictMode>)
    await screen.findByText('编辑最新正文')
    expect(edit.read).toHaveBeenCalledTimes(1)
    expect(edit.read).toHaveBeenCalledWith(props.store, props.row, expect.any(AbortSignal))
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByText(/来源引用保持不变/)).toBeTruthy()
    expect(edit.send).not.toHaveBeenCalled()
    const field = await enter()
    const submit = screen.getByText('发送正文修改')
    act(() => { fireEvent.click(submit); fireEvent.click(submit) })
    expect(field.readOnly).toBe(true)
    expect(edit.send).toHaveBeenCalledTimes(1)
    expect(edit.send).toHaveBeenCalledWith(props.store, props.row, 2, latest.revisionId, body, expect.any(AbortSignal))
    expect(props.onRefresh).not.toHaveBeenCalled()
    await act(async () => resolve())
    expect(props.onRefresh).toHaveBeenCalledTimes(1)
  },
)

test.each([['COMMAND_TOO_LARGE', /正文过长/], ['STORAGE_FULL', /本机空间不足/]] as const)(
  '%s preserves unsent text while showing a specific, safe error', async (code, message) => {
    const { props } = setup()
    edit.read.mockResolvedValue(null)
    edit.send.mockRejectedValue(new Error(code))
    render(<BodyEditor {...props} />)
    const field = await enter()
    fireEvent.click(screen.getByText('发送正文修改'))
    await screen.findByText(message)
    await waitFor(() => expect(field.readOnly).toBe(false))
    expect(field.value).toBe(body)
    expect(props.onRefresh).not.toHaveBeenCalled()
  },
)

test('an unacknowledged change can only replay its exact original baseline and text', async () => {
  const { props } = setup()
  edit.read.mockResolvedValue(pending)
  edit.send.mockRejectedValueOnce(new Error('native-sensitive-message')).mockResolvedValueOnce(undefined)
  render(<BodyEditor {...props} />)
  await screen.findByText(pending.body)
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByText('编辑最新正文')).toBeNull()
  expect(edit.send).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('重试原修改'))
  await waitFor(() => expect(edit.read).toHaveBeenCalledTimes(2))
  expect(screen.queryByText(/native-sensitive-message/)).toBeNull()
  expect(props.onRefresh).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('重试原修改'))
  await waitFor(() => expect(props.onRefresh).toHaveBeenCalledTimes(1))
  for (const index of [1, 2]) {
    expect(edit.send).toHaveBeenNthCalledWith(index, props.store, props.row, 1, first.revisionId,
      pending.body, expect.any(AbortSignal))
  }
})

test('a matching conflict after replay replaces the unknown receipt and retains the local copy', async () => {
  const { props } = setup()
  edit.read.mockResolvedValueOnce(pending).mockResolvedValueOnce(conflict)
  edit.send.mockRejectedValueOnce(new CapacitorException('VERSION_CONFLICT'))
  render(<BodyEditor {...props} />)
  fireEvent.click(await screen.findByText('重试原修改'))
  await screen.findByText('手工合并正文')
  expect(screen.getByRole('alert').textContent).toContain('电脑端已有其他修改')
  expect(screen.getByText(pending.body)).toBeTruthy()
  expect(screen.queryByText('重试原修改')).toBeNull()
  expect(edit.send).toHaveBeenCalledTimes(1)
  expect(props.onRefresh).not.toHaveBeenCalled()
})

test('conflict cannot merge until refresh delivers a newer version with the original baseline', async () => {
  const { props } = setup()
  edit.read.mockResolvedValue(conflict)
  const view = render(<BodyEditor {...props} versions={[first]} />)
  fireEvent.click(await screen.findByText('刷新电脑端版本后再合并'))
  expect(props.onRefresh).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('手工合并正文')).toBeNull()
  view.rerender(<BodyEditor {...props} />)
  const merge = await screen.findByText('手工合并正文')
  for (const value of [first.body, pending.body, latest.body]) expect(screen.getByText(value)).toBeTruthy()
  fireEvent.click(merge)
  const field = screen.getByRole('textbox') as HTMLTextAreaElement
  expect(field.value).toBe(latest.body)
  fireEvent.change(field, { target: { value: '合并中' } })
  const approve = screen.getByRole('checkbox', { name: /核对电脑端第 2 版/ })
  const submit = screen.getByText('发送合并正文')
  fireEvent.click(submit)
  expect(edit.send).not.toHaveBeenCalled()
  fireEvent.click(approve)
  fireEvent.change(field, { target: { value: body } })
  expect((approve as HTMLInputElement).checked).toBe(false)
  expect(submit.hasAttribute('disabled')).toBe(true)
  fireEvent.click(approve)
  fireEvent.click(submit)
  await waitFor(() => expect(props.onRefresh).toHaveBeenCalledTimes(2))
  expect(edit.send).toHaveBeenCalledWith(props.store, props.row, 2, latest.revisionId, body, expect.any(AbortSignal))
})

test('mismatched baseline revision cannot be used to approve a merge', async () => {
  const { props } = setup()
  edit.read.mockResolvedValue({ ...conflict, baseRevisionId: uuid() })
  render(<BodyEditor {...props} />)
  await screen.findByText('无法核实基线原文')
  expect(screen.queryByText('手工合并正文')).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
})

test('lost acknowledgement and failed local check preserve input without enabling a second command', async () => {
  const { props } = setup()
  edit.read.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('sensitive-native-data'))
    .mockResolvedValueOnce({ ...pending, baseVersion: 2, baseRevisionId: latest.revisionId, body })
  edit.send.mockRejectedValue(new Error('sensitive-send-data'))
  render(<BodyEditor {...props} />)
  const field = await enter()
  fireEvent.click(screen.getByText('发送正文修改'))
  const check = await screen.findByText('重新核对本机修改')
  expect(field.value).toBe(body)
  expect(field.readOnly).toBe(true)
  expect(document.body.textContent).not.toMatch(/sensitive-|已保存/)
  expect(screen.getByText('发送正文修改').hasAttribute('disabled')).toBe(true)
  fireEvent.click(check)
  await screen.findByText('重试原修改')
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.getByText('合成修改 第二行').textContent).toBe(body)
  expect(edit.send).toHaveBeenCalledTimes(1)
  expect(props.onRefresh).not.toHaveBeenCalled()
})

test('a rejected edit rechecks the local conflict and blocks overwrite of the stale snapshot', async () => {
  const { props } = setup()
  edit.read.mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...conflict, baseVersion: 2, baseRevisionId: latest.revisionId, body })
  edit.send.mockRejectedValue(new Error('VERSION_CONFLICT'))
  render(<BodyEditor {...props} />)
  await enter()
  fireEvent.click(screen.getByText('发送正文修改'))
  await screen.findByText('刷新电脑端版本后再合并')
  expect(screen.queryByText(/未收到本次修改/)).toBeNull()
  expect(screen.getByText('合成修改 第二行').textContent).toBe(body)
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(edit.send).toHaveBeenCalledTimes(1)
  expect(props.onRefresh).not.toHaveBeenCalled()
})

test.each([
  new Error('SESSION_EXPIRED'), new Error('STALE_SESSION'),
  new CapacitorException('SESSION_EXPIRED'), new CapacitorException('STALE_SESSION'),
])('a live $message locks the editor (case %#)', async error => {
  const { props } = setup()
  if (error.message === 'SESSION_EXPIRED') edit.read.mockRejectedValue(error)
  else {
    edit.read.mockResolvedValue(null)
    edit.send.mockRejectedValue(error)
  }
  render(<BodyEditor {...props} />)
  if (error.message === 'STALE_SESSION') {
    await enter()
    fireEvent.click(screen.getByText('发送正文修改'))
  }
  await waitFor(() => expect(props.onExpired).toHaveBeenCalledTimes(1))
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(edit.read).toHaveBeenCalledTimes(1)
  expect(props.onRefresh).not.toHaveBeenCalled()
})

test.each(['account', 'abort', 'revision', 'close'])('%s discards pending callbacks and sensitive text', async mode => {
  const { props, owner } = setup()
  const next = setup().props
  let finish!: () => void
  edit.read.mockResolvedValue(null)
  edit.send.mockImplementation(() => new Promise<void>((resolve, reject) => {
    finish = () => mode === 'account' ? reject(new Error('SESSION_EXPIRED')) : resolve()
  }))
  const view = render(<BodyEditor {...props} />)
  await enter()
  fireEvent.click(screen.getByText('发送正文修改'))
  const request = edit.send.mock.calls[0]![5] as AbortSignal
  if (mode === 'account') view.rerender(<BodyEditor {...next} />)
  if (mode === 'abort') act(() => owner.abort())
  if (mode === 'close') view.unmount()
  if (mode === 'revision') {
    const third = { ...latest, revisionId: uuid(), version: 3 }
    view.rerender(<BodyEditor {...props} versions={[first, latest, third]} />)
  }
  expect(request.aborted).toBe(true)
  await act(async () => finish())
  expect(screen.queryByRole('textbox')).toBeNull()
  for (const account of [props, next]) {
    expect(account.onExpired).not.toHaveBeenCalled()
    expect(account.onRefresh).not.toHaveBeenCalled()
  }
})

const rejected: BodyChange = { ...pending, state: 'rejected' }

test.each(['abort', 'revoked'])('a real draft store can be rendered safely after %s', async reason => {
  const { props, owner } = setup()
  let allowed = true
  const store = await openDeviceDrafts(exampleSession, () => allowed && !owner.signal.aborted, {
    bind: async () => ({ generation: uuid() }),
    save: vi.fn(), history: vi.fn(), pending: vi.fn(), recover: vi.fn(), ids: vi.fn(),
  })
  edit.read.mockResolvedValue(null)
  const view = render(<BodyEditor {...props} store={store} />)
  await enter()
  if (reason === 'abort') act(() => owner.abort())
  else allowed = false
  expect(() => store.generation).toThrow('STALE_SESSION')
  view.rerender(<BodyEditor {...props} store={store} />)
  view.rerender(<BodyEditor {...props} store={store} />)
  expect(view.container.textContent).toBe('')
  expect(props.onExpired).toHaveBeenCalledTimes(reason === 'abort' ? 0 : 1)
  expect(edit.read).toHaveBeenCalledTimes(1)
  expect(edit.send).not.toHaveBeenCalled()
})

test('a locally confirmed edit after a lost receipt blocks old-version sends until the desktop refresh', async () => {
  const { props } = setup()
  const dirty = vi.fn()
  const confirmed = { state: 'confirmed', baseVersion: latest.version, baseRevisionId: latest.revisionId, body }
  edit.read.mockResolvedValueOnce(null).mockResolvedValue(confirmed)
  edit.send.mockRejectedValueOnce(new Error('EDIT_UNAVAILABLE'))
  const view = render(<BodyEditor {...props} onDirty={dirty} />)
  await enter()
  expect(dirty).toHaveBeenLastCalledWith(true)
  fireEvent.click(screen.getByText('发送正文修改'))
  const refresh = await screen.findByText('刷新电脑端版本')
  expect(dirty).toHaveBeenLastCalledWith(false)
  expect(screen.queryByText(/未收到本次修改/)).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByText('编辑最新正文')).toBeNull()
  fireEvent.click(refresh)
  expect(props.onRefresh).toHaveBeenCalledTimes(1)
  expect(edit.send).toHaveBeenCalledTimes(1)
  const third = { ...latest, revisionId: uuid(), version: 3, body }
  view.rerender(<BodyEditor {...props} versions={[first, latest, third]} onDirty={dirty} />)
  fireEvent.click(await screen.findByText('编辑最新正文'))
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(body)
  expect(edit.send).toHaveBeenCalledTimes(1)
})

test.each(['revision', 'body'])('a confirmed change with a different %s cannot consume unacknowledged input', async field => {
  const { props } = setup()
  const dirty = vi.fn()
  edit.read.mockResolvedValueOnce(null).mockResolvedValue({
    state: 'confirmed', baseVersion: latest.version,
    baseRevisionId: field === 'revision' ? uuid() : latest.revisionId,
    body: field === 'body' ? '另一份已确认修改' : body,
  })
  edit.send.mockRejectedValueOnce(new Error('EDIT_UNAVAILABLE'))
  render(<BodyEditor {...props} onDirty={dirty} />)
  await enter()
  fireEvent.click(screen.getByText('发送正文修改'))
  expect((await screen.findByText('合成修改 第二行')).textContent).toBe(body)
  expect(dirty).toHaveBeenLastCalledWith(true)
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByText('刷新电脑端版本')).toBeNull()
  expect(props.onRefresh).not.toHaveBeenCalled()
  expect(edit.send).toHaveBeenCalledTimes(1)
})

test.each([
  ['pending', latest.revisionId, '重试原修改'],
  ['conflict', latest.revisionId, '刷新电脑端版本后再合并'],
  ['rejected', uuid(), '刷新电脑端版本'],
] as const)('a different %s command cannot overwrite an unsaved correction', async (state, baseRevisionId, action) => {
  const { props } = setup()
  const dirty = vi.fn()
  edit.read.mockResolvedValueOnce(null).mockResolvedValue({ ...pending, state, baseVersion: 2, baseRevisionId })
  edit.send.mockRejectedValueOnce(new Error('EDIT_PENDING'))
  render(<BodyEditor {...props} onDirty={dirty} />)
  await enter()
  await act(async () => { fireEvent.click(screen.getByText('发送正文修改')) })
  expect(screen.getByText('合成修改 第二行').textContent).toBe(body)
  expect(screen.getByText(pending.body)).toBeTruthy()
  if (state === 'pending') {
    const retry = screen.getByRole('button', { name: action })
    expect(retry.matches(':disabled')).toBe(true)
    fireEvent.click(retry)
    expect(screen.getByText('合成修改 第二行').textContent).toBe(body)
  } else {
    expect(screen.queryByRole('button', { name: action })).toBeNull()
  }
  expect(screen.getByText(/先复制保留/)).toBeTruthy()
  expect(dirty).toHaveBeenLastCalledWith(true)
  expect(props.onRefresh).not.toHaveBeenCalled()
  expect(edit.send).toHaveBeenCalledOnce()
})

test.each(['pending', 'rejected'])('an earlier %s edit with identical text does not acknowledge a new baseline', async state => {
  const { props } = setup()
  const dirty = vi.fn()
  edit.read.mockResolvedValueOnce(null).mockResolvedValue({ ...pending, state, body })
  edit.send.mockRejectedValueOnce(new Error('EDIT_PENDING'))
  render(<BodyEditor {...props} onDirty={dirty} />)
  await enter()
  await act(async () => { fireEvent.click(screen.getByText('发送正文修改')) })
  expect(screen.getByText('上次输入')).toBeTruthy()
  expect(screen.getByText(/所依据的版本不同/)).toBeTruthy()
  expect(screen.getByText('合成修改 第二行').textContent).toBe(body)
  expect(dirty).toHaveBeenLastCalledWith(true)
  expect(props.onRefresh).not.toHaveBeenCalled()
  expect(edit.send).toHaveBeenCalledOnce()
})

test('opening an older competing conflict for a manual merge keeps the unsaved input and requires approval', async () => {
  const { props } = setup()
  const dirty = vi.fn()
  edit.read.mockResolvedValueOnce(null).mockResolvedValue(conflict)
  edit.send.mockRejectedValueOnce(new Error('EDIT_PENDING'))
  render(<BodyEditor {...props} onDirty={dirty} />)
  await enter()
  await act(async () => { fireEvent.click(screen.getByText('发送正文修改')) })
  expect(screen.getByText('合成修改 第二行').textContent).toBe(body)
  fireEvent.click(screen.getByRole('button', { name: '手工合并正文' }))
  expect((screen.getByLabelText('合并后的正文') as HTMLTextAreaElement).value).toBe(body)
  expect(screen.getByText(pending.body)).toBeTruthy()
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
  expect((screen.getByText('发送合并正文') as HTMLButtonElement).disabled).toBe(true)
  expect(dirty).toHaveBeenLastCalledWith(true)
  expect(props.onRefresh).not.toHaveBeenCalled()
  expect(edit.send).toHaveBeenCalledOnce()
})

test('a confirmation ahead of the displayed revision offers refresh, never an edit or retry', async () => {
  const { props } = setup()
  edit.read.mockResolvedValue({ ...pending, baseVersion: 3, baseRevisionId: uuid(), state: 'confirmed' })
  render(<BodyEditor {...props} />)
  fireEvent.click(await screen.findByText('刷新电脑端版本'))
  expect(screen.getAllByRole('button')).toHaveLength(1)
  expect(edit.send).not.toHaveBeenCalled()
  expect(props.onRefresh).toHaveBeenCalledTimes(1)
})

test('verified rejection keeps the local copy, requires a deliberate correction and reports unsent changes', async () => {
  const { props } = setup()
  const dirty = vi.fn()
  edit.read.mockResolvedValue(rejected)
  const view = render(<BodyEditor {...props} versions={[first]} onDirty={dirty} />)
  await screen.findByText(/服务器已拒绝/)
  expect(screen.getByText(rejected.body)).toBeTruthy()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByText('重试原修改')).toBeNull()
  expect(screen.queryByText('编辑最新正文')).toBeNull()
  expect(edit.send).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('改正被拒绝的正文'))
  const field = screen.getByLabelText('改正后的正文') as HTMLTextAreaElement
  expect(field.value).toBe(rejected.body)
  expect(dirty).toHaveBeenLastCalledWith(false)
  const send = screen.getByText('发送正文修改')
  expect(send.hasAttribute('disabled')).toBe(true)
  fireEvent.change(field, { target: { value: body } })
  expect(dirty).toHaveBeenLastCalledWith(true)
  expect(screen.getByText(rejected.body)).toBeTruthy()
  fireEvent.change(field, { target: { value: rejected.body } })
  expect(dirty).toHaveBeenLastCalledWith(false)
  fireEvent.click(send)
  expect(edit.send).not.toHaveBeenCalled()
  fireEvent.change(field, { target: { value: body } })
  fireEvent.click(send)
  await waitFor(() => expect(props.onRefresh).toHaveBeenCalledTimes(1))
  expect(edit.send).toHaveBeenCalledExactlyOnceWith(props.store, props.row, first.version, first.revisionId,
    body, expect.any(AbortSignal))
  view.unmount()
  expect(dirty).toHaveBeenLastCalledWith(false)
})

test('a newer revision requires a three-way comparison and explicit approval even after a rejection', async () => {
  const { props } = setup()
  edit.read.mockResolvedValue(rejected)
  render(<BodyEditor {...props} />)
  const merge = await screen.findByText('手工合并正文')
  for (const value of [first.body, rejected.body, latest.body]) expect(screen.getByText(value)).toBeTruthy()
  expect(screen.queryByText('改正被拒绝的正文')).toBeNull()
  fireEvent.click(merge)
  const field = screen.getByLabelText('合并后的正文')
  const approve = screen.getByRole('checkbox')
  const submit = screen.getByText('发送合并正文')
  fireEvent.change(field, { target: { value: rejected.body } })
  fireEvent.click(approve)
  fireEvent.click(submit)
  expect(edit.send).not.toHaveBeenCalled()
  fireEvent.change(field, { target: { value: body } })
  expect(submit.hasAttribute('disabled')).toBe(true)
  fireEvent.click(approve)
  fireEvent.click(submit)
  await waitFor(() => expect(props.onRefresh).toHaveBeenCalledTimes(1))
  expect(edit.send).toHaveBeenCalledExactlyOnceWith(props.store, props.row, latest.version, latest.revisionId,
    body, expect.any(AbortSignal))
})

test('unverified rejection baseline displays the original and only offers refresh', async () => {
  const { props } = setup()
  edit.read.mockResolvedValue({ ...rejected, baseRevisionId: uuid() })
  render(<BodyEditor {...props} versions={[first]} />)
  await screen.findByText(/无法核实基线原文/)
  expect(screen.getByText(rejected.body)).toBeTruthy()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.getAllByRole('button')).toHaveLength(1)
  fireEvent.click(screen.getByText('刷新电脑端版本'))
  expect(props.onRefresh).toHaveBeenCalledTimes(1)
  expect(edit.send).not.toHaveBeenCalled()
})

test('rejection after send is rechecked, then a failed correction preserves both texts across a local check', async () => {
  const { props } = setup()
  const dirty = vi.fn()
  edit.read.mockResolvedValueOnce(null)
    .mockResolvedValue({ ...rejected, body, baseVersion: latest.version, baseRevisionId: latest.revisionId })
  edit.send.mockRejectedValueOnce(new Error('unsafe-detail')).mockRejectedValueOnce(new Error('STORAGE_FULL'))
  render(<BodyEditor {...props} onDirty={dirty} />)
  await enter()
  fireEvent.click(screen.getByText('发送正文修改'))
  fireEvent.click(await screen.findByText('改正被拒绝的正文'))
  expect(screen.queryByText(/未收到本次修改|unsafe-detail/)).toBeNull()
  const field = screen.getByLabelText('改正后的正文') as HTMLTextAreaElement
  expect(field.value).toBe(body)
  fireEvent.change(field, { target: { value: '再次调整的合成正文' } })
  fireEvent.click(screen.getByText('发送正文修改'))
  await screen.findByText(/本机空间不足/)
  await waitFor(() => expect(field.readOnly).toBe(false))
  expect(field.value).toBe('再次调整的合成正文')
  expect(screen.getByText('合成修改 第二行').textContent).toBe(body)
  expect(dirty).toHaveBeenLastCalledWith(true)
  expect(edit.read).toHaveBeenCalledTimes(3)
  expect(edit.send).toHaveBeenCalledTimes(2)
  expect(props.onRefresh).not.toHaveBeenCalled()
})

test('account switch removes rejected text and unsubmitted corrections before the next local check', async () => {
  const { props } = setup()
  const next = setup().props
  edit.read.mockResolvedValueOnce(rejected).mockResolvedValueOnce(null)
  const view = render(<BodyEditor {...props} versions={[first]} />)
  fireEvent.click(await screen.findByText('改正被拒绝的正文'))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '仅旧账号可见的合成修改' } })
  view.rerender(<BodyEditor {...next} versions={[first]} />)
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(document.body.textContent).not.toContain(rejected.body)
  await screen.findByText('编辑最新正文')
  expect(document.body.textContent).not.toContain('仅旧账号可见')
  expect(edit.send).not.toHaveBeenCalled()
})
