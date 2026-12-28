// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { HandoffChoices, HandoffPreview, HandoffResult } from '../../../contracts/handoff-export.ts'
import { HandoffDesk, type HandoffPort } from './HandoffDesk.tsx'
import { SessionRequestError } from './request-error.ts'

afterEach(cleanup)
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const click = (name: string) => act(async () => { fireEvent.click(button(name)) })
const absent = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull()
const first = '完整交接包'
const preview = '预览交接包'
const approve = '确认生成交接包'
const retry = '重试原生成'
const original = '附带 原件 1 · 原版 S-02 · 第 3 版 · 包内 S-01'
const workflow = { code: 'WF-04', version: 2, asOf: '2026-12-02T03:04:05.000000Z' }
const menu: HandoffChoices = {
  workflow, methodVersion: null,
  steps: [{ order: 1, state: 'done', records: ['R-01'] }, { order: 2, state: 'running', records: ['R-02'] }],
  discussions: ['R-01'],
  records: [
    { kind: 'discussion', code: 'R-01', version: 1, events: [], sources: [{ code: 'S-01', version: 1 }] },
    { kind: 'experiment', code: 'R-02', version: 3, events: [], sources: [{ code: 'S-02', version: 3 }] },
  ],
  sources: [{ code: 'S-01', version: 1, kind: 'text', files: 0 }, { code: 'S-02', version: 3, kind: 'managed', files: 1 }],
}

function ticket(status: 'included' | 'unselected' | 'missing' = 'unselected'): HandoffPreview {
  const included = Number(status === 'included'), missing = Number(status === 'missing')
  const unselected = 1 - included - missing
  return {
    snapshotId: crypto.randomUUID(), generatedAt: '2026-12-02T03:05:00.000Z', missing, external: 0, methodVersion: null,
    preview: {
      workflow, token: 'a'.repeat(64), stepOrders: [2],
      totals: { included, includedBytes: included * 8, missing, missingBytes: missing * 8,
        unselected, unselectedBytes: unselected * 8, external: 0 },
      items: [{ code: 'S-01', selectionCode: 'S-02', version: 3, slot: 1, name: '原件 1', bytes: 8, status }],
    },
    counts: { steps: 1, records: 1, sources: 1, distinctRuns: 1, events: 0, measurements: 0, analysisVersions: 0, discussions: 0 },
    privateWarnings: ['请核对正文。'], bytes: 3210, byteScope: 'content',
  }
}

function result({ snapshotId, generatedAt, missing }: HandoffPreview): HandoffResult {
  return { snapshotId, generatedAt, missing, sha256: 'f'.repeat(64), bytes: 4020 }
}

function reading(): HandoffPreview {
  return { ...ticket(), documents: {
    'README.md': '说明', 'run.md': '合成旧原文', 'sources.md': '摘录', 'runs.csv': '运行', 'template.md': '模板',
  } }
}

function setup(review = ticket()) {
  const owner = new AbortController()
  const target = { workflowId: crypto.randomUUID(), version: workflow.version }
  const saved = result(review)
  const save = vi.fn<ReturnType<HandoffPort['prepare']>['save']>().mockResolvedValue(saved)
  const client = {
    choices: vi.fn<HandoffPort['choices']>().mockResolvedValue(menu),
    preview: vi.fn<HandoffPort['preview']>().mockResolvedValue(review),
    discard: vi.fn<(shown: HandoffPreview) => void>(),
    prepare: vi.fn<HandoffPort['prepare']>().mockReturnValue({ save }),
    history: vi.fn<HandoffPort['history']>().mockResolvedValue({ items: [] }),
    download: vi.fn<HandoffPort['download']>().mockResolvedValue(undefined),
  }
  const props = { target, client, signal: owner.signal, disabled: false }
  return { ...render(<HandoffDesk {...props} />), props, owner, client, review, save, saved }
}

test('keeps a user’s new focus when preview finishes and never moves focus on initial mount', async () => {
  const { client, review } = setup()
  let finish!: (value: HandoffPreview) => void
  client.preview.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  expect(document.activeElement).toBe(document.body)
  await click(first)
  expect(document.activeElement).toBe(within(screen.getByRole('region', { name: '交接范围' })).getByRole('heading'))
  await click(preview)
  render(<button>其他工作</button>)
  const outside = button('其他工作')
  outside.focus()
  await act(async () => { finish(review) })
  expect(button(approve).disabled).toBe(false)
  expect(document.activeElement).toBe(outside)
  await click('返回修改范围')
  expect(document.activeElement).toBe(outside)
})

