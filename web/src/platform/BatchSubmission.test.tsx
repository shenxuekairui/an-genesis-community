// @vitest-environment jsdom
import { StrictMode, Suspense, type ComponentProps } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { previewCounts, type BatchPreviewRequest, type BatchReceipt } from '../../../contracts/batches.ts'
import { BatchWorkspace } from './BatchWorkspace.tsx'
import { SessionRequestError } from './request-error.ts'

afterEach(cleanup)
type Client = ComponentProps<typeof BatchWorkspace>['client']
const button = (name: string) => screen.getByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const select = (name: RegExp, value: string) =>
  fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } })
const text = () => screen.getByRole('textbox', { name: '原始表格' }) as HTMLTextAreaElement
const confirm = () => screen.getByRole('checkbox', { name: '确认所选行已实际执行' }) as HTMLInputElement
const commit = '提交所选行'
const retry = '重试原提交'
const uuid = () => crypto.randomUUID()

function receipt({ batchId, rowKind, rows }: BatchPreviewRequest): BatchReceipt {
  return { batchId, rowKind, counts: previewCounts(rowKind, rows.length),
    rows: rows.map(({ rowId }) => ({ rowId, targetId: uuid() })) }
}

function binding() {
  const signal = new AbortController().signal
  const owner = { userId: uuid(), spaceId: uuid(), generation: 1 }
  const preview = vi.fn<Client['preview']>(async ({ batchId, rowKind, rows }) => ({
    batchId, rowKind, counts: previewCounts(rowKind, rows.length), canCommit: true,
    rows: rows.map(({ rowId }) => ({ rowId, status: 'ready' as const })),
  }))
  const write = vi.fn<Client['commit']>(async input => receipt(input.request))
  return { client: { signal, owner, preview, inspect: vi.fn(), undo: vi.fn(), commit: write }, preview, write }
}

async function prepare(kind: BatchPreviewRequest['rowKind'], suspendable = false) {
  const host = binding()
  const onDirtyChange = vi.fn()
  const block = new Promise<void>(() => {})
  function Gate({ hidden }: { hidden: boolean }) {
    if (hidden) throw block
    return null
  }
  const draw = (offline = false, client = host.client, hidden = false) => <StrictMode>
    {suspendable ? <Suspense fallback={<p>隐藏草稿</p>}>
      <BatchWorkspace {...{ client, offline, onDirtyChange }} /><Gate hidden={hidden} />
    </Suspense> : <BatchWorkspace {...{ client, offline, onDirtyChange }} />}
  </StrictMode>
  const view = render(draw())
  const sample = kind === 'sample'
  const table = sample ? '名称\t状态\n甲\t在库\n未选\t在库\n乙\t在库' :
    kind === 'reading' ? '名称\t状态\n甲\tpending' : '正文\n运行甲'
  fireEvent.change(text(), { target: { value: table } })
  if (kind === 'run') select(/运行正文/, '正文')
  else {
    fireEvent.click(screen.getByRole('radio', { name: sample ? '每行一个样品' : '每行一个读数' }))
    if (sample) fireEvent.click(screen.getByRole('checkbox', { name: '选择第 3 行' }))
    select(sample ? /样品名称/ : /读数名称/, '名称')
    select(sample ? /样品状态/ : /读数状态/, '状态')
  }
  click('复核所选行')
  expect(screen.queryByRole('button', { name: commit })).toBeNull()
  await act(async () => { click('确认预检') })
  await screen.findByText('送验行预检通过')
  expect(host.write).not.toHaveBeenCalled()
  expect(screen.getByText(/按最近提交的组依次撤销/)).toBeTruthy()
  return { ...host, hide: (hidden: boolean) => view.rerender(draw(false, host.client, hidden)), request: host.preview.mock.calls[0]![0], table, onDirtyChange,
    update: (offline: boolean, client = host.client) => view.rerender(draw(offline, client)) }
}

