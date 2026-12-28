// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { StrictMode, type ComponentProps } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import type { RecordDetail } from '../../../contracts/records.ts'
import { DeliveryHistory } from './DeliveryHistory.tsx'
import type { DeliveryStatus } from './delivery-history.ts'

const bridge = vi.hoisted(() => ({
  history: vi.fn(), read: vi.fn(), edit: vi.fn(), send: vi.fn(), sendBodyEdit: vi.fn(), confirmedHistory: vi.fn(),
}))
vi.mock('@capacitor/core', () => ({ registerPlugin: () => bridge, Capacitor: {} }))
vi.mock('./confirmed-history.ts', () => ({ readConfirmedHistory: bridge.read }))
vi.mock('./body-edits.ts', () => ({ currentBodyEdit: bridge.edit, sendBodyEdit: bridge.send }))
afterEach(() => { cleanup(); vi.resetAllMocks() })

const uuid = () => crypto.randomUUID()
type Props = ComponentProps<typeof DeliveryHistory>
const row: DeliveryStatus = {
  draftId: uuid(), version: 17, operationId: uuid(), recordId: uuid(), notBefore: 0, state: 'confirmed',
}
const now = '2026-12-24T17:00:00.000Z'
const first: RecordDetail = {
  recordId: row.recordId!, revisionId: uuid(), version: 1, createdAt: now, modifiedAt: now,
  kind: 'note', body: '初始合成文本', sourceRefs: [{ sourceId: uuid(), version: 1 }],
  occurred: { localDate: null, precision: 'unknown' },
  execution: 'draft', sections: {}, relatedIds: [], events: [], filing: 'unfiled', mergedInto: null, mergedIds: [],
}
const latest: RecordDetail = {
  ...first, revisionId: uuid(), version: 2, body: '<a href="https://example.invalid">合成</a>',
  modifiedAt: '2026-12-25T17:00:00.000Z', sections: { result: '合成结果' },
  sourceRefs: [...first.sourceRefs, { sourceId: uuid(), version: 1 }],
  events: [{ kind: 'note', id: uuid(), recordedAt: '2026-12-25T17:00:00.000Z', occurred: first.occurred, body: '合成事件' }],
}
const label = '查看电脑端记录'

function setup() {
  const controller = new AbortController()
  const props: Props = { store: { generation: uuid() } as Props['store'], signal: controller.signal,
    offline: false, ids: [row.draftId], onExpired: vi.fn(), refresh: 0 }
  const waiting = { ...row, operationId: uuid(), version: 18, recordId: null, state: 'waiting' }
  bridge.history.mockResolvedValue({ items: [row, waiting], next: null })
  bridge.edit.mockResolvedValue(null)
  return { props, controller }
}

async function open() {
  const trigger = await screen.findByRole('button', { name: label })
  await act(async () => { fireEvent.click(trigger) })
  return trigger
}

test('only a user-selected receipt loads once, switching cloud versions is read-only and local', async () => {
  const { props } = setup()
  bridge.read.mockResolvedValue([first, latest])
  render(<StrictMode><DeliveryHistory {...props} /></StrictMode>)
  await screen.findByText('等待重试')
  expect(bridge.read).not.toHaveBeenCalled()
  const trigger = await open()
  expect(bridge.read).toHaveBeenCalledWith(props.store, row, expect.any(AbortSignal))
  const dialog = within(screen.getByRole('dialog', { name: '电脑端记录' }))
  expect(dialog.getByText(latest.body)).toBeTruthy()
  expect(dialog.queryByRole('link')).toBeNull()
  expect(dialog.getByText('合成结果')).toBeTruthy()
  expect(dialog.getByText('合成事件')).toBeTruthy()
  expect(dialog.getByText(/来源引用 2 条.*未核验原件/)).toBeTruthy()
  expect(dialog.getByText(/第 2 版（最新）/)).toBeTruthy()
  expect(dialog.queryByRole('textbox')).toBeNull()
  expect(dialog.queryByText(first.body)).toBeNull()
  fireEvent.change(dialog.getByRole('combobox'), { target: { value: '0' } })
  expect(dialog.getByText(first.body)).toBeTruthy()
  expect(dialog.getByText(/来源引用 1 条/)).toBeTruthy()
  expect(dialog.queryByText(latest.body)).toBeNull()
  expect(dialog.queryByText('合成结果')).toBeNull()
  expect(dialog.queryByText('合成事件')).toBeNull()
  expect(bridge.read).toHaveBeenCalledTimes(1)
  fireEvent.click(dialog.getByRole('button', { name: '关闭对话框' }))
  expect(document.activeElement).toBe(trigger)
  expect(screen.queryByText(first.body)).toBeNull()
})

