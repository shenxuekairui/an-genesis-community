// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { DeviceNotebook } from './DeviceNotebook.tsx'

const drafts = vi.hoisted(() => ({ bind: vi.fn(), ids: vi.fn() }))
const delivery = vi.hoisted(() => ({
  history: vi.fn(), catalogHistory: vi.fn(), confirmedHistory: vi.fn(), currentBodyEdit: vi.fn(),
  sendBodyEdit: vi.fn(), deliver: vi.fn(),
}))
vi.mock('@capacitor/core', () => ({
  registerPlugin: (name: string) => name === 'DeviceDrafts' ? drafts : delivery,
  Capacitor: { isPluginAvailable: (name: string) => name === 'DeviceDelivery' },
}))
afterEach(() => { cleanup(); vi.resetAllMocks() })

const uuid = () => crypto.randomUUID()
const generation = uuid()
const received = () => ({ draftId: uuid(), operationId: uuid(), recordId: uuid(), state: 'confirmed', version: 4, notBefore: 0 })
const row = received()
const { operationId, recordId, draftId, version } = row
const target = { generation, operationId }
const now = '2026-12-24T10:30:00.000Z'
const sourceId = uuid()
const items = ['采集时的记录', '电脑修订后的记录'].map((body, index) => {
  const revisionId = uuid()
  return {
    revisionId, version: index + 1, action: index ? 'edit' : 'create', authorId: exampleSession.userId,
    createdAt: now, reason: null, undoes: null, restores: null, evidence: [],
    snapshot: { revisionId, version: index + 1, recordId, kind: 'note', body, createdAt: now, modifiedAt: now,
      sourceRefs: [{ sourceId, version: 1 }], execution: 'draft', filing: 'unfiled', sections: {},
      occurred: { precision: 'unknown', localDate: null }, events: [], relatedIds: [], mergedInto: null, mergedIds: [] },
  }
})
const revisionId = items[0]!.revisionId
const change = { state: 'conflict', baseRevisionId: revisionId, baseVersion: 1, body: '手机上保存的修改' }
const ack = { draftId, operationId, recordId, version, revisionId, history: { items } }
const click = (label: string) => act(async () => { fireEvent.click(screen.getByText(label)) })
const back = () => act(async () => { window.dispatchEvent(new Event('eln-device-back', { cancelable: true })) })
async function filter(value: string) {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '查看发送记录' })) })
  const select = screen.getByRole('combobox', { name: '筛选发送状态' })
  await act(async () => { fireEvent.change(select, { target: { value } }) })
}

async function mount(offline = false) {
  drafts.bind.mockResolvedValue({ generation })
  drafts.ids.mockResolvedValue({ ids: [draftId] })
  delivery.history.mockResolvedValue({ items: [row], next: null })
  delivery.catalogHistory.mockResolvedValue({ items })
  delivery.confirmedHistory.mockResolvedValue(ack)
  delivery.currentBodyEdit.mockResolvedValue({ operationId, recordId, change })
  const close = vi.fn()
  await act(async () => {
    render(<DeviceNotebook access={{ session: exampleSession, generation: 1, offline }} onClose={close} />)
  })
  return close
}

async function lookup() {
  const close = await mount()
  await click('查找')
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: recordId } })
  await click('按记录号打开最新版')
  expect(screen.getByText('电脑修订后的记录')).toBeTruthy()
  expect(delivery.confirmedHistory).not.toHaveBeenCalled()
  return close
}