test('sample submission retains unselected rows and binds targets to the reviewed original lines', async () => {
  const h = await prepare('sample')
  const result = receipt(h.request)
  h.write.mockResolvedValueOnce(result)
  expect(screen.queryByLabelText('确认所选行已实际执行')).toBeNull()
  const submit = button(commit)
  await act(async () => { fireEvent.click(submit); fireEvent.click(submit) })
  const detail = within(await screen.findByRole('region', { name: '提交回执' }))
  expect(h.write).toHaveBeenCalledOnce()
  expect(h.write.mock.calls[0]![0]).toEqual({ request: h.request })
  expect(result.rows).toHaveLength(2)
  for (const [i, row] of result.rows.entries()) {
    const line = detail.getByText(i ? '第 4 行' : '第 2 行').closest('tr')!
    expect(line.textContent).toContain(row.rowId)
    expect(line.textContent).toContain(row.targetId)
  }
  expect(text().value).toBe(h.table)
  expect(text().readOnly).toBe(true)
  expect(h.onDirtyChange).toHaveBeenLastCalledWith(true)
  expect(screen.queryByRole('button', { name: commit })).toBeNull()
  click('开始新表格')
  click('保留原表')
  expect(text().value).toContain('未选')
  click('开始新表格')
  click('确认开始')
  expect(text().value).toBe('')
  expect(h.onDirtyChange).toHaveBeenLastCalledWith(false)
})

test('readings require one shared run body and fresh execution confirmation after edits', async () => {
  const h = await prepare('reading')
  const body = screen.getByRole('textbox', { name: '本次运行正文' })
  expect(confirm().disabled).toBe(true)
  expect(button(commit).matches(':disabled')).toBe(true)
  fireEvent.change(body, { target: { value: '合成正文' } })
  fireEvent.click(confirm())
  select(/运行状态/, 'running')
  expect(confirm().checked).toBe(false)
  fireEvent.click(confirm())
  await act(async () => { click(commit) })
  await screen.findByText('已提交')
  expect(h.write.mock.calls[0]![0]).toEqual({ request: h.request, execution: {
    confirmedRowIds: h.request.selectedRowIds, state: 'running', body: '合成正文',
  } })
  expect(h.onDirtyChange).toHaveBeenLastCalledWith(false)
  click('开始新表格')
  expect(text().value).toBe('')
})

test('an authoritative first refusal permits corrections but requires a new confirmation and key', async () => {
  const h = await prepare('run')
  h.write.mockRejectedValueOnce(new SessionRequestError('VERSION_CONFLICT', 409, false, undefined, 0, false))
  expect(button(commit).matches(':disabled')).toBe(true)
  fireEvent.click(confirm())
  await act(async () => { click(commit) })
  await screen.findByText(/批次或关联数据已变化/)
  expect(text().readOnly).toBe(false)
  expect(button('返回映射').matches(':enabled')).toBe(true)
  expect(confirm().checked).toBe(false)
  fireEvent.click(confirm())
  await act(async () => { click(commit) })
  await screen.findByText('已提交')
  const [first, second] = h.write.mock.calls
  expect(first![1]).not.toBe(second![1])
  expect(second![0]).toEqual({ request: h.request,
    execution: { state: 'ended', confirmedRowIds: h.request.selectedRowIds } })
})

