// @vitest-environment jsdom
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { previewCounts, type BatchPreview, type BatchPreviewRequest } from '../../../contracts/batches.ts'
import { exampleSession } from '../../../contracts/examples.ts'
import { createSessionClient } from './session-client.ts'
import { BatchWorkspace } from './BatchWorkspace.tsx'

afterEach(cleanup)

type Call = { body: BatchPreviewRequest, signal: AbortSignal, reply: (response: Response) => void }

async function mount() {
  let account = exampleSession
  const calls: Call[] = []
  const actions: string[] = []
  const dirty: boolean[] = []
  const onDirtyChange = (value: boolean) => { dirty.push(value) }
  const session = createSessionClient(async (url, options) => {
    if (url === '/api/v1/session') return Response.json(account, { headers: { 'X-CSRF-Token': 'synthetic' } })
    actions.push(options?.method + ' ' + url)
    const signal = options!.signal!
    const body = JSON.parse(String(options!.body))
    return new Promise<Response>(reply => calls.push({ body, signal, reply }))
  })
  async function bind() {
    const who = await session.current()
    return session.bindBatchPreview(who, session.expirySignal(who))
  }
  let client = await bind()
  const draw = (offline = false, hidden = false) => <StrictMode>
    <div hidden={hidden}><BatchWorkspace {...{ client, offline, onDirtyChange }} /></div>
  </StrictMode>
  const view = render(draw())
  async function switchAccount() {
    account = { ...exampleSession, userId: crypto.randomUUID(), spaceId: crypto.randomUUID() }
    await act(async () => { client = await bind() })
    view.rerender(draw())
  }
  return {
    actions, calls, dirty, switchAccount, lock: () => act(() => session.lock()), unmount: view.unmount,
    update: (offline: boolean, hidden = false) => view.rerender(draw(offline, hidden)),
  }
}

async function reply({ body, reply }: Call, invalidIndex = -1) {
  const { batchId, rowKind, rows } = body
  const result: BatchPreview = {
    batchId, rowKind, canCommit: invalidIndex < 0, counts: previewCounts(rowKind, invalidIndex < 0 ? rows.length : 0),
    rows: rows.map(({ rowId }, i) => i === invalidIndex
      ? { rowId, status: 'invalid', error: 'INVALID_INPUT' }
      : { rowId, status: 'ready' }),
  }
  await act(async () => reply(Response.json(result)))
}

const text = () => document.body.textContent ?? ''
const input = () => screen.getByRole('textbox', { name: '原始表格' }) as HTMLTextAreaElement
const paste = (value: string) => fireEvent.paste(input(), { clipboardData: { getData: () => value } })
const choose = (name: RegExp, value: string) => fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } })
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const row = (n: number) => screen.getByRole('checkbox', { name: '选择第 ' + n + ' 行' }) as HTMLInputElement
const reviewRun = () => {
  choose(/运行正文/, '正文')
  click('复核所选行')
}

test('TSV isolates invalid rows and sends only explicitly reviewed sample values over the bound preview API', async () => {
  const h = await mount()
  fireEvent.click(screen.getByRole('radio', { name: '每行一个样品' }))
  paste('状态\t名称\r\n常温\t样品甲\r\n缺列\r\n冷冻\t样品乙\r\n冷藏\t样品丙')
  expect(h.dirty.at(-1)).toBe(true)
  expect(row(3).disabled).toBe(true)
  expect(text()).toContain('第 3 行缺第 2 列')
  fireEvent.click(row(4))
  expect(text()).toContain('按选行预计新增运行 0、样品 2、读数 0')
  choose(/样品名称/, '名称')
  choose(/样品状态/, '状态')
  click('复核所选行')
  expect(h.actions).toEqual([])
  click('确认预检')
  expect(h.actions).toEqual(['POST /api/v1/batches/preview'])
  const call = h.calls[0]!
  expect(call.body.rowKind).toBe('sample')
  expect(call.body.rows.map(row => row.changes)).toEqual([{ label: '样品甲', state: '常温' }, { label: '样品丙', state: '冷藏' }])
  expect(call.body.selectedRowIds).toEqual(call.body.rows.map(row => row.rowId))
  await reply(call)
  expect(text()).toContain('送验行预检通过')
  expect(h.dirty.at(-1)).toBe(true)
  expect(screen.getByRole('button', { name: '提交所选行' })).toBeTruthy()
  expect(h.actions).toEqual(['POST /api/v1/batches/preview'])
  fireEvent.change(input(), { target: { value: input().value.replace('缺列', '常温\t补齐') } })
  expect(text()).not.toContain('送验行预检通过')
  expect(screen.queryByRole('button', { name: '提交所选行' })).toBeNull()
  expect(row(4).checked).toBe(false)
  expect(screen.queryByRole('button', { name: '确认预检' })).toBeNull()
  click('全选有效行')
  expect(row(3).checked).toBe(true)
  expect(h.actions).toHaveLength(1)
})