test('a same-session refresh and disconnection preserve an unsent merge but a new session clears it', async () => {
  const { props } = setup()
  bridge.read.mockResolvedValue([first, latest])
  bridge.edit.mockResolvedValue({
    state: 'conflict', baseVersion: 1, baseRevisionId: first.revisionId, body: '本机改动',
  })
  const view = render(<DeliveryHistory {...props} />)
  await open()
  fireEvent.click(await screen.findByText('手工合并正文'))
  const draft = screen.getByLabelText('合并后的正文') as HTMLTextAreaElement
  fireEvent.change(draft, { target: { value: '合并中，未保存' } })
  fireEvent.click(screen.getByRole('checkbox'))
  const submit = screen.getByText('发送合并正文')
  await act(async () => view.rerender(<DeliveryHistory {...props} refresh={1} />))
  expect(screen.getByLabelText('合并后的正文')).toBe(draft)
  await act(async () => view.rerender(<DeliveryHistory {...props} refresh={2} offline />))
  expect(draft.matches(':disabled')).toBe(true)
  expect(submit.matches(':disabled')).toBe(true)
  fireEvent.click(submit)
  expect(bridge.send).not.toHaveBeenCalled()
  await act(async () => view.rerender(<DeliveryHistory {...props} refresh={2} />))
  expect(screen.getByLabelText('合并后的正文')).toBe(draft)
  expect(draft.value).toBe('合并中，未保存')
  expect(bridge.read).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByLabelText('关闭对话框'))
  expect(screen.getByText('继续编辑')).toBeTruthy()
  await act(async () => view.rerender(<DeliveryHistory {...setup().props} />))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(draft.isConnected).toBe(false)
  expect(bridge.send).not.toHaveBeenCalled()
})

test('a late success after disconnection cannot start a new cloud read until explicitly requested', async () => {
  const { props } = setup()
  bridge.read.mockResolvedValue([first])
  let ack!: () => void
  bridge.send.mockReturnValueOnce(new Promise<void>(resolve => { ack = resolve }))
  const view = render(<DeliveryHistory {...props} />)
  await open()
  fireEvent.click(await screen.findByText('编辑最新正文'))
  fireEvent.change(screen.getByLabelText('新正文'), { target: { value: '新增内容' } })
  fireEvent.click(screen.getByText('发送正文修改'))
  expect(bridge.send).toHaveBeenCalledOnce()
  await act(async () => view.rerender(<DeliveryHistory {...props} offline />))
  await act(async () => ack())
  expect(bridge.read).toHaveBeenCalledOnce()
  expect(screen.getByText('重新读取').hasAttribute('disabled')).toBe(true)
  await act(async () => view.rerender(<DeliveryHistory {...props} />))
  expect(bridge.read).toHaveBeenCalledOnce()
  await open()
  expect(bridge.read).toHaveBeenCalledTimes(2)
  expect(bridge.send).toHaveBeenCalledOnce()
})

test('offline receipts cannot load, reconnect never requests history on its own', async () => {
  const { props } = setup()
  const view = render(<DeliveryHistory {...props} offline />)
  const disabled = await open()
  expect(disabled.hasAttribute('disabled')).toBe(true)
  view.rerender(<DeliveryHistory {...props} />)
  await screen.findByText('等待重试')
  expect(bridge.read).not.toHaveBeenCalled()
  bridge.read.mockResolvedValue([first])
  await open()
  expect(screen.getByText(first.body)).toBeTruthy()
  view.rerender(<DeliveryHistory {...props} offline />)
  expect(screen.queryByText(first.body)).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  await screen.findByText('等待联网核验')
  expect(bridge.read).toHaveBeenCalledTimes(1)
})