test('network transitions and a denied replay keep the immutable original write until its receipt', async () => {
  const h = await prepare('run')
  let lose!: (error: Error) => void
  h.write.mockImplementationOnce(() => new Promise<BatchReceipt>((_, reject) => { lose = reject }))
    .mockRejectedValueOnce(new SessionRequestError('FORBIDDEN', 403, false, undefined, 0, false))
  fireEvent.click(confirm())
  await act(async () => { click(commit) })
  h.update(true)
  expect(h.write.mock.calls[0]![2]?.aborted).toBe(false)
  await act(async () => lose(new SessionRequestError('NETWORK_INTERRUPTED')))
  expect(button(retry).matches(':disabled')).toBe(true)
  expect(text().readOnly).toBe(true)
  expect(screen.getByRole('combobox', { name: /运行正文/ }).matches(':disabled')).toBe(true)
  expect(screen.getByRole('radio', { name: '每行一个样品' }).matches(':disabled')).toBe(true)
  for (const name of ['返回映射', '取消全选', '放弃草稿']) expect(button(name).matches(':disabled')).toBe(true)
  h.update(false)
  await act(async () => { click(retry) })
  await screen.findByText(/提交结果尚未确认/)
  expect(text().readOnly).toBe(true)
  await act(async () => { click(retry) })
  await screen.findByText('已提交')
  expect(h.write).toHaveBeenCalledTimes(3)
  for (const [body, key] of h.write.mock.calls.slice(1)) {
    expect(key).toBe(h.write.mock.calls[0]![1])
    expect(body).toEqual(h.write.mock.calls[0]![0])
  }
})

test('replacement removes both the pending submission and a late success from the previous account', async () => {
  const h = await prepare('sample')
  let finish!: (value: BatchReceipt) => void
  h.write.mockImplementationOnce(() => new Promise<BatchReceipt>(resolve => { finish = resolve }))
  await act(async () => { click(commit) })
  const next = binding()
  h.update(false, next.client)
  expect(h.write.mock.calls[0]![2]?.aborted).toBe(true)
  await act(async () => finish(receipt(h.request)))
  expect(text().value).toBe('')
  expect(screen.queryByText('已提交')).toBeNull()
  expect(screen.queryByRole('button', { name: retry })).toBeNull()
  expect(next.write).not.toHaveBeenCalled()
})

test('continues only unsubmitted sample lines in a fresh draft and requires explicit selection', async () => {
  const h = await prepare('sample')
  await act(async () => { click(commit) })
  await screen.findByText('已提交')
  const first = h.request.batchId
  click('继续编辑未提交行')
  expect(text().value).toBe('名称\t状态\n未选\t在库\n')
  expect(text().readOnly).toBe(false)
  const pick = screen.getByRole('checkbox', { name: '选择第 2 行' }) as HTMLInputElement
  expect(pick.checked).toBe(false)
  expect(h.write).toHaveBeenCalledOnce()
  fireEvent.change(text(), { target: { value: '名称\t状态\n补正\t冷藏' } })
  fireEvent.click(screen.getByRole('checkbox', { name: '选择第 2 行' }))
  select(/样品名称/, '名称')
  select(/样品状态/, '状态')
  click('复核所选行')
  await act(async () => { click('确认预检') })
  await screen.findByText('送验行预检通过')
  await act(async () => { click(commit) })
  await screen.findByText('已提交')
  expect(h.write).toHaveBeenCalledTimes(2)
  const next = h.write.mock.calls[1]![0].request
  expect(next.batchId).not.toBe(first)
  expect(next.rows.map(row => row.changes)).toEqual([{ label: '补正', state: '冷藏' }])
})

test('temporary offline state keeps the shared body and running state but resets consent', async () => {
  const h = await prepare('reading')
  fireEvent.change(screen.getByLabelText('本次运行正文'), { target: { value: '记录未完成' } })
  select(/运行状态/, 'running')
  fireEvent.click(confirm())
  h.update(true)
  h.update(false)
  select(/读数名称/, '名称')
  select(/读数状态/, '状态')
  click('复核所选行')
  await act(async () => { click('确认预检') })
  await screen.findByText('送验行预检通过')
  expect((screen.getByLabelText('本次运行正文') as HTMLTextAreaElement).value).toBe('记录未完成')
  expect((screen.getByLabelText('运行状态') as HTMLSelectElement).value).toBe('running')
  expect(confirm().checked).toBe(false)
  expect(h.write).not.toHaveBeenCalled()
})

