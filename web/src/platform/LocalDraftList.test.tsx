// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { Owner } from '../local/tab-fence.ts'
import { LocalDraftList } from './LocalDraftList.tsx'

afterEach(cleanup)

const { userId, spaceId } = exampleSession
const owner: Owner = { instanceId: 'test', userId, spaceId, generation: crypto.randomUUID() }
const next: Owner = { ...owner, generation: crypto.randomUUID() }
const one = { draftId: crypto.randomUUID(), version: 3 }
const two = { draftId: crypto.randomUUID(), version: 5 }
const first = { drafts: [one], after: one.draftId }
const last = { drafts: [two], after: null }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function setup() {
  const active = vi.fn(async (): Promise<Owner | null> => owner)
  const list = vi.fn().mockResolvedValue(first)
  const props = { owner, db: { list, active }, onOpen: vi.fn(), onLock: vi.fn() }
  return { list, active, props }
}

test('only lists draft heads, retries the failed page and opens exactly the chosen draft', async () => {
  const { props, list } = setup()
  list.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('hidden diagnostic'))
    .mockResolvedValueOnce(last)
  render(<LocalDraftList {...props} />)
  await screen.findByText(one.draftId)
  expect(screen.getByText('版本 3')).toBeTruthy()
  expect(screen.queryByText(/已同步|已上传/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '下一页' }))
  expect((await screen.findByRole('alert')).textContent).not.toContain('hidden diagnostic')
  expect(screen.queryByText(one.draftId)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  await screen.findByText(two.draftId)
  expect(list.mock.calls).toEqual([[owner, undefined], [owner, one.draftId], [owner, one.draftId]])
  expect(screen.getByText('版本 5')).toBeTruthy()
  expect(screen.getByRole('button', { name: '下一页' }).hasAttribute('disabled')).toBe(true)
  fireEvent.click(screen.getByText(two.draftId))
  await waitFor(() => expect(props.onOpen.mock.calls).toEqual([[two.draftId]]))
  fireEvent.click(screen.getByRole('button', { name: '上一页' }))
  await screen.findByText(one.draftId)
  expect(list).toHaveBeenLastCalledWith(owner, undefined)
})

test('empty local storage has a refresh action without a fictitious page', async () => {
  const { list, props } = setup()
  list.mockResolvedValueOnce({ drafts: [], after: null })
  render(<LocalDraftList {...props} />)
  await screen.findByText(/还没有草稿/)
  expect(screen.queryByRole('navigation')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '刷新首页' }))
  await screen.findByText(one.draftId)
})

test('a late list result from an old login cannot expose rows or lock its successor', async () => {
  const { list, active, props } = setup()
  const old = deferred<typeof first>()
  list.mockReturnValueOnce(old.promise).mockResolvedValueOnce(last)
  const view = render(<LocalDraftList {...props} />)
  active.mockResolvedValue(next)
  view.rerender(<LocalDraftList {...props} owner={next} />)
  await screen.findByText(two.draftId)
  await act(async () => { old.resolve(first) })
  expect(screen.queryByText(one.draftId)).toBeNull()
  expect(screen.getByText(two.draftId)).toBeTruthy()
  expect(props.onLock).not.toHaveBeenCalled()
})

test('an in-flight open cannot survive a change of owner', async () => {
  const { list, active, props } = setup()
  const view = render(<LocalDraftList {...props} />)
  const row = await screen.findByText(one.draftId)
  const late = deferred<Owner>()
  active.mockReturnValueOnce(late.promise)
  fireEvent.click(row)
  const other = { ...next, userId: crypto.randomUUID(), spaceId: crypto.randomUUID() }
  list.mockResolvedValue(last)
  active.mockResolvedValue(other)
  view.rerender(<LocalDraftList {...props} owner={other} />)
  expect(screen.queryByText(one.draftId)).toBeNull()
  await screen.findByText(two.draftId)
  await act(async () => { late.resolve(owner) })
  expect(props.onOpen).not.toHaveBeenCalled()
  expect(props.onLock).not.toHaveBeenCalled()
})

test('a replaced login cannot open a previously displayed row', async () => {
  const { active, props } = setup()
  render(<LocalDraftList {...props} />)
  const row = await screen.findByText(one.draftId)
  active.mockResolvedValue(next)
  fireEvent.click(row)
  await screen.findByRole('alert')
  expect(screen.queryByText(one.draftId)).toBeNull()
  expect(props.onOpen).not.toHaveBeenCalled()
  expect(props.onLock).toHaveBeenCalledTimes(1)
})

test.each(['stale', 'locked'])('a %s partition cannot expose draft IDs', async mode => {
  const { list, active, props } = setup()
  if (mode === 'stale') list.mockRejectedValue(new Error('STALE_SESSION'))
  else active.mockResolvedValue(null)
  render(<LocalDraftList {...props} />)
  await screen.findByRole('alert')
  expect(screen.queryByText(one.draftId)).toBeNull()
  expect(props.onLock).toHaveBeenCalledTimes(1)
})