test('creates a fixed review on demand, sends only original selection slots, and keeps older downloads', async () => {
  const { props, client, review, save, saved, rerender } = setup(ticket('included'))
  const previous = result(ticket())
  client.history.mockResolvedValue({ items: [previous] })
  client.preview.mockResolvedValueOnce(ticket())
  expect(client.choices).not.toHaveBeenCalled()
  await click(first)
  expect(screen.getByRole('region', { name: first })).toBeTruthy()
  expect(client.history).toHaveBeenCalledWith(props.target, expect.anything())
  await click(preview)
  expect(client.preview.mock.calls[0]![0]).toEqual({ selection: props.target, selected: [], includeDocuments: true })
  fireEvent.click(screen.getByRole('checkbox', { name: original }))
  absent(approve)
  await click('重新预览')
  expect(client.preview.mock.calls[1]![0]).toEqual({
    selection: props.target, selected: [{ selectionCode: 'S-02', version: 3, slot: 1 }], includeDocuments: true,
  })
  expect(client.prepare).not.toHaveBeenCalled()
  rerender(<HandoffDesk {...props} target={{ ...props.target }} />)
  await click(approve)
  expect(client.prepare.mock.calls[0]![0]).toBe(review)
  expect(client.prepare.mock.calls[0]![1]).toBe(false)
  expect(save).toHaveBeenCalledOnce()
  expect(client.download).not.toHaveBeenCalled()
  await click('下载 ZIP')
  expect(client.download.mock.calls[0]![0]).toBe(saved)
  await click('再次生成')
  const history = screen.getByRole('region', { name: '近 24 小时的交接包' })
  expect(within(history).getAllByRole('listitem')).toHaveLength(2)
  await click('下载历史 ZIP 2')
  expect(client.download.mock.calls[1]![0]).toBe(previous)
  client.preview.mockResolvedValueOnce(ticket())
  await click(preview)
  expect(client.preview.mock.calls[2]![0]).toEqual({ selection: props.target, selected: [], includeDocuments: true })
  await click('返回修改范围')
  expect(button(preview).disabled).toBe(false)
  expect(save).toHaveBeenCalledOnce()
})

test('历史短暂故障保留核对内容，拒绝读取则撤下原文、历史和原选区', async () => {
  const review = reading()
  review.preview.stepOrders = [1, 2]
  review.counts = { ...review.counts, steps: 2, discussions: 1, records: 2, sources: 2 }
  const { client } = setup(review)
  client.history.mockResolvedValueOnce({ items: [result(ticket())] })
    .mockRejectedValueOnce(new SessionRequestError('TEMPORARY_FAILURE', 503, true))
    .mockRejectedValueOnce(new SessionRequestError('NOT_FOUND', 404))
  await click(first)
  const discussion = () => screen.getByRole('checkbox', { name: /包含讨论 R-01/ }) as HTMLInputElement
  fireEvent.click(discussion())
  expect(discussion().checked).toBe(true)
  await click(preview)
  const panel = screen.getByRole('region', { name: '预览包内原文' })
  fireEvent.click(within(panel).getByText('run.md').closest('summary')!)
  await within(panel).findByRole('group', { name: 'run.md 原文' })
  await click('刷新历史')
  expect(document.body.textContent).toContain('合成旧原文')
  expect(button(approve).disabled).toBe(false)
  expect(button('下载历史 ZIP 1')).toBeTruthy()
  expect(client.discard).not.toHaveBeenCalled()
  await click('刷新历史')
  expect(document.body.textContent).not.toContain('合成旧原文')
  expect(screen.queryByRole('region', { name: '预览包内原文' })).toBeNull()
  absent(approve)
  absent(preview)
  absent('下载历史 ZIP 1')
  expect(client.discard).toHaveBeenCalledWith(review)
  await click('重新读取交接范围')
  expect(discussion().checked).toBe(false)
  expect(client.preview).toHaveBeenCalledOnce()
  expect(client.prepare).not.toHaveBeenCalled()
})