test('stopping a stalled wait keeps the attempt locked and ignores its late answer', async () => {
  const h = await prepare('run')
  let finish!: (value: BatchReceipt) => void
  h.write.mockImplementationOnce(() => new Promise<BatchReceipt>(resolve => { finish = resolve }))
  fireEvent.click(confirm())
  await act(async () => { click(commit) })
  click('停止等待')
  expect(text().readOnly).toBe(true)
  expect(h.write.mock.calls[0]![2]?.aborted).toBe(true)
  await act(async () => finish(receipt(h.request)))
  expect(screen.queryByText('已提交')).toBeNull()
  await act(async () => { click(retry) })
  await screen.findByText('已提交')
  expect(h.write.mock.calls[1]!.slice(0, 2)).toEqual(h.write.mock.calls[0]!.slice(0, 2))
})

test('clearing and replacing the table retains separately typed execution information until explicit discard', async () => {
  const h = await prepare('reading')
  fireEvent.change(screen.getByLabelText('本次运行正文'), { target: { value: '操作记录' } })
  select(/运行状态/, 'running')
  fireEvent.click(confirm())
  fireEvent.change(text(), { target: { value: '' } })
  expect(h.onDirtyChange).toHaveBeenLastCalledWith(true)
  expect(button('放弃草稿').matches(':enabled')).toBe(true)
  fireEvent.change(text(), { target: { value: h.table } })
  select(/读数名称/, '名称')
  select(/读数状态/, '状态')
  click('复核所选行')
  await act(async () => { click('确认预检') })
  await screen.findByText('送验行预检通过')
  fireEvent.click(screen.getByRole('radio', { name: '每行一个样品' }))
  click('保留运行信息')
  expect((screen.getByLabelText('本次运行正文') as HTMLTextAreaElement).value).toBe('操作记录')
  expect((screen.getByLabelText('运行状态') as HTMLSelectElement).value).toBe('running')
  expect(confirm().checked).toBe(false)
  fireEvent.change(text(), { target: { value: '' } })
  click('放弃草稿')
  click('确认放弃')
  expect(h.onDirtyChange).toHaveBeenLastCalledWith(false)
  expect(h.write).not.toHaveBeenCalled()
})

test('impact is read only, revokes stale responses and tells which later change blocks the group', async () => {
  const h = await prepare('sample')
  const result = receipt(h.request)
  h.write.mockResolvedValueOnce(result)
  await act(async () => { click(commit) })
  await screen.findByText('已提交')
  const operationId = h.write.mock.calls[0]![1]
  const lookup = '查看撤销影响'
  const response = { ...result, operationId, ordinal: 1, counts: { runs: 0, samples: 2, readings: 0 },
    blockers: ['sampleChanged', 'referenced'] }
  const inspect = h.client.inspect
  let resume!: () => void
  inspect.mockImplementationOnce(() => new Promise(resolve => { resume = () => resolve(response) }))
  click(lookup)
  expect(inspect.mock.calls[0]!.slice(0, 3)).toEqual([result, operationId, 1])
  h.update(true)
  expect(inspect.mock.calls[0]![3].aborted).toBe(true)
  expect(button(lookup).matches(':disabled')).toBe(true)
  await act(async () => resume())
  expect(screen.queryByText(/无法整组撤销/)).toBeNull()
  h.update(false)
  inspect.mockResolvedValueOnce(response)
  click(lookup)
  await screen.findByText(/无法整组撤销。样品已有后续状态。已有其他记录引用/)
  inspect.mockRejectedValueOnce(new SessionRequestError('STALE_PREVIEW', 409))
  click(lookup)
  await screen.findByText(/这组回执已失效/)
  expect(screen.queryByText(/无法整组撤销/)).toBeNull()
  expect(h.write).toHaveBeenCalledOnce()
})