test('lookup follows the exact local receipt into the existing conflict editor and returns to the query', async () => {
  await lookup()
  const first = Array.from({ length: 10 }, received)
  const next = first.at(-1)!.operationId
  delivery.history.mockResolvedValueOnce({ items: first, next })
  await click('核对本机回执')
  expect(delivery.history).toHaveBeenLastCalledWith({ generation, before: next })
  expect(delivery.confirmedHistory).toHaveBeenCalledExactlyOnceWith(target)
  expect(delivery.currentBodyEdit).toHaveBeenCalledExactlyOnceWith(target)
  expect(screen.getByText('手机上保存的修改')).toBeTruthy()
  expect(screen.getByText('基线原文 · 第 1 版')).toBeTruthy()
  await click('手工合并正文')
  fireEvent.change(screen.getByLabelText('合并后的正文'), { target: { value: '两端核对稿' } })
  expect(screen.getByText('发送合并正文')).toHaveProperty('disabled', true)
  await back()
  await click('继续编辑')
  expect(screen.getByDisplayValue('两端核对稿')).toBeTruthy()
  await back()
  await click('仍然关闭')
  expect(screen.getByRole('searchbox')).toHaveProperty('value', recordId)
  expect(document.activeElement).toBe(screen.getByText('按记录号打开最新版'))
  expect(delivery.history).toHaveBeenCalledTimes(3)
  expect(delivery.sendBodyEdit).not.toHaveBeenCalled()
})

test('a desktop-only hit stays read-only after checking other receipts, even across a long history', async () => {
  await lookup()
  const other = Array.from({ length: 50 }, received)
  for (let end = 10; end <= 50; end += 10) {
    delivery.history.mockResolvedValueOnce({ items: other.slice(end - 10, end), next: other[end - 1]!.operationId })
  }
  delivery.history.mockResolvedValueOnce({ items: [received()], next: null })
  await click('核对本机回执')
  expect(delivery.history).toHaveBeenCalledTimes(6)
  await click('继续查找更早回执')
  expect(screen.getByText(/未找到对应的本机回执/)).toBeTruthy()
  expect(delivery.confirmedHistory).not.toHaveBeenCalled()
  expect(delivery.currentBodyEdit).not.toHaveBeenCalled()
  expect(delivery.sendBodyEdit).not.toHaveBeenCalled()
})

