// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Preferences } from '../../../contracts/identity.ts'
import type { PreviewRequest, SelectedSource } from '../../../contracts/model-preview.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import { catalogWrites } from './catalog-requests.ts'
import { ModelReview } from './ModelReview.tsx'
import { modelRequests } from './model-requests.ts'
import { recordPicker } from './record-picker-port.ts'
import { SessionRequestError } from './request-error.ts'

beforeEach(() => { vi.stubGlobal('crypto', webcrypto) })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const check = '核对并关联证据'
const confirm = '确认关联证据'
const preview = '预览发送内容'
const again = '重试原关联'
const reread = '重新读取关联结果'
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const click = (name: string) => fireEvent.click(button(name))
const absent = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull()
const ready = (name: string) => screen.findByRole('button', { name })
const date = '2026-12-28T00:00:00.000Z'
const modelId = 'synthetic.test'
const prefs: Preferences = {
  home: 'workbench', pins: [], aiEnabled: true, textModelId: modelId, visionModelId: null, version: 1,
}
const options = [{ modelId, name: '合成', service: '本地', text: true, vision: false }]

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function setup(verifyChoice = false) {
  const sourceId = crypto.randomUUID()
  const pin = { sourceId, version: 2 }
  const text = '🧪蓝色原文'
  const image = { sourceId: crypto.randomUUID(), version: 1 }
  const files = ['a.png', 'b.png'].map(name => ({
    name, localFileId: crypto.randomUUID(), mediaType: 'image/png', bytes: 123, sha256: 'b'.repeat(64),
  }))
  const page = { nextCursor: null, items: [{
    ...pin, createdAt: date, files: [], note: null, source: { kind: 'text' as const, text },
  }, {
    ...image, createdAt: date, source: { kind: 'managed' as const, files }, note: null,
    files: files.map(({ localFileId }) => ({ localFileId, fileId: crypto.randomUUID(), state: 'verified' as const })),
  }] }
  const first: SelectedSource = { ...pin, locator: { kind: 'text', start: 1, end: 3 } }
  const other: SelectedSource = { ...pin, locator: { kind: 'text', start: 3, end: 5 } }
  const refs = [first]
  const before: RecordDetail = {
    recordId: crypto.randomUUID(), revisionId: crypto.randomUUID(), version: 2, body: '合成手记', kind: 'note',
    createdAt: date, modifiedAt: date, occurred: { localDate: null, precision: 'unknown' },
    execution: 'draft', sections: {}, relatedIds: [], filing: 'unfiled', events: [], mergedInto: null, mergedIds: [],
    sourceRefs: [pin, { ...first, version: 1 }, { ...pin, locator: { kind: 'text', start: 0, end: 5 } }, other],
  }
  const receipt = { recordId: before.recordId, revisionId: crypto.randomUUID(), version: before.version + 1 }
  const saved = { ...before, ...receipt, sourceRefs: [...before.sourceRefs, first] }
  const db = { current: before }
  const picker = recordPicker(async path => path === '/records?limit=20'
    ? { items: [db.current], nextCursor: null, asOf: date, distinctRunCount: 0, scope: { folderId: null } }
    : db.current, () => {}, code => new SessionRequestError(code))
  const session = new AbortController()
  const initial = (await picker.port.list(null, session.signal)).items[0]!
  const readRecord = vi.fn(async (_id: string, _signal?: AbortSignal) => db.current)
  const post = vi.fn<Parameters<typeof catalogWrites>[0]>().mockImplementation(async () => {
    db.current = saved
    return { items: [receipt] }
  })
  const reference = { readRecord, ...catalogWrites(post, () => {}), ...(verifyChoice && { verify: picker.verify }) }
  const send = vi.fn<Parameters<typeof modelRequests>[0]>().mockImplementation(async path => {
    if (path !== '/ai/previews') throw new Error('unexpected model task')
    return { modelId, scopeDigest: 'c'.repeat(64), previewId: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 240000).toISOString(),
      renderedInputs: { context: '', items: [{ kind: 'text', text: '蓝色' }] } }
  })
  const models = modelRequests(send)

  // Mirror ModelDesk's real mount rule and account-scoped stable ports.
  function Host({ active, selected, signal }: { active: boolean, selected: SelectedSource[], signal: AbortSignal }) {
    const [target, setTarget] = useState<typeof initial | undefined>(initial)
    const [busy, setBusy] = useState(false)
    return (active || busy) && <div hidden={!active}>
      <ModelReview picker={picker.port} reference={reference} target={target} setTarget={setTarget}
        refs={selected} page={page} models={models} base={prefs} options={options} context="" last={undefined}
        signal={signal} active={active} onBusy={setBusy} onReceipt={() => {}} />
    </div>
  }
  const ui = (active: boolean, selected = refs, signal = session.signal) =>
    <Host active={active} selected={selected} signal={signal} />
  const { rerender } = render(ui(true))
  async function write() {
    click(check)
    fireEvent.click(await ready(confirm))
  }
  return { readRecord, post, send, before, saved, db, first, other, image, receipt, write, session,
    show: (...params: Parameters<typeof ui>) => rerender(ui(...params)) }
}