test.each(['back', 'close', 'account', 'filter', 'page', 'offline', 'abort', 'refresh'])(
  '%s cancels pending reads and ignores late replies across reopenings', async action => {
    const { props, controller } = setup()
    const next = setup().props
    if (action === 'page') {
      const items = Array.from({ length: 10 }, (_, i) => ({ ...row, operationId: uuid(), version: i + 1 }))
      bridge.history.mockResolvedValueOnce({ items, next: items.at(-1)!.operationId })
    }
    let release!: (data: RecordDetail[]) => void
    bridge.read.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const view = render(<DeliveryHistory {...props} />)
    const trigger = (await screen.findAllByText(label))[0]!
    await act(async () => { fireEvent.click(trigger) })
    const request = bridge.read.mock.calls[0]![2] as AbortSignal
    expect(request.aborted).toBe(false)
    expect(screen.getByText('正在读取电脑端记录…')).toBeTruthy()
    await act(async () => {
      switch (action) {
        case 'back':
          expect(window.dispatchEvent(new Event('eln-device-back', { cancelable: true }))).toBe(false)
          break
        case 'close': fireEvent.click(screen.getByLabelText('关闭对话框')); break
        case 'account': view.rerender(<DeliveryHistory {...next} />); break
        case 'filter': fireEvent.change(screen.getByLabelText('筛选发送状态'), { target: { value: 'pending' } }); break
        case 'page': fireEvent.click(screen.getByText('查看更早')); break
        case 'offline': view.rerender(<DeliveryHistory {...props} offline />); break
        case 'abort': controller.abort(); break
        case 'refresh': view.rerender(<DeliveryHistory {...props} refresh={1} />); break
      }
    })
    expect(request.aborted).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
    if (action === 'back' || action === 'account') {
      if (action === 'back') expect(document.activeElement).toBe(trigger)
      bridge.read.mockResolvedValueOnce([{ ...first, body: '新会话合成文本' }])
      await open()
    }
    await act(async () => release([first]))
    expect(screen.queryByText(first.body)).toBeNull()
    if (action === 'back' || action === 'account') expect(screen.getByText('新会话合成文本')).toBeTruthy()
    expect(props.onExpired).not.toHaveBeenCalled()
    expect(next.onExpired).not.toHaveBeenCalled()
  },
)

test.each(['STALE_SESSION', 'SESSION_EXPIRED'])('only the current request may signal %s', async code => {
  const { props } = setup()
  const next = setup().props
  let reject!: (error: Error) => void
  bridge.read.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    .mockRejectedValueOnce(new Error(code))
  const view = render(<DeliveryHistory {...props} />)
  await open()
  view.rerender(<DeliveryHistory {...next} />)
  await act(async () => reject(new Error(code)))
  expect(props.onExpired).not.toHaveBeenCalled()
  expect(next.onExpired).not.toHaveBeenCalled()
  await open()
  expect(next.onExpired).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('dialog')).toBeNull()
})

test.each([
  ['INVALID_RESPONSE', '无法核实记录内容'],
  ['RECORD_UNAVAILABLE', '当前账号无法查看'],
  ['HISTORY_UNAVAILABLE', '完整版本历史'],
  ['synthetic-private-error', '检查网络'],
])('%s is safely described, then retries on demand', async (code, message) => {
  const { props } = setup()
  bridge.read.mockRejectedValueOnce(new Error(code)).mockResolvedValueOnce([first])
  render(<DeliveryHistory {...props} />)
  await open()
  expect(screen.getByRole('alert').textContent).toContain(message)
  expect(document.body.textContent).not.toContain(code)
  expect(bridge.read).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByText('重新读取'))
  await screen.findByText(first.body)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(bridge.read).toHaveBeenCalledTimes(2)
  expect(props.onExpired).not.toHaveBeenCalled()
})

const clickButton = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const comparedBody = (version: number) =>
  screen.getByRole('region', { name: `第 ${version} 版正文` }).textContent