test.each(['choices', 'history'] as const)('打开时 %s 被拒不能由并行读取重新显示选区或历史', async which => {
  const { client } = setup()
  client.history.mockResolvedValue({ items: [result(ticket())] })
  client[which].mockRejectedValueOnce(new SessionRequestError('FORBIDDEN', 403))
  await click(first)
  absent(preview)
  absent('下载历史 ZIP 1')
  expect(button('重新读取交接范围').disabled).toBe(false)
})

test.each([approve, '下载历史 ZIP 1'])('%s 被明确拒绝后撤下可读预览及其余操作', async action => {
  const { client, save } = setup(reading())
  client.history.mockResolvedValueOnce({ items: [result(ticket())] })
  save.mockRejectedValueOnce(new SessionRequestError('FORBIDDEN', 403, false, undefined, 0, false))
  client.download.mockRejectedValueOnce(new SessionRequestError('INVALID_RESPONSE', 404))
  await click(first)
  await click(preview)
  await click(action)
  expect(screen.queryByRole('region', { name: '预览包内原文' })).toBeNull()
  absent(approve)
  absent('下载历史 ZIP 1')
  absent(retry)
  expect(button('重新读取交接范围').disabled).toBe(false)
  expect(client.discard).toHaveBeenCalledOnce()
})

test('预览从请求起算十五分钟到期，服务端时间偏差和迟到响应均不延长授权', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  try {
    const { client, review } = setup(reading())
    review.generatedAt = '2100-01-01T00:00:00.000Z'
    let resolve!: (review: HandoffPreview) => void
    client.preview.mockImplementationOnce(() => new Promise<HandoffPreview>(done => { resolve = done }))
    await click(first)
    await click(preview)
    act(() => { vi.advanceTimersByTime(45_000) })
    await act(async () => resolve(review))
    act(() => { vi.advanceTimersByTime(855_000 - 1) })
    expect(screen.getByRole('region', { name: '预览包内原文' })).toBeTruthy()
    expect(button(approve).disabled).toBe(false)
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.queryByRole('region', { name: '预览包内原文' })).toBeNull()
    absent(approve)
    expect(screen.getByRole('alert').textContent).toContain('重新预览')
    expect(button(preview).disabled).toBe(false)
    expect(client.discard).toHaveBeenCalledWith(review)
    expect(client.preview).toHaveBeenCalledOnce()
    expect(client.prepare).not.toHaveBeenCalled()
  } finally {
    cleanup()
    vi.useRealTimers()
  }
})

test('a preview with an unrequested original cannot be confirmed', async () => {
  const { client } = setup(ticket('included'))
  await click(first)
  await click(preview)
  absent(approve)
  expect(screen.getByRole('alert').textContent).toContain('重新预览')
  expect(client.prepare).not.toHaveBeenCalled()
})