test('用户核对后仅补缺少的精确定位，原预览作废，重新选择新版后才可手动预览', async () => {
  const { post, send, before, first, readRecord } = await setup(true)
  expect(readRecord).not.toHaveBeenCalled()
  click(preview)
  await ready('确认发送给模型')
  click(check)
  await ready(confirm)
  absent('确认发送给模型')
  expect(screen.getByText('材料 1 · 第 2 版 · 原文第 2 至 3 字')).toBeTruthy()
  expect(screen.getByText('来源 ' + first.sourceId)).toBeTruthy()
  expect(button(preview).disabled).toBe(true)
  expect(post).not.toHaveBeenCalled()
  click(confirm)
  await screen.findByText(/已关联 1 处证据，已核对第 3 版/)
  expect(readRecord).toHaveBeenCalledTimes(2)
  expect(post).toHaveBeenCalledOnce()
  expect(post.mock.calls[0]![0]).toBe('/record-commands')
  expect(post.mock.calls[0]![1].body).toEqual({ action: 'reference',
    targets: [{ id: before.recordId, baseVersion: before.version }], sourceRefs: [first] })
  expect(button(preview).disabled).toBe(true)
  expect(send).toHaveBeenCalledOnce()
  click('更换核对记录')
  fireEvent.click(await screen.findByRole('checkbox', { name: /版本 3/ }))
  click('核对已选记录')
  click('用这版核对')
  expect(button(preview).disabled).toBe(false)
  expect(send).toHaveBeenCalledOnce()
  click(preview)
  await ready('确认发送给模型')
  expect(send.mock.calls.map(([path]) => path)).toEqual(['/ai/previews', '/ai/previews'])
  expect((send.mock.calls[1]![1].body as PreviewRequest).targetVersions).toEqual([{ recordId: before.recordId, version: 3 }])
})

test('精确定位齐全不增版，取消、改选与切页使未确认的关联失效', async () => {
  const { post, send, show, other, first } = await setup()
  show(true, [other])
  click(check)
  await screen.findByText('所选证据均已关联，未新增版本。')
  expect(button(preview).disabled).toBe(false)
  absent(confirm)
  show(true, [other, first])
  click(check)
  await ready(confirm)
  expect(screen.getByText(/材料 2 · 第 2 版/)).toBeTruthy()
  click('取消关联')
  absent(confirm)
  click(check)
  await ready(confirm)
  show(true, [other])
  absent(confirm)
  show(true)
  click(check)
  await ready(confirm)
  show(false)
  show(true)
  absent(confirm)
  expect(post).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})

test('同页不同选区与整页分开核对，显示完整比例坐标并保持选择顺序', async () => {
  const { show, db, first, post, send, receipt, image } = await setup()
  const region = { ...image, locator: { kind: 'region' as const, page: 2, x: 0.1, y: 0.2, w: 0.3, h: 0.4 } }
  const page = { ...image, locator: { kind: 'page' as const, page: 2 } }
  db.current.sourceRefs.push(page, { ...region, locator: { ...region.locator, x: 0.11 } })
  show(true, [region, page, first])
  click(check)
  await ready(confirm)
  expect(screen.getByText('左 0.1 · 上 0.2 · 宽 0.3 · 高 0.4')).toBeTruthy()
  expect(screen.getByText(/材料 3 · 第 2 版/)).toBeTruthy()
  post.mockImplementationOnce(async () => {
    db.current = { ...db.current, ...receipt, sourceRefs: [...db.current.sourceRefs, region, first] }
    return { items: [receipt] }
  })
  click(confirm)
  await screen.findByText(/已关联 2 处证据/)
  expect(post.mock.calls[0]![1].body).toMatchObject({ sourceRefs: [region, first] })
  expect(send).not.toHaveBeenCalled()
})

test('丢回执离开后仍锁定原请求，重发同键同体，不能先用新版替换基线', async () => {
  const { post, send, db, readRecord, write, saved, show } = await setup(true)
  post.mockImplementationOnce(async () => {
    db.current = saved
    throw new Error('NETWORK_INTERRUPTED')
  })
  await write()
  await ready(again)
  show(false)
  show(true)
  expect(button('更换核对记录').disabled).toBe(true)
  expect(button('取消目标').disabled).toBe(true)
  expect(button(preview).disabled).toBe(true)
  absent(check)
  click(again)
  await screen.findByText(/已核对第 3 版/)
  const { operationId, body } = post.mock.calls[0]![1]
  expect(operationId).toBeTruthy()
  expect(post.mock.calls[1]![1]).toMatchObject({ operationId, body })
  expect(post).toHaveBeenCalledTimes(2)
  expect(readRecord).toHaveBeenCalledTimes(2)
  expect(send).not.toHaveBeenCalled()
})