test('comparison keeps the single selection and unsent edit, then refreshes only after explicit submission', async () => {
  const { props } = setup()
  const third = { ...latest, version: 3, revisionId: uuid(), body: '第三版\n' }
  const saved = { ...third, version: 4, revisionId: uuid(), body: '主动确认的新正文' }
  bridge.read.mockResolvedValueOnce([first, latest, third]).mockResolvedValueOnce([first, latest, third, saved])
  bridge.send.mockResolvedValueOnce({ version: saved.version, revisionId: saved.revisionId })
  render(<StrictMode><DeliveryHistory {...props} /></StrictMode>)
  await open()
  const single = screen.getByRole('combobox', { name: '电脑端版本' }) as HTMLSelectElement
  fireEvent.change(single, { target: { value: '0' } })
  clickButton('编辑最新正文')
  const draft = screen.getByRole('textbox', { name: '新正文' }) as HTMLTextAreaElement
  fireEvent.change(draft, { target: { value: saved.body } })
  clickButton('对比两版正文')
  expect(comparedBody(2)).toBe(latest.body)
  expect(comparedBody(3)).toBe(third.body)
  expect(screen.queryByRole('link')).toBeNull()
  expect(within(screen.getByRole('dialog')).queryByRole('textbox')).toBeNull()
  fireEvent.change(screen.getByRole('combobox', { name: '较早版本' }), { target: { value: '1' } })
  expect(comparedBody(1)).toBe(first.body)
  fireEvent.click(screen.getByRole('checkbox', { name: '显示空白符' }))
  expect(comparedBody(3)).toBe('第三版\\n')
  clickButton('返回单版')
  expect(screen.getByRole('combobox', { name: '电脑端版本' })).toBe(single)
  expect(single.value).toBe('0')
  expect(screen.getByRole('textbox', { name: '新正文' })).toBe(draft)
  expect(draft.value).toBe(saved.body)
  expect(bridge.read).toHaveBeenCalledOnce()
  expect(bridge.edit).toHaveBeenCalledOnce()
  expect(bridge.send).not.toHaveBeenCalled()
  await act(async () => { clickButton('发送正文修改') })
  expect(bridge.send).toHaveBeenCalledOnce()
  expect(bridge.send).toHaveBeenCalledWith(props.store, row, 3, third.revisionId, saved.body, expect.any(AbortSignal))
  expect(bridge.read).toHaveBeenCalledTimes(2)
  clickButton('对比两版正文')
  expect(comparedBody(3)).toBe(third.body)
  expect(comparedBody(4)).toBe(saved.body)
})

test('comparison cannot send a prepared merge and device back returns to the guarded conflict editor', async () => {
  const { props } = setup()
  bridge.read.mockResolvedValue([first, latest])
  bridge.edit.mockResolvedValue({
    state: 'conflict', baseVersion: 1, baseRevisionId: first.revisionId, body: '仍待合并的本机修改',
  })
  const view = render(<DeliveryHistory {...props} />)
  await open()
  clickButton('手工合并正文')
  const draft = screen.getByLabelText('合并后的正文') as HTMLTextAreaElement
  fireEvent.change(draft, { target: { value: '已核对但尚未发送' } })
  fireEvent.click(screen.getByRole('checkbox', { name: /已核对电脑端第 2 版/ }))
  const send = screen.getByRole('button', { name: '发送合并正文' })
  expect(send.matches(':disabled')).toBe(false)
  clickButton('对比两版正文')
  expect(comparedBody(1)).toBe(first.body)
  expect(comparedBody(2)).toBe(latest.body)
  expect(screen.queryByRole('button', { name: '发送合并正文' })).toBeNull()
  expect(send.matches(':disabled')).toBe(true)
  fireEvent.click(send)
  const picker = screen.getByRole('combobox', { name: '较新版本' })
  picker.focus()
  expect(document.activeElement).toBe(picker)
  await act(async () => {
    expect(window.dispatchEvent(new Event('eln-device-back', { cancelable: true }))).toBe(false)
  })
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '对比两版正文' }))
  expect(screen.queryByText('继续编辑')).toBeNull()
  expect(screen.getByRole('textbox', { name: '合并后的正文' })).toBe(draft)
  expect(draft.value).toBe('已核对但尚未发送')
  expect(screen.getByText('仍待合并的本机修改')).toBeTruthy()
  clickButton('关闭对话框')
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '继续编辑' }))
  await act(async () => view.rerender(<DeliveryHistory {...props} paused />))
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => view.rerender(<DeliveryHistory {...props} />))
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '继续编辑' }))
  expect(send.matches(':disabled')).toBe(true)
  clickButton('继续编辑')
  expect(document.activeElement).toBe(draft)
  expect(draft.value).toBe('已核对但尚未发送')
  expect(screen.getByRole('checkbox', { name: /已核对电脑端第 2 版/, checked: true })).toBeTruthy()
  expect(screen.getByRole('button', { name: '发送合并正文' }).matches(':disabled')).toBe(false)
  expect(bridge.read).toHaveBeenCalledOnce()
  expect(bridge.edit).toHaveBeenCalledOnce()
  expect(bridge.send).not.toHaveBeenCalled()
})