test('marks missing originals in the receipt and history, distinguishing snapshot time from the download window', async () => {
  const { client, saved, save } = setup(ticket('missing'))
  await click(first)
  expect(screen.getByText(/本版没有可附带的空白方法模板/)).toBeTruthy()
  await click(preview)
  expect(button(approve).disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox', { name: /我确认在缺少 1 件/ }))
  await click(approve)
  expect(screen.getByRole('status').textContent).toContain('交接包已生成，部分原件缺失')
  expect(screen.getAllByText('缺件包 · 缺少 1 件原件')).toHaveLength(2)
  const history = screen.getByRole('region', { name: '近 24 小时的交接包' })
  expect(history.textContent).toContain('自确认生成起 24 小时内可下载')
  expect(history.textContent).toContain('快照时间 ' + saved.generatedAt)
  client.download.mockRejectedValueOnce(new SessionRequestError('NOT_FOUND', 404))
  await click('下载历史 ZIP 1')
  expect(screen.getByRole('alert').textContent).toContain('可能已过期或无权访问')
  expect(save).toHaveBeenCalledOnce()
})

test('preserves the exact attempt after a lost receipt, collapse and later forbidden retry', async () => {
  const { client, save, review, saved } = setup(ticket('missing'))
  save.mockRejectedValueOnce(new SessionRequestError('TIMEOUT'))
    .mockRejectedValueOnce(new SessionRequestError('FORBIDDEN', 403, false, undefined, 0, false))
  await click(first)
  await click(preview)
  expect(button(approve).disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox', { name: /我确认在缺少 1 件/ }))
  await click(approve)
  expect(client.prepare).toHaveBeenCalledWith(review, true)
  absent(preview)
  absent(approve)
  await click('收起交接包')
  await click(first)
  await click(retry)
  absent(approve)
  absent(preview)
  await click(retry)
  expect(save).toHaveBeenCalledTimes(3)
  expect(client.prepare).toHaveBeenCalledOnce()
  await click('下载 ZIP')
  expect(client.download.mock.calls[0]![0]).toBe(saved)
  await click('再次生成')
  expect(client.choices).toHaveBeenCalledTimes(2)
  expect(button(preview).disabled).toBe(false)
  expect(screen.queryByRole('alert')).toBeNull()
})

test('丢回执后历史拒读会清空原文和旧下载，恢复后仍能从历史核对同一回执', async () => {
  const { client, review, save, saved } = setup(reading())
  client.history.mockResolvedValueOnce({ items: [result(ticket())] })
    .mockRejectedValueOnce(new SessionRequestError('NOT_FOUND', 404))
    .mockResolvedValueOnce({ items: [saved] })
  save.mockRejectedValueOnce(new SessionRequestError('TIMEOUT'))
  await click(first)
  await click(preview)
  await click(approve)
  expect(client.discard).toHaveBeenCalledWith(review)
  expect(screen.queryByRole('region', { name: '预览包内原文' })).toBeNull()
  absent('下载历史 ZIP 1')
  absent(preview)
  expect(button(retry).disabled).toBe(false)
  await click('刷新历史')
  absent(retry)
  expect(button('下载 ZIP')).toBeTruthy()
  expect(save).toHaveBeenCalledOnce()
})

test('only a matching history receipt resolves an unknown save without a second write', async () => {
  const { client, save, saved } = setup()
  await click(first)
  await click(preview)
  save.mockRejectedValueOnce(new SessionRequestError('OPERATION_REUSED', 409, false, undefined, 0, false))
  client.history.mockResolvedValueOnce({ items: [result(ticket()), { ...saved, missing: 1 }] })
  await click(approve)
  expect(button(retry)).toBeTruthy()
  absent('下载 ZIP')
  client.history.mockResolvedValue({ items: [saved] })
  await click('刷新历史')
  absent(retry)
  expect(screen.getByText('交接包已生成')).toBeTruthy()
  await click('下载 ZIP')
  expect(client.download.mock.calls[0]![0]).toBe(saved)
  expect(save).toHaveBeenCalledOnce()
})

test('a refused archive quota is actionable without retrying or discarding older downloads', async () => {
  const { client, save } = setup()
  client.history.mockResolvedValueOnce({ items: [result(ticket())] })
  save.mockRejectedValueOnce(new SessionRequestError('QUOTA_EXCEEDED', 507, false, undefined, 0, false))
  await click(first)
  await click(preview)
  await click(approve)
  expect(screen.getByRole('alert').textContent).toMatch(/暂存额度不足.*32 份.*256 MiB.*24 小时/)
  absent(retry)
  await click('下载历史 ZIP 1')
  expect(client.download).toHaveBeenCalledOnce()
  expect(save).toHaveBeenCalledOnce()
})

test('重新预览遇到缺件只报本次勾选且位置相符的公开编号，撤下旧预览', async () => {
  const shown = reading()
  const item = shown.preview.items[0]!
  if (item.status !== 'unselected') throw new Error('Expected an unselected original')
  item.name = '原始私有名称'
  const { client } = setup(shown)
  await click(first)
  await click(preview)
  fireEvent.click(screen.getByRole('checkbox', { name: original.replace('原件 1', item.name) }))
  client.preview.mockRejectedValueOnce(new SessionRequestError('STALE_PREVIEW', 409, false, {
    missing: [{ code: 'S-01', version: 3, slot: 1, name: '私有文件名' },
      { code: '内部标识', version: 1, slot: 2 }],
  }))
  await click('重新预览')
  const message = screen.getByRole('alert').textContent!
  expect(message).toContain('S-02 第 3 版')
  expect(message).toContain('重新预览')
  expect(message).toContain('原件 1')
  expect(message).not.toMatch(/S-01|原始私有名称|私有文件名|内部标识/)
  expect(screen.queryByText('合成旧原文')).toBeNull()
  expect(client.discard).toHaveBeenCalledWith(shown)
  expect(client.prepare).not.toHaveBeenCalled()
  absent(approve)
})

test('取消勾选的原件不因过时回执重新显示', async () => {
  const { client } = setup(ticket('included'))
  client.preview.mockResolvedValueOnce(ticket())
  await click(first)
  await click(preview)
  fireEvent.click(screen.getByRole('checkbox', { name: original }))
  await click('重新预览')
  fireEvent.click(screen.getByRole('checkbox', { name: original }))
  client.preview.mockRejectedValueOnce(new SessionRequestError('ATTACHMENT_MISSING', 409, false, {
    missing: [{ code: 'S-01', version: 3, slot: 1 }],
  }))
  await click('重新预览')
  const message = screen.getByRole('alert').textContent!
  expect(message).toContain('重新预览')
  expect(message).not.toMatch(/S-01|S-02|原件 1/)
  expect(client.prepare).not.toHaveBeenCalled()
  absent(approve)
})

test.each(['STALE_PREVIEW', 'ATTACHMENT_MISSING'])('a first %s invalidates the old review and identifies lost slots safely', async code => {
  const { client, save } = setup(ticket('included'))
  client.preview.mockResolvedValueOnce(ticket())
  save.mockRejectedValueOnce(new SessionRequestError(code, 409, false, {
    missing: [{ code: 'S-01', version: 3, slot: 1 }, { code: '内部标识', version: 1, slot: 2 }],
  }))
  await click(first)
  await click(preview)
  fireEvent.click(screen.getByRole('checkbox', { name: original }))
  await click('重新预览')
  await click(approve)
  absent(retry)
  absent(approve)
  const message = screen.getByRole('alert').textContent!
  expect(message).toContain('重新预览')
  if (code === 'ATTACHMENT_MISSING') expect(message).toContain('S-02 第 3 版 原件 1')
  expect(message).not.toContain('内部标识')
  client.preview.mockResolvedValueOnce(ticket('missing'))
  await click(preview)
  expect(client.preview.mock.calls[2]![0].selected).toEqual([])
  expect(save).toHaveBeenCalledOnce()
})

test('history stays accessible when all steps are private or the menu cannot be read', async () => {
  const { client } = setup()
  client.choices.mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce({ ...menu, steps: [menu.steps[0]!], records: [menu.records[0]!], sources: [menu.sources[0]!] })
  client.history.mockResolvedValue({ items: [result(ticket())] })
  await click(first)
  await click('下载历史 ZIP 1')
  expect(client.download).toHaveBeenCalledOnce()
  await click('重新读取交接范围')
  expect(button(preview).disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox', { name: /包含讨论 R-01/ }))
  expect(button(preview).disabled).toBe(false)
})

test.each(['version', 'workflow', 'session', 'abort', 'unmount'])('late generation cannot escape %s', async why => {
  const { props, owner, client, save, saved, rerender, unmount } = setup()
  let finish!: (value: HandoffResult) => void
  save.mockImplementationOnce(() => new Promise<HandoffResult>(resolve => { finish = resolve }))
  await click(first)
  await click(preview)
  await click(approve)
  expect(button(approve).disabled).toBe(true)
  if (why === 'version') rerender(<HandoffDesk {...props} target={{ ...props.target, version: 9 }} />)
  if (why === 'workflow') rerender(<HandoffDesk {...props} target={{ ...props.target, workflowId: crypto.randomUUID() }} />)
  if (why === 'session') rerender(<HandoffDesk {...props} client={{ ...client }} signal={new AbortController().signal} />)
  if (why === 'abort') act(() => owner.abort())
  if (why === 'unmount') unmount()
  expect(save.mock.calls[0]![0].aborted).toBe(true)
  await act(async () => finish(saved))
  expect(client.history).toHaveBeenCalledOnce()
  expect(screen.queryByRole('region', { name: first })).toBeNull()
  absent('下载 ZIP')
  absent(retry)
})