test('回执已到时断网，只重读核对原修订和证据，读到错误的定位也不重发', async () => {
  const { post, send, readRecord, write, before, saved, show } = await setup()
  readRecord.mockResolvedValueOnce(before).mockRejectedValueOnce(new Error('OFFLINE'))
    .mockResolvedValueOnce({ ...saved, sourceRefs: before.sourceRefs })
  await write()
  await ready(reread)
  show(false)
  show(true)
  absent(again)
  click(reread)
  await ready(reread)
  expect(screen.queryByText(/已核对第 3 版/)).toBeNull()
  click(reread)
  await screen.findByText(/已核对第 3 版/)
  expect(post).toHaveBeenCalledOnce()
  expect(send).not.toHaveBeenCalled()
})

test('切离期间收到回执，返回仍看到核对结果，不能再次关联旧记录', async () => {
  const { post, db, write, saved, receipt, show } = await setup()
  const delay = deferred<void>()
  post.mockImplementationOnce(async () => {
    await delay.promise
    db.current = saved
    return { items: [receipt] }
  })
  await write()
  await waitFor(() => expect(post).toHaveBeenCalledOnce())
  show(false)
  await act(async () => delay.resolve())
  show(true)
  await screen.findByText(/已核对第 3 版/)
  absent(confirm)
  absent(check)
  expect(button(preview).disabled).toBe(true)
  click('取消目标')
  expect(button(preview).disabled).toBe(false)
  expect(post).toHaveBeenCalledOnce()
})

test('选择器签发的修订与当前不同，核对即停止，旧版不能预览', async () => {
  const { post, db, send } = await setup(true)
  db.current = { ...db.current, revisionId: crypto.randomUUID() }
  click(check)
  await screen.findByText(/目标记录已变化/)
  absent(confirm)
  expect(button(preview).disabled).toBe(true)
  expect(post).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
})

test('确认期间并发修改，拒绝改挂到新版或再次提交', async () => {
  const { write, post, send } = await setup()
  post.mockRejectedValueOnce(new SessionRequestError('VERSION_CONFLICT', 409, false, undefined, 0, false))
  await write()
  await screen.findByText(/目标版本冲突/)
  expect(button(preview).disabled).toBe(true)
  expect(button('更换核对记录').disabled).toBe(false)
  absent(again)
  absent(check)
  expect(post).toHaveBeenCalledOnce()
  expect(send).not.toHaveBeenCalled()
})

test('改选时取消在途核对，迟到结果和已结束会话的回执均不进入新范围', async () => {
  const { readRecord, before, other, show, post, write, session, receipt } = await setup()
  const delayed = deferred<RecordDetail>()
  readRecord.mockReturnValueOnce(delayed.promise)
  click(check)
  show(true, [other])
  expect(readRecord.mock.calls[0]![1]!.aborted).toBe(true)
  await act(async () => delayed.resolve(before))
  absent(confirm)
  show(true)
  const ack = deferred<unknown>()
  post.mockReturnValueOnce(ack.promise)
  await write()
  await waitFor(() => expect(post).toHaveBeenCalledOnce())
  session.abort()
  show(true, [other], new AbortController().signal)
  await act(async () => ack.resolve({ items: [receipt] }))
  expect(screen.queryByText(/已核对第 3 版/)).toBeNull()
  absent(again)
  expect(button(check).disabled).toBe(false)
})

test('相同来源的旧版、越界码点或重复片段不能触发确认', async () => {
  const { first, show, post, readRecord } = await setup()
  for (const group of [[{ ...first, version: 1 }], [first, first],
    [{ ...first, locator: { kind: 'text' as const, start: 1, end: 6 } }]]) {
    show(true, group)
    click(check)
    await screen.findByText(/暂时无法核对记录或所选材料/)
    absent(confirm)
  }
  expect(readRecord).not.toHaveBeenCalled()
  expect(post).not.toHaveBeenCalled()
})

test('回执沿用旧修订号不能报成功，也不另发新键', async () => {
  const { post, before, receipt, write } = await setup()
  post.mockResolvedValueOnce({ items: [{ ...receipt, revisionId: before.revisionId }] })
  await write()
  await screen.findByText(/关联回执与目标不符/)
  absent(again)
  absent(check)
  expect(post).toHaveBeenCalledOnce()
  expect(button(preview).disabled).toBe(true)
})

test('已收到关联回执但读到后续修订，提示核对历史，不自动采用后续版本', async () => {
  const { readRecord, before, saved, post, write, send } = await setup()
  readRecord.mockResolvedValueOnce(before).mockResolvedValueOnce({ ...saved, version: 4, revisionId: crypto.randomUUID() })
  await write()
  await screen.findByText(/收到第 3 版回执，记录又有修改/)
  absent(again)
  expect(button(preview).disabled).toBe(true)
  expect(post).toHaveBeenCalledOnce()
  expect(send).not.toHaveBeenCalled()
})