test('reusing the exact conflict text on a new baseline still protects the merge across refresh and close', async () => {
  const { props } = setup()
  const body = '完整保留第一版的手机修改'
  bridge.read.mockResolvedValue([first, latest])
  bridge.edit.mockResolvedValue({ state: 'conflict', baseVersion: 1, baseRevisionId: first.revisionId, body })
  const view = render(<DeliveryHistory {...props} />)
  await open()
  clickButton('手工合并正文')
  const field = screen.getByLabelText('合并后的正文') as HTMLTextAreaElement
  fireEvent.change(field, { target: { value: body } })
  fireEvent.click(screen.getByRole('checkbox', { name: /已核对电脑端第 2 版/ }))
  clickButton('对比两版正文')
  await act(async () => view.rerender(<DeliveryHistory {...props} refresh={1} />))
  clickButton('返回单版')
  clickButton('关闭对话框')
  clickButton('继续编辑')
  expect(screen.getByLabelText('合并后的正文')).toBe(field)
  expect(field.value).toBe(body)
  expect(screen.getByRole('checkbox', { checked: true })).toBeTruthy()
  expect(bridge.read).toHaveBeenCalledOnce()
  expect(bridge.send).not.toHaveBeenCalled()
})

test('switching accounts drops both compared bodies and requires reopening even for the same receipt', async () => {
  const { props } = setup()
  const next = setup().props
  bridge.read.mockResolvedValueOnce([first, latest]).mockResolvedValueOnce([{ ...first, body: '新账号唯一版' }])
  const view = render(<DeliveryHistory {...props} />)
  await open()
  clickButton('编辑最新正文')
  const draft = screen.getByLabelText('新正文')
  fireEvent.change(draft, { target: { value: '旧账号尚未发送的修改' } })
  clickButton('对比两版正文')
  expect(comparedBody(1)).toBe(first.body)
  await act(async () => view.rerender(<DeliveryHistory {...next} />))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(draft.isConnected).toBe(false)
  expect(document.body.textContent).not.toContain(first.body)
  expect(document.body.textContent).not.toContain(latest.body)
  expect(bridge.read).toHaveBeenCalledOnce()
  await open()
  expect(bridge.read).toHaveBeenCalledTimes(2)
  expect(bridge.read).toHaveBeenLastCalledWith(next.store, row, expect.any(AbortSignal))
  expect(screen.getByText('新账号唯一版')).toBeTruthy()
  expect(within(screen.getByRole('dialog')).queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('button', { name: '对比两版正文' })).toBeNull()
  expect(bridge.send).not.toHaveBeenCalled()
})

test('acknowledging an edit during comparison removes the old pair until the new single version arrives', async () => {
  const { props } = setup()
  const saved = { ...latest, version: 3, revisionId: uuid(), body: '发送后重新核对的第三版' }
  let sent!: () => void
  let refreshed!: (versions: RecordDetail[]) => void
  bridge.send.mockReturnValueOnce(new Promise(resolve => {
    sent = () => resolve({ version: saved.version, revisionId: saved.revisionId })
  }))
  bridge.read.mockResolvedValueOnce([first, latest])
    .mockReturnValueOnce(new Promise<RecordDetail[]>(resolve => { refreshed = resolve }))
  render(<DeliveryHistory {...props} />)
  await open()
  clickButton('编辑最新正文')
  const draft = screen.getByLabelText('新正文')
  fireEvent.change(draft, { target: { value: saved.body } })
  clickButton('发送正文修改')
  clickButton('对比两版正文')
  expect(comparedBody(1)).toBe(first.body)
  expect(comparedBody(2)).toBe(latest.body)
  expect(bridge.read).toHaveBeenCalledOnce()
  await act(async () => sent())
  expect(bridge.read).toHaveBeenCalledTimes(2)
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText('正在读取电脑端记录…')).toBeTruthy()
  expect(dialog.queryByText(/^(对比两版正文|返回单版)$/)).toBeNull()
  expect(dialog.queryByRole('combobox', { hidden: true })).toBeNull()
  expect(dialog.queryByRole('textbox', { hidden: true })).toBeNull()
  expect(draft.isConnected).toBe(false)
  for (const body of [first.body, latest.body, saved.body]) expect(document.body.textContent).not.toContain(body)
  await act(async () => refreshed([first, latest, saved]))
  expect(dialog.getByText(saved.body)).toBeTruthy()
  expect(dialog.getByRole('combobox')).toBe(dialog.getByLabelText('电脑端版本'))
  expect(dialog.queryByRole('region', { name: /^第 \d+ 版正文$/ })).toBeNull()
  clickButton('对比两版正文')
  expect(comparedBody(2)).toBe(latest.body)
  expect(comparedBody(3)).toBe(saved.body)
  expect(bridge.read).toHaveBeenCalledTimes(2)
  expect(bridge.send).toHaveBeenCalledOnce()
})