test('leaving a lookup retires a late matching local receipt', async () => {
  await lookup()
  let resolve!: (value: unknown) => void
  delivery.history.mockReturnValueOnce(new Promise(done => { resolve = done }))
  await click('核对本机回执')
  await back()
  await act(async () => resolve({ items: [row], next: null }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(delivery.confirmedHistory).not.toHaveBeenCalled()
})

test('a denied grant while matching a receipt locks the notebook without opening the editor', async () => {
  const close = await lookup()
  delivery.history.mockRejectedValueOnce(new Error('STALE_SESSION'))
  await click('核对本机回执')
  expect(close).toHaveBeenCalledExactlyOnceWith(true)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByText('电脑修订后的记录')).toBeNull()
  expect(delivery.confirmedHistory).not.toHaveBeenCalled()
  expect(delivery.sendBodyEdit).not.toHaveBeenCalled()
})

test('one local report cannot redirect a lookup to a different history with the same record ID', async () => {
  await lookup()
  const other = uuid()
  const initial = items[0]!
  delivery.confirmedHistory.mockResolvedValueOnce({ ...ack, revisionId: other, history: {
    items: [{ ...initial, revisionId: other, snapshot: { ...initial.snapshot, revisionId: other } }, items[1]],
  } })
  await click('核对本机回执')
  expect(screen.getByRole('alert').textContent).toContain('无法核实记录内容')
  expect(delivery.currentBodyEdit).not.toHaveBeenCalled()
  expect(delivery.sendBodyEdit).not.toHaveBeenCalled()
})

test('local unresolved edits are findable offline without loading cloud history, retrying or displaying their text', async () => {
  await mount(true)
  const rows = [row, received(), received(), received(), received()]
  delivery.history.mockResolvedValue({ items: rows, next: null })
  const states = ['conflict', 'pending', 'rejected', 'confirmed', null]
  rows.forEach(({ operationId, recordId }, i) => delivery.currentBodyEdit.mockResolvedValueOnce({
    operationId, recordId, change: states[i] ? { ...change, state: states[i] } : null,
  }))
  await filter('edits')
  expect(screen.getByText(/正文冲突，待手工合并/)).toBeTruthy()
  expect(screen.getByText(/正文修改尚未确认/)).toBeTruthy()
  expect(screen.getByText(/正文修改被拒绝/)).toBeTruthy()
  expect(screen.getAllByText('查看电脑端记录')).toHaveLength(3)
  expect(screen.getAllByText('查看电脑端记录').every(el => el.matches(':disabled'))).toBe(true)
  expect(screen.queryByText(change.body)).toBeNull()
  expect(delivery.confirmedHistory).not.toHaveBeenCalled()
  expect(delivery.sendBodyEdit).not.toHaveBeenCalled()
  expect(delivery.deliver).not.toHaveBeenCalled()
})

test('the edit filter rechecks after closing, refusing unbound local statuses instead of reporting an empty queue', async () => {
  await mount()
  await filter('edits')
  await click('查看电脑端记录')
  expect(screen.getByText('手机上保存的修改')).toBeTruthy()
  delivery.currentBodyEdit.mockResolvedValueOnce({ operationId, recordId: uuid(), change: null })
  await back()
  expect(screen.getByRole('alert').textContent).toContain('未查全')
  expect(screen.queryByText(/没有匹配项/)).toBeNull()
  expect(screen.queryByText('查看电脑端记录')).toBeNull()
  delivery.currentBodyEdit.mockResolvedValueOnce({ operationId, recordId, change: null })
  await click('重试本页')
  expect(screen.getByText(/没有匹配项/)).toBeTruthy()
  expect(delivery.sendBodyEdit).not.toHaveBeenCalled()
})

test('one unreadable edit keeps both neighbours available and retries the same older page', async () => {
  const close = await mount()
  const first = Array.from({ length: 10 }, () => ({ ...received(), state: 'waiting', recordId: null }))
  const next = first.at(-1)!.operationId
  const failed = received()
  const last = received()
  delivery.history.mockResolvedValueOnce({ items: first, next })
    .mockResolvedValue({ items: [row, failed, last], next: null })
  const pending = { operationId: last.operationId, recordId: last.recordId, change: { ...change, state: 'pending' } }
  delivery.currentBodyEdit.mockResolvedValueOnce({ operationId, recordId, change })
    .mockRejectedValueOnce(new Error('EDIT_UNAVAILABLE'))
    .mockResolvedValueOnce(pending)
  await filter('edits')
  await click('查看更早')
  expect(screen.getByText('正文冲突，待手工合并')).toBeTruthy()
  expect(screen.getByText('正文修改尚未确认')).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toMatch(/1 条.*未查全/)
  expect(screen.queryByDisplayValue(failed.recordId)).toBeNull()
  expect(screen.queryByText(change.body)).toBeNull()
  expect(screen.getAllByText('查看电脑端记录')).toHaveLength(2)
  delivery.currentBodyEdit.mockResolvedValueOnce({ operationId, recordId, change })
    .mockResolvedValueOnce({ operationId: failed.operationId, recordId: failed.recordId, change: null })
    .mockResolvedValueOnce(pending)
  await click('重试本页')
  expect(delivery.history).toHaveBeenLastCalledWith({ generation, before: next })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText('回到最新')).toBeTruthy()
  expect(screen.getAllByText('查看电脑端记录')).toHaveLength(2)
  expect(close).not.toHaveBeenCalled()
  expect(delivery.confirmedHistory).not.toHaveBeenCalled()
  expect(delivery.sendBodyEdit).not.toHaveBeenCalled()
  expect(delivery.deliver).not.toHaveBeenCalled()
})