test('CSV preserves quoted commas, negatives and precision, and reports service-side reading errors', async () => {
  const h = await mount()
  paste('名称,状态,数值,单位\n"电位,甲",quantified,-1.40,V\n电位乙,quantified,0,')
  fireEvent.click(screen.getByRole('radio', { name: '每行一个读数' }))
  expect(text()).toContain('按选行预计新增运行 1、样品 0、读数 2')
  choose(/读数名称/, '名称')
  choose(/读数状态/, '状态')
  choose(/原始数值/, '数值')
  choose(/单位/, '单位')
  click('复核所选行')
  click('确认预检')
  const call = h.calls[0]!
  expect(call.body.rows.map(row => row.changes)).toEqual([
    { reading: { label: '电位,甲', status: 'quantified', raw: '-1.40', unit: 'V' } },
    { reading: { label: '电位乙', status: 'quantified', raw: '0' } },
  ])
  await reply(call, 1)
  expect(text()).toContain('送验行未通过预检')
  expect(text()).toContain('行值无效')
  expect(text()).toContain('预计新增运行 0、样品 0、读数 0。尚未提交')
  click('只选择通过的 1 行并重新映射')
  expect(row(2).checked).toBe(true)
  expect(row(3).checked).toBe(false)
  expect(h.calls).toHaveLength(1)
  expect(screen.queryByRole('button', { name: '提交所选行' })).toBeNull()
  expect((screen.getByRole('combobox', { name: /读数名称/ }) as HTMLSelectElement).value).toBe('')
})

test('header errors, formula-like values and format changes keep the original editable without sending', async () => {
  const h = await mount()
  const raw = '正文,正文\n=1+2,示例'
  paste(raw)
  expect(input().value).toBe(raw)
  expect(text()).toContain('第 1 行第 2 列表头与第 1 列重复')
  expect(text()).toContain('第 2 行第 1 列内容疑似公式')
  expect(screen.queryByRole('button', { name: '复核所选行' })).toBeNull()
  choose(/表格格式/, 'tsv')
  choose(/运行正文/, '正文,正文')
  click('复核所选行')
  expect(text()).toContain('=1+2,示例')
  choose(/表格格式/, 'csv')
  expect(screen.queryByRole('button', { name: '确认预检' })).toBeNull()
  expect(h.actions).toEqual([])
})

test('tab changes retain the draft, while offline mode cancels preview and requires a new mapping', async () => {
  const h = await mount()
  const raw = '正文\n试验甲\n试验乙'
  paste(raw)
  fireEvent.click(row(3))
  reviewRun()
  h.update(false, true)
  h.update(false)
  click('确认预检')
  const pending = h.calls[0]!
  h.update(true)
  expect(pending.signal.aborted).toBe(true)
  expect(input().value).toBe(raw)
  expect(row(3).checked).toBe(false)
  expect(text()).toContain('当前离线')
  expect(screen.queryByRole('button', { name: '确认预检' })).toBeNull()
  await reply(pending)
  h.update(false)
  expect(text()).not.toContain('送验行预检通过')
  expect((screen.getByRole('combobox', { name: /运行正文/ }) as HTMLSelectElement).value).toBe('')
  expect(h.dirty.at(-1)).toBe(true)
  h.unmount()
  expect(h.dirty.at(-1)).toBe(false)
})

test('offline editing preserves CRLF paste coordinates and selection across pages until explicit review', async () => {
  const h = await mount()
  h.update(true)
  paste(['正文', ...Array.from({ length: 26 }, (_, i) => '试验' + (i + 1))].join('\r\n'))
  const last = input().value.indexOf('试验26')
  input().setSelectionRange(last, last + '试验26'.length)
  paste('试验末行')
  expect(input().value.endsWith('试验25\n试验末行')).toBe(true)
  click('取消全选')
  click('下一页')
  fireEvent.click(row(27))
  click('上一页')
  expect(row(2).checked).toBe(false)
  h.update(false)
  reviewRun()
  expect(h.actions).toEqual([])
  click('确认预检')
  expect(h.calls[0]!.body.rows.map(row => row.changes)).toEqual([{ body: '试验末行' }])
  await reply(h.calls[0]!)
  expect(text()).toContain('送验行预检通过')
})

test('typing and IME composition leave mixed line endings outside the edited range intact', async () => {
  const h = await mount()
  paste('正文\r\n"甲\r\n乙"\r\n丙\n"丁\r戊\n己\r\n庚"')
  const area = input()
  const type = (value: string, end: number, isComposing: boolean) => {
    fireEvent.input(area, { inputType: isComposing ? 'insertCompositionText' : 'insertText', isComposing,
      target: { value, selectionStart: end, selectionEnd: end } })
  }
  const start = area.value.indexOf('丙') + 1
  type(area.value.replace('丙', '丙🧪'), start + 2, false)
  fireEvent.compositionStart(area)
  type(area.value.replace('🧪', '🧪xin'), start + 5, true)
  type(area.value.replace('xin', '新'), start + 3, true)
  fireEvent.compositionEnd(area, { data: '新' })
  expect(area.value).toBe('正文\n"甲\n乙"\n丙🧪新\n"丁\n戊\n己\n庚"')
  expect(area.selectionStart).toBe(start + 3)
  reviewRun()
  click('确认预检')
  expect(h.calls[0]!.body.rows.map(row => row.changes)).toEqual([
    { body: '甲\r\n乙' }, { body: '丙🧪新' }, { body: '丁\r戊\n己\r\n庚' },
  ])
  await reply(h.calls[0]!)
})