test('a changed generation on the same store and signal revokes the comparison and draft without rereading', async () => {
  const { props } = setup()
  let generation = uuid()
  Object.defineProperty(props.store, 'generation', { get: () => generation })
  bridge.read.mockResolvedValueOnce([first, latest])
  const view = render(<DeliveryHistory {...props} />)
  await open()
  clickButton('编辑最新正文')
  const draft = screen.getByLabelText('新正文')
  fireEvent.change(draft, { target: { value: '上一代次的未发送正文' } })
  clickButton('对比两版正文')
  expect(comparedBody(1)).toBe(first.body)
  expect(comparedBody(2)).toBe(latest.body)
  generation = uuid()
  await act(async () => view.rerender(<DeliveryHistory {...props} />))
  expect(props.onExpired).toHaveBeenCalledOnce()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(draft.isConnected).toBe(false)
  for (const text of [first.body, latest.body, '上一代次的未发送正文']) expect(document.body.textContent).not.toContain(text)
  expect(bridge.read).toHaveBeenCalledOnce()
  expect(bridge.edit).toHaveBeenCalledOnce()
  expect(bridge.send).not.toHaveBeenCalled()
})

test('a stale in-flight edit clears the active comparison and its hidden draft without prompting or reloading', async () => {
  const { props } = setup()
  bridge.read.mockResolvedValueOnce([first, latest])
  let reject!: (reason: Error) => void
  bridge.send.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
  render(<DeliveryHistory {...props} />)
  await open()
  clickButton('编辑最新正文')
  const draft = screen.getByLabelText('新正文')
  fireEvent.change(draft, { target: { value: '会话过期前提交的正文' } })
  clickButton('发送正文修改')
  expect(bridge.send).toHaveBeenCalledOnce()
  clickButton('对比两版正文')
  expect(comparedBody(1)).toBe(first.body)
  expect(comparedBody(2)).toBe(latest.body)
  await act(async () => reject(new Error('STALE_SESSION')))
  expect(props.onExpired).toHaveBeenCalledOnce()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(draft.isConnected).toBe(false)
  for (const text of [first.body, latest.body, '会话过期前提交的正文']) expect(document.body.textContent).not.toContain(text)
  expect(bridge.read).toHaveBeenCalledOnce()
  expect(bridge.send).toHaveBeenCalledOnce()
})

test('pause keeps the selected pair and unsent text locally, while revocation removes both', async () => {
  const { props, controller } = setup()
  const third = { ...latest, version: 3, revisionId: uuid(), body: '合成第三版' }
  bridge.read.mockResolvedValueOnce([first, latest, third])
  const view = render(<DeliveryHistory {...props} />)
  await open()
  clickButton('编辑最新正文')
  const draft = screen.getByLabelText('新正文') as HTMLTextAreaElement
  fireEvent.change(draft, { target: { value: '挂起前未发送的草稿' } })
  clickButton('对比两版正文')
  fireEvent.change(screen.getByRole('combobox', { name: '较早版本' }), { target: { value: '1' } })
  expect(comparedBody(1)).toBe(first.body)
  await act(async () => view.rerender(<DeliveryHistory {...props} paused />))
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => view.rerender(<DeliveryHistory {...props} />))
  expect(comparedBody(1)).toBe(first.body)
  expect(comparedBody(3)).toBe(third.body)
  clickButton('返回单版')
  expect(screen.getByRole('textbox', { name: '新正文' })).toBe(draft)
  expect(draft.value).toBe('挂起前未发送的草稿')
  clickButton('对比两版正文')
  await act(async () => controller.abort())
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(draft.isConnected).toBe(false)
  for (const text of [first.body, latest.body, third.body, draft.value]) expect(document.body.textContent).not.toContain(text)
  expect(bridge.read).toHaveBeenCalledOnce()
  expect(bridge.edit).toHaveBeenCalledOnce()
  expect(bridge.send).not.toHaveBeenCalled()
})