test('damaged delivery or mismatched change cannot expose an editor or claim an empty edit page', async () => {
  await mount()
  const damaged = { ...received(), state: 'damaged', recordId: null }
  delivery.history.mockResolvedValue({ items: [damaged, row], next: null })
  delivery.currentBodyEdit.mockResolvedValueOnce({ operationId: uuid(), recordId, change })
  await filter('edits')
  expect(delivery.currentBodyEdit).toHaveBeenCalledExactlyOnceWith(target)
  expect(screen.getByRole('alert').textContent).toMatch(/2 条.*未查全/)
  expect(screen.queryByText(/没有匹配项|暂无发送记录|没有更早的记录/)).toBeNull()
  expect(screen.queryByText('查看电脑端记录')).toBeNull()
  expect(screen.queryByText('查看本机版本')).toBeNull()
  expect(screen.queryByText(change.body)).toBeNull()
  expect(delivery.sendBodyEdit).not.toHaveBeenCalled()
})

test.each(['STALE_SESSION', 'SESSION_EXPIRED', 'POLICY_CHANGED'])(
  'a rejected grant (%s) retires the whole edit page including earlier matches', async code => {
    const close = await mount()
    delivery.history.mockResolvedValue({ items: [row, received(), received()], next: null })
    delivery.currentBodyEdit.mockResolvedValueOnce({ operationId, recordId, change })
      .mockRejectedValueOnce(new Error(code))
    await filter('edits')
    expect(close).toHaveBeenCalledExactlyOnceWith(true)
    expect(delivery.currentBodyEdit).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('正文冲突，待手工合并')).toBeNull()
    expect(screen.queryByText('重试本页')).toBeNull()
    expect(screen.queryByText('查看电脑端记录')).toBeNull()
    expect(delivery.sendBodyEdit).not.toHaveBeenCalled()
  },
)

test('late failure of a retired grant cannot show a partial result or lock the next account', async () => {
  await mount()
  let fail!: (error: Error) => void
  delivery.history.mockResolvedValueOnce({ items: [row, received(), received()], next: null })
  delivery.currentBodyEdit.mockResolvedValueOnce({ operationId, recordId, change })
    .mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
  await filter('edits')
  expect(delivery.currentBodyEdit).toHaveBeenCalledTimes(2)
  cleanup()

  const other = received()
  const session = { ...exampleSession, userId: uuid(), spaceId: uuid() }
  const close = vi.fn()
  drafts.bind.mockResolvedValue({ generation: uuid() })
  drafts.ids.mockResolvedValue({ ids: [other.draftId] })
  delivery.history.mockResolvedValue({ items: [other], next: null })
  await act(async () => {
    render(<DeviceNotebook access={{ session, generation: 2, offline: false }} onClose={close} />)
  })
  await act(async () => fail(new Error('STALE_SESSION')))
  expect(screen.getByDisplayValue(other.recordId)).toBeTruthy()
  expect(screen.queryByDisplayValue(recordId)).toBeNull()
  expect(screen.queryByText('正文冲突，待手工合并')).toBeNull()
  expect(screen.queryByText('重试本页')).toBeNull()
  expect(close).not.toHaveBeenCalled()
  expect(delivery.currentBodyEdit).toHaveBeenCalledTimes(2)
  expect(delivery.sendBodyEdit).not.toHaveBeenCalled()
})

test('closing the lookup editor rechecks the current pending-edit page without resetting the cursor', async () => {
  await mount()
  const first = Array.from({ length: 10 }, () => ({ ...received(), state: 'waiting', recordId: null }))
  const next = first.at(-1)!.operationId
  delivery.history.mockResolvedValueOnce({ items: first, next })
  await filter('edits')
  await click('查看更早')
  expect(screen.getByText('正文冲突，待手工合并')).toBeTruthy()
  await click('查找')
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: recordId } })
  await click('按记录号打开最新版')
  await click('核对本机回执')
  expect(screen.getByText('手机上保存的修改')).toBeTruthy()
  delivery.currentBodyEdit.mockResolvedValueOnce({ operationId, recordId, change: null })
  await back()
  await click('实验库')
  expect(delivery.history).toHaveBeenLastCalledWith({ generation, before: next })
  expect(screen.getByText(/没有匹配项/)).toBeTruthy()
  expect(screen.getByText('回到最新')).toBeTruthy()
  expect(delivery.sendBodyEdit).not.toHaveBeenCalled()
})