test('cancelling never writes, and an uncertain undo keeps one key until the original result is known', async () => {
  const h = await prepare('sample')
  const sample = receipt(h.request)
  h.write.mockResolvedValueOnce(sample)
  await act(async () => { click(commit) })
  await screen.findByText('已提交')
  const operationId = h.write.mock.calls[0]![1]
  const impact = { ...sample, operationId, ordinal: 1, counts: { runs: 0, samples: 2, readings: 0 }, blockers: [] }
  h.client.inspect.mockResolvedValue(impact)
  await act(async () => { click('查看撤销影响') })
  await screen.findByText('撤销本组')
  click('撤销本组')
  click('保留本组')
  expect(h.client.undo).not.toHaveBeenCalled()
  h.client.undo.mockRejectedValueOnce(new SessionRequestError('REQUEST_INTERRUPTED'))
  click('撤销本组')
  await act(async () => { click('确认整组撤销') })
  await screen.findByText(/撤销结果尚未确认/)
  expect(button('开始新表格').matches(':disabled')).toBe(true)
  expect(button('同批补交').matches(':disabled')).toBe(true)
  h.update(true)
  expect(button('重试原撤销').matches(':disabled')).toBe(true)
  h.update(false)
  await act(async () => { click('重试原撤销') })
  await screen.findByText('已撤销第 1 组')
  expect(h.client.undo.mock.calls.map(args => args.slice(0, 2))).toEqual([
    [impact, expect.any(String)], h.client.undo.mock.calls[0]!.slice(0, 2),
  ])
  expect(screen.queryByText('同批补交')).toBeNull()
  expect(button('开始新表格').matches(':enabled')).toBe(true)
})

test('a newly referenced group needs a fresh impact check after confirmed rejection', async () => {
  const h = await prepare('sample')
  const sample = receipt(h.request)
  h.write.mockResolvedValueOnce(sample)
  await act(async () => { click(commit) })
  await screen.findByText('已提交')
  h.client.inspect.mockResolvedValueOnce({ ...sample, operationId: h.write.mock.calls[0]![1], ordinal: 1,
    counts: { runs: 0, samples: 2, readings: 0 }, blockers: [] })
  await act(async () => { click('查看撤销影响') })
  await screen.findByText('撤销本组')
  h.client.undo.mockRejectedValueOnce(new SessionRequestError('STALE_PREVIEW', 409, false, undefined, 0, false))
  click('撤销本组')
  await act(async () => { click('确认整组撤销') })
  await screen.findByText(/撤销未写入/)
  expect(screen.queryByText('撤销本组')).toBeNull()
  expect(button('查看撤销影响').matches(':enabled')).toBe(true)
})

test('hidden submission and undo recover transport without replacing the pending keys', async () => {
  const h = await prepare('sample', true)
  const sample = receipt(h.request)
  h.write.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce(sample)
  await act(async () => { click(commit) })
  h.hide(true)
  expect(h.write.mock.calls[0]![2]?.aborted).toBe(true)
  h.hide(false)
  await act(async () => { click(retry) })
  await screen.findByText('已提交')
  expect(h.write.mock.calls[1]!.slice(0, 2)).toEqual(h.write.mock.calls[0]!.slice(0, 2))
  h.client.inspect.mockResolvedValueOnce({ ...sample, operationId: h.write.mock.calls[0]![1], ordinal: 1,
    counts: { runs: 0, samples: 2, readings: 0 }, blockers: [] })
  await act(async () => { click('查看撤销影响') })
  await screen.findByText('撤销本组')
  h.client.undo.mockImplementationOnce(() => new Promise(() => {}))
  click('撤销本组')
  await act(async () => { click('确认整组撤销') })
  h.hide(true)
  expect(h.client.undo.mock.calls[0]![2].aborted).toBe(true)
  h.hide(false)
  await act(async () => { click('重试原撤销') })
  await screen.findByText('已撤销第 1 组')
  expect(h.client.undo.mock.calls[1]!.slice(0, 2)).toEqual(h.client.undo.mock.calls[0]!.slice(0, 2))
})