test.each([{ recordId: uuid() }, { version: 3 }])('a broken history chain blocks both editing and comparison (%j)', async patch => {
  const { props } = setup()
  bridge.read.mockResolvedValueOnce([first, { ...latest, ...patch }])
  render(<DeliveryHistory {...props} />)
  await open()
  expect(screen.getByRole('alert')).toBeTruthy()
  expect(document.body.textContent).not.toContain(latest.body)
  expect(screen.queryByRole('button', { name: '对比两版正文' })).toBeNull()
  expect(bridge.edit).not.toHaveBeenCalled()
})

const written = { ...latest, version: 3, revisionId: uuid(), body: '  合成保存正文\n' }
const following = { ...written, version: 4, revisionId: uuid(), body: '稍后又编辑的第四版' }

const authorId = uuid()
function historyReply(versions: readonly RecordDetail[]) {
  const items = versions.map(snapshot => ({
    version: snapshot.version, revisionId: snapshot.revisionId, snapshot,
    action: snapshot.version === 1 ? 'create' : snapshot.version === 2 ? 'event' : 'edit',
    authorId, createdAt: snapshot.modifiedAt, reason: null, undoes: null, restores: null, evidence: [],
  }))
  return {
    operationId: row.operationId, recordId: row.recordId, draftId: row.draftId, version: row.version,
    revisionId: first.revisionId, history: { items },
  }
}

async function acknowledge(snapshot: RecordDetail) {
  // Keep the real command and receipt checks. Only the native endpoint returns synthetic data.
  const { sendBodyEdit } = await vi.importActual<typeof import('./body-edits.ts')>('./body-edits.ts')
  bridge.send.mockImplementationOnce(sendBodyEdit)
  bridge.sendBodyEdit.mockResolvedValueOnce({
    operationId: row.operationId, recordId: row.recordId, version: snapshot.version, revisionId: snapshot.revisionId,
  })
}

test.each([
  ['rollback', [first]],
  ['stale head', [first, latest]],
  ['another revision at the confirmed position', [first, latest, { ...written, revisionId: uuid() }, following]],
  ['different saved text', [first, latest, { ...written, body: written.body.trim() }]],
  ['reordered originals in the saved revision', [first, latest, { ...written, sourceRefs: [...written.sourceRefs].reverse() }]],
  ['changed original version in the saved revision', [first, latest, { ...written,
    sourceRefs: written.sourceRefs.map(ref => ({ ...ref, version: ref.version + 1 })) }]],
  ['changed sections in the saved revision', [first, latest, { ...written, sections: {} }, following]],
  ['substituted baseline', [first, { ...latest, revisionId: uuid() }, written]],
  ['rewritten prefix', [{ ...first, body: '被替换的首版' }, latest, written]],
] as const)('a successful save blocks %s and rechecks the original receipt on retry', async (_, corrupted) => {
  const { props } = setup()
  await acknowledge(written)
  const { readConfirmedHistory } = await vi.importActual<typeof import('./confirmed-history.ts')>('./confirmed-history.ts')
  bridge.read.mockImplementation(readConfirmedHistory)
  for (const versions of [[first, latest], corrupted, [first, latest], [first, latest, written, following]]) {
    bridge.confirmedHistory.mockResolvedValueOnce(historyReply(versions))
  }
  render(<DeliveryHistory {...props} />)
  await open()
  clickButton('编辑最新正文')
  fireEvent.change(screen.getByLabelText('新正文'), { target: { value: written.body } })
  await act(async () => { clickButton('发送正文修改') })
  const dialog = within(screen.getByRole('dialog'))
  for (const count of [2, 3]) {
    expect(bridge.confirmedHistory).toHaveBeenCalledTimes(count)
    // The envelope passes the ordinary history checks. It still fails the save-specific checks.
    await expect(bridge.read.mock.results[count - 1]!.value).resolves.toEqual(count === 2 ? corrupted : [first, latest])
    expect(dialog.queryByRole('combobox', { hidden: true })).toBeNull()
    expect(bridge.edit).toHaveBeenCalledOnce()
    expect(dialog.getByRole('alert').textContent).toContain('无法核实')
    expect(dialog.queryByText('编辑最新正文')).toBeNull()
    expect(dialog.queryByText('对比两版正文')).toBeNull()
    for (const item of corrupted) expect(document.body.textContent).not.toContain(item.body)
    await act(async () => { clickButton('重新读取') })
  }
  expect(dialog.getByText(following.body)).toBeTruthy()
  clickButton('对比两版正文')
  expect(comparedBody(3)).toBe(written.body)
  expect(comparedBody(4)).toBe(following.body)
  expect(bridge.confirmedHistory).toHaveBeenCalledTimes(4)
  expect(bridge.sendBodyEdit).toHaveBeenCalledExactlyOnceWith({
    generation: props.store.generation, operationId: row.operationId, baseVersion: latest.version,
    baseRevisionId: latest.revisionId, body: written.body,
  })
})

