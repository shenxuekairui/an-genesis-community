// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { SourceRef } from '../../../contracts/records.ts'
import { EvidenceQuotes } from './EvidenceQuotes.tsx'
import { SessionRequestError } from './request-error.ts'

afterEach(cleanup)

const paper = '−1.40 V'
const discussion = '−1.50 V'
const log = '🧪 核对原始日志\n维持 −1.40 V。'
function textPin(text: string, start = 0): SourceRef {
  return { sourceId: crypto.randomUUID(), version: 2,
    locator: { kind: 'text', start, end: start + Array.from(text).length } }
}
const s2 = textPin(paper, 3), s4 = textPin(discussion, 8), s5 = textPin(log)
const other: SourceRef[] = [
  { sourceId: s2.sourceId, version: 2 },
  { ...s4, locator: { kind: 'page', page: 2 } },
  { ...s2, locator: { kind: 'region', page: 1, x: 0, y: 0, w: 1, h: 1 } },
  { ...s4, locator: { kind: 'cell', sheet: 'B', row: 1, column: 1 } },
  { ...s5, locator: { kind: 'text', start: 3, end: 3 } },
  { ...s5, locator: { kind: 'text', start: -1, end: 4 } },
  { ...s5, version: 0 },
]
function props(pins: readonly SourceRef[] = [s2]) {
  return { pins, disabled: false, onLock: vi.fn(),
    describe: (pin: SourceRef) => '来源 ' + ([s2, s4, s5].findIndex(p => p.sourceId === pin.sourceId) + 1),
    load: vi.fn<(pin: SourceRef, signal: AbortSignal) => Promise<string>>() }
}
function pending() {
  let resolve!: (text: string) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<string>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const button = (name: string) => screen.getByRole('button', { name })
const click = (name = '查看依据原文') => fireEvent.click(button(name))
const region = () => screen.queryByRole('region', { name: '依据原文对照' })
const quotes = () => Array.from(document.querySelectorAll('blockquote'), el => el.textContent)

test('只按需读取同版文字选段，按选择顺序对照原话，修改理由不重读或收起', async () => {
  const p = props(other)
  const first = pending()
  p.load.mockReturnValueOnce(first.promise).mockResolvedValueOnce(discussion).mockResolvedValueOnce(log)
  const view = render(<EvidenceQuotes {...p} />)
  expect(screen.queryByRole('button')).toBeNull()
  const pins = [s2, ...other, s4, s5]
  view.rerender(<EvidenceQuotes {...p} pins={pins} />)
  expect(p.load).not.toHaveBeenCalled()
  expect(region()).toBeNull()
  click()
  expect(p.load.mock.calls.map(([pin]) => pin)).toEqual([s2, s4, s5])
  const rerender = () => view.rerender(<EvidenceQuotes {...p} pins={structuredClone(pins)}
    describe={pin => p.describe(pin)} load={(pin, signal) => p.load(pin, signal)} />)
  rerender()
  expect(quotes()).toEqual([])
  await act(async () => first.resolve(paper))
  rerender()
  expect(quotes()).toEqual([paper, discussion, log])
  expect(Array.from(region()!.querySelectorAll('figcaption'), el => el.textContent))
    .toEqual(['来源 1', '来源 2', '来源 3'])
  expect(p.load).toHaveBeenCalledTimes(3)
  click('收起依据原文')
  expect(region()).toBeNull()
  expect(quotes()).toEqual([])
})

test.each(['收起', '换版', '换选区', '增非文字', '禁用', '卸载'])('%s 同步停止读取，迟到结果不能显示或锁定新操作', async change => {
  const p = props([s2, s4])
  const a = pending(), b = pending()
  p.load.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
  const view = render(<EvidenceQuotes {...p} />)
  click()
  switch (change) {
    case '收起': click('收起依据原文'); break
    case '换版': view.rerender(<EvidenceQuotes {...p} pins={[{ ...s2, version: 3 }, s4]} />); break
    case '换选区': view.rerender(<EvidenceQuotes {...p}
      pins={[{ ...s2, locator: { kind: 'text', start: 4, end: 11 } }, s4]} />); break
    case '增非文字': view.rerender(<EvidenceQuotes {...p} pins={[s2, s4, ...other]} />); break
    case '禁用':
      view.rerender(<EvidenceQuotes {...p} disabled />)
      expect(button('查看依据原文').matches(':disabled')).toBe(true)
      view.rerender(<EvidenceQuotes {...p} />)
      break
    case '卸载': view.unmount()
  }
  expect(p.load.mock.calls.map(([, signal]) => signal.aborted)).toEqual([true, true])
  expect(region()).toBeNull()
  await act(async () => { a.resolve(paper); b.reject(new SessionRequestError('STALE_SESSION')) })
  expect(p.onLock).not.toHaveBeenCalled()
  expect(region()).toBeNull()
  expect(p.load).toHaveBeenCalledTimes(2)
})

test('换选区或禁用后清除已显示的原文，重新启用不沿用旧读取', async () => {
  const p = props()
  p.load.mockResolvedValueOnce(paper).mockResolvedValueOnce(discussion)
  const view = render(<EvidenceQuotes {...p} />)
  click()
  await screen.findByText(paper)
  view.rerender(<EvidenceQuotes {...p} pins={[s4]} />)
  expect(region()).toBeNull()
  click()
  await screen.findByText(discussion)
  view.rerender(<EvidenceQuotes {...p} pins={[s4]} disabled />)
  expect(region()).toBeNull()
  view.rerender(<EvidenceQuotes {...p} pins={[s4]} />)
  expect(region()).toBeNull()
  expect(p.load).toHaveBeenCalledTimes(2)
})

test.each(['断网', '无权限', '已隐藏', '误返整稿'])('%s 时不展示部分结果和错误详情，只能主动重试', async failure => {
  const p = props([s2, s4])
  p.load.mockResolvedValueOnce(paper)
  if (failure === '误返整稿') p.load.mockResolvedValueOnce('不应出现的原件正文 ' + discussion)
  else p.load.mockRejectedValueOnce(new SessionRequestError('不应出现的错误详情',
    failure === '无权限' ? 403 : failure === '已隐藏' ? 404 : 0))
  render(<EvidenceQuotes {...p} />)
  click()
  await screen.findByRole('alert')
  expect(document.body.textContent).not.toContain('不应出现')
  expect(quotes()).toEqual([])
  expect(p.load).toHaveBeenCalledTimes(2)
  expect(p.onLock).not.toHaveBeenCalled()
  p.load.mockResolvedValueOnce(paper).mockResolvedValueOnce(discussion)
  click('重试读取原文')
  await screen.findByText(discussion)
  expect(quotes()).toEqual([paper, discussion])
})

test('会话失效立即收起，终止同组读取并通知宿主锁定', async () => {
  const p = props([s2, s4])
  const b = pending()
  p.load.mockRejectedValueOnce(new SessionRequestError('SESSION_EXPIRED', 401)).mockReturnValueOnce(b.promise)
  render(<EvidenceQuotes {...p} />)
  await act(async () => { click() })
  expect(p.onLock).toHaveBeenCalledTimes(1)
  expect(p.load.mock.calls[1]![1].aborted).toBe(true)
  await act(async () => b.resolve(discussion))
  expect(region()).toBeNull()
})

test('256 个片段最多同发四项，收起后停止派发剩余片段', async () => {
  const p = props(Array.from({ length: 256 }, () => textPin(paper)))
  const first = pending(), rest = pending()
  p.load.mockReturnValueOnce(first.promise).mockReturnValue(rest.promise)
  render(<EvidenceQuotes {...p} />)
  click()
  expect(p.load).toHaveBeenCalledTimes(4)
  await act(async () => first.resolve(paper))
  expect(p.load).toHaveBeenCalledTimes(5)
  click('收起依据原文')
  await act(async () => rest.resolve(paper))
  expect(p.load).toHaveBeenCalledTimes(5)
  expect(region()).toBeNull()
})
