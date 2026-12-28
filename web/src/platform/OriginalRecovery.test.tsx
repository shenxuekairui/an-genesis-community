// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { OriginalRecovery } from './OriginalRecovery.tsx'

afterEach(cleanup)

type Props = ComponentProps<typeof OriginalRecovery>
type Slots = Awaited<ReturnType<Props['store']['recover']>>

function setup(name: string) {
  const life = new AbortController()
  const receipt = { name, localFileId: crypto.randomUUID(), bytes: 2, mediaType: 'image/jpeg', sha256: 'b'.repeat(64) }
  const slots: Slots = [{ localFileId: receipt.localFileId, name, mediaType: receipt.mediaType,
    batch: crypto.randomUUID(), position: 0, state: 'ready', receipt }]
  const recover = vi.fn(async () => slots)
  const props: Props = {
    store: { generation: crypto.randomUUID(), recover } as unknown as Props['store'],
    signal: life.signal, busy: false, onExpired: vi.fn(), onOpen: vi.fn(),
  }
  return { life, receipt, slots, recover, props }
}

function scan() { fireEvent.click(screen.getByText('扫描本机原件')) }

test.each(['store', 'signal', 'both'])('clears receipts and selections before exposing another %s', async mode => {
  const first = setup('alpha.jpg'), next = setup('beta.jpg')
  const view = render(<OriginalRecovery {...first.props} />)
  scan()
  fireEvent.click(await screen.findByRole('checkbox'))
  if (mode === 'both') act(() => first.life.abort())
  view.rerender(<OriginalRecovery {...next.props} store={mode === 'signal' ? first.props.store : next.props.store}
    signal={mode === 'store' ? first.props.signal : next.props.signal} />)
  expect(screen.queryByText(/alpha.jpg/)).toBeNull()
  expect(screen.queryByText('按选择顺序加入新稿')).toBeNull()
  expect(next.props.onOpen).not.toHaveBeenCalled()
  scan()
  const box = await screen.findByRole('checkbox') as HTMLInputElement
  expect(box.checked).toBe(false)
  fireEvent.click(box)
  fireEvent.click(screen.getByText('按选择顺序加入新稿'))
  expect(next.props.onOpen).toHaveBeenCalledWith([mode === 'signal' ? first.receipt : next.receipt])
})

test('revocation alone hides the whole scan, including an already selected original', async () => {
  const first = setup('alpha.jpg')
  render(<OriginalRecovery {...first.props} />)
  scan()
  fireEvent.click(await screen.findByRole('checkbox'))
  act(() => first.life.abort())
  expect(screen.queryByText(/alpha.jpg/)).toBeNull()
  expect(screen.queryByText('扫描本机原件')).toBeNull()
  expect(first.props.onOpen).not.toHaveBeenCalled()
})

test.each(['abort', 'resolve', 'expire'])('an interrupted scan cannot lock or overwrite a new scan on %s', async mode => {
  const first = setup('alpha.jpg'), next = setup('beta.jpg')
  let finish!: () => void
  first.recover.mockImplementationOnce(() => new Promise((resolve, reject) => {
    finish = () => mode === 'expire' ? reject(new Error('SESSION_EXPIRED')) : resolve(first.slots)
  }))
  const view = render(<OriginalRecovery {...first.props} />)
  scan()
  expect(screen.getByText('正在核对原件…')).toBeTruthy()
  if (mode === 'abort') act(() => first.life.abort())
  view.rerender(<OriginalRecovery {...next.props} />)
  scan()
  await screen.findByText(/beta.jpg/)
  await act(async () => finish())
  expect(screen.getByText(/beta.jpg/)).toBeTruthy()
  expect(screen.queryByText(/alpha.jpg/)).toBeNull()
  expect(first.props.onExpired).not.toHaveBeenCalled()
  expect(next.props.onExpired).not.toHaveBeenCalled()
})

test('current scan reports an expired device session', async () => {
  const first = setup('alpha.jpg')
  first.recover.mockRejectedValueOnce(new Error('STALE_SESSION'))
  render(<OriginalRecovery {...first.props} />)
  await act(async () => scan())
  expect(first.props.onExpired).toHaveBeenCalledTimes(1)
})