test('replaying an older pending edit can confirm a revision already inside the displayed history', async () => {
  const { props } = setup()
  const history = [first, latest, written, following]
  bridge.read.mockResolvedValue(history)
  bridge.edit.mockResolvedValueOnce({
    state: 'pending', baseVersion: 2, baseRevisionId: latest.revisionId, body: written.body,
  })
  await acknowledge(written)
  render(<DeliveryHistory {...props} />)
  await open()
  await act(async () => { clickButton('重试原修改') })
  expect(screen.getByText(following.body)).toBeTruthy()
  expect(screen.getByText('编辑最新正文')).toBeTruthy()
  expect(bridge.read).toHaveBeenCalledTimes(2)
  expect(bridge.sendBodyEdit).toHaveBeenCalledExactlyOnceWith({
    generation: props.store.generation, operationId: row.operationId, baseVersion: 2,
    baseRevisionId: latest.revisionId, body: written.body,
  })
})

test('a lost reply and local confirmation require an explicit read with the exact submitted body', async () => {
  const { props } = setup()
  bridge.read.mockResolvedValueOnce([first, latest])
    .mockResolvedValueOnce([first, latest, { ...written, body: written.body.trim() }])
    .mockResolvedValueOnce([first, latest, written])
  bridge.send.mockRejectedValueOnce(new Error('EDIT_UNAVAILABLE'))
  bridge.edit.mockResolvedValueOnce(null).mockResolvedValueOnce({
    state: 'confirmed', baseVersion: 2, baseRevisionId: latest.revisionId, body: written.body,
  })
  render(<DeliveryHistory {...props} />)
  await open()
  clickButton('编辑最新正文')
  fireEvent.change(screen.getByLabelText('新正文'), { target: { value: written.body } })
  await act(async () => { clickButton('发送正文修改') })
  expect(bridge.read).toHaveBeenCalledOnce()
  await act(async () => { clickButton('刷新电脑端版本') })
  expect(screen.getByRole('alert').textContent).toContain('无法核实')
  await act(async () => { clickButton('重新读取') })
  expect(screen.getByText('编辑最新正文')).toBeTruthy()
  clickButton('对比两版正文')
  expect(comparedBody(3)).toBe(written.body)
  expect(bridge.send).toHaveBeenCalledOnce()
})

test('manual conflict refresh can load the competing body without a successful save', async () => {
  const { props } = setup()
  bridge.read.mockResolvedValueOnce([first, latest]).mockResolvedValueOnce([first, latest, written])
  bridge.edit.mockResolvedValue({
    state: 'conflict', baseVersion: 2, baseRevisionId: latest.revisionId, body: '未确认的手机输入',
  })
  render(<DeliveryHistory {...props} />)
  await open()
  await act(async () => { clickButton('刷新电脑端版本后再合并') })
  expect(screen.getByText('未确认的手机输入')).toBeTruthy()
  expect(screen.getByText('手工合并正文')).toBeTruthy()
  expect(bridge.read).toHaveBeenCalledTimes(2)
  expect(bridge.send).not.toHaveBeenCalled()
})