test('deletion and pasted line breaks respect the caret at repeated text and CR boundaries', async () => {
  const h = await mount()
  paste('正文\r\n"甲\r\n\n乙"\n"丙\r丁\n戊"')
  const area = input()
  const start = area.value.indexOf('甲') + 1
  fireEvent.input(area, { inputType: 'deleteContentForward',
    target: { value: area.value.replace('甲\n\n', '甲\n'), selectionStart: start, selectionEnd: start } })
  const at = area.value.indexOf('丁')
  area.setSelectionRange(at, at + 1)
  paste('\n新\r\n行')
  expect(area.value).toBe('正文\n"甲\n乙"\n"丙\n\n新\n行\n戊"')
  expect(area.selectionStart).toBe(at + 4)
  reviewRun()
  click('确认预检')
  expect(h.calls[0]!.body.rows.map(row => row.changes)).toEqual([
    { body: '甲\n乙' }, { body: '丙\r\n\n新\r\n行\n戊' },
  ])
  await reply(h.calls[0]!)
})

test('cancelling a request or a discard keeps user input, confirmed discard drops pending review and text', async () => {
  const h = await mount()
  paste('正文\n未完成')
  reviewRun()
  click('确认预检')
  click('取消预检')
  expect(h.calls[0]!.signal.aborted).toBe(true)
  click('放弃草稿')
  click('继续编辑')
  click('确认预检')
  await reply(h.calls[0]!)
  expect(text()).not.toContain('送验行预检通过')
  expect(h.dirty.at(-1)).toBe(true)
  const previous = input()
  click('放弃草稿')
  click('确认放弃')
  expect(h.calls[1]!.signal.aborted).toBe(true)
  await reply(h.calls[1]!)
  expect(previous.isConnected).toBe(false)
  expect(input().value).toBe('')
  expect(text()).not.toContain('未完成')
  expect(text()).not.toContain('送验行预检通过')
  expect(h.dirty.at(-1)).toBe(false)
})

test('switch and revocation remove the previous owner’s values and ignore the previous response', async () => {
  const h = await mount()
  paste('正文\n甲私有内容')
  reviewRun()
  click('确认预检')
  await h.switchAccount()
  expect(h.calls[0]!.signal.aborted).toBe(true)
  expect(text()).not.toContain('甲私有内容')
  expect(input().value).toBe('')
  expect(h.dirty.at(-1)).toBe(false)
  paste('正文\n乙私有内容')
  reviewRun()
  await reply(h.calls[0]!)
  expect(text()).not.toContain('送验行预检通过')
  click('确认预检')
  await reply(h.calls[1]!)
  expect(text()).toContain('送验行预检通过')
  h.lock()
  expect(text()).not.toContain('乙私有内容')
  expect(text()).not.toContain('送验行预检通过')
  expect(h.dirty.at(-1)).toBe(false)
})

test('CSV import is local and strict, and never overwrites a draft or another session', async () => {
  const h = await mount()
  const chooseFile = (file: File) => fireEvent.change(screen.getByLabelText('选择本机 CSV'), { target: { files: [file] } })
  chooseFile(new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'large.csv'))
  expect(text()).toContain('文件超过 2 MiB')
  chooseFile(new File([new Uint8Array([0xff])], 'bad.csv'))
  await screen.findByText(/不是有效的 UTF-8/)
  expect(input().value).toBe('')
  const file = new File(['\uFEFF正文\r\n"甲\r\n乙"\r\n丙'], 'test.CSV')
  chooseFile(file)
  await screen.findByDisplayValue(/甲\s+乙/)
  expect(input().value).toBe('正文\n"甲\n乙"\n丙')
  expect(screen.queryByLabelText('选择本机 CSV')).toBeNull()
  click('放弃草稿')
  click('确认放弃')

  const reads: FileReader[] = []
  const read = vi.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementation(function (this: FileReader) {
    reads.push(this)
  })
  try {
    chooseFile(file)
    fireEvent.change(input(), { target: { value: '编辑中' } })
    expect(screen.queryByLabelText('选择本机 CSV')).toBeNull()
    const finish = (reader: FileReader) => {
      Object.defineProperty(reader, 'result', { value: new TextEncoder().encode('正文\n旧表').buffer })
      act(() => { reader.dispatchEvent(new ProgressEvent('loadend')) })
    }
    finish(reads[0]!)
    expect(input().value).toBe('编辑中')
    click('放弃草稿')
    click('确认放弃')
    chooseFile(file)
    await h.switchAccount()
    finish(reads[1]!)
    expect(input().value).toBe('')
    expect(h.actions).toHaveLength(0)
  } finally { read.mockRestore() }
})
