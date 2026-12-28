// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { SampleEvent, SampleState } from '../../../contracts/samples.ts'
import { SessionRequestError } from './request-error.ts'
import { sampleClient } from './sample-client.ts'
import { SampleDesk } from './SampleDesk.tsx'

afterEach(cleanup)

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const value = { label: '同名对照', state: '室温避光' }
const initial: SampleState = { sampleId: uuid(1), eventId: uuid(11), version: 1, consumed: false, ...value }
const second = { ...initial, sampleId: uuid(2), eventId: uuid(12), state: '冷藏备用' }
const latest = { ...initial, eventId: uuid(13), version: 2, state: '低温保存' }
const edited = { ...latest, eventId: uuid(14), version: 3, state: '保留新状态' }
const event = ({ eventId, sampleId, version, label, state, consumed }: SampleState, reason = '最新原因'): SampleEvent => ({
  eventId, outputs: [{ eventId, sampleId, version, label, state, consumed }],
  command: version === 1 ? { action: 'create', value: { label, state } }
    : { action: 'change', base: { sampleId, version: version - 1 }, value: { label, state }, reason },
})
const list = (...items: SampleState[]) => ({ items, next: null })
const denied = (code: string, status: number) => new SessionRequestError(code, status, false, undefined, 0, false)

function bind(...answers: unknown[]) {
  const lifetime = new AbortController()
  const calls: Parameters<Parameters<typeof sampleClient>[0]>[] = []
  const client = sampleClient(async (...args) => {
    calls.push(args)
    if (!answers.length) throw new Error('Unexpected request')
    const answer = answers.shift()
    if (answer instanceof Error) throw answer
    return answer
  }, () => {}, lifetime.signal, code => new SessionRequestError(code))
  return { client, calls, lifetime }
}

async function mount(...answers: unknown[]) {
  const { client, calls, lifetime } = bind(...answers)
  const dirty: boolean[] = []
  const onDirtyChange = (state: boolean) => { dirty.push(state) }
  const onLock = vi.fn()
  let props = { client, onDirtyChange, onLock, offline: false, active: true }
  const view = render(<SampleDesk {...props} />)
  await act(async () => {})
  async function update(patch: Partial<typeof props>) {
    props = { ...props, ...patch }
    await act(async () => view.rerender(<SampleDesk {...props} />))
  }
  return { calls, lifetime, dirty, onLock, update }
}

const region = (name: string) => screen.getByRole('region', { name })
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const click = (name: string) => act(async () => { fireEvent.click(button(name)) })
const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } })
const entry = (row: SampleState) => '查看 ' + row.label + ' · ' + row.sampleId
const text = () => document.body.textContent ?? ''

test('timeline verifies each historical event and reopens a selected version offline without changing the head', async () => {
  const h = await mount(list(edited), edited, event(edited), latest, event(latest, '历史原因'), initial, event(initial))
  await click(entry(edited))
  await click('加载状态时间线')
  const rows = within(region('状态时间线')).getAllByRole('button')
  expect(rows).toHaveLength(2)
  expect(rows[0]!.textContent).toContain('历史原因')
  expect(rows[1]!.textContent).toContain('第 1 版')
  await h.update({ offline: true })
  fireEvent.click(rows[0]!)
  expect(region('历史版本').textContent).toContain(latest.eventId)
  expect(field('版本号').value).toBe('2')
  fireEvent.click(rows[1]!)
  expect(region('历史版本').textContent).toContain(initial.eventId)
  expect(region('历史版本').textContent).not.toContain(latest.eventId)
  expect(region('当前样品').textContent).toContain(edited.eventId)
  expect(h.calls).toHaveLength(7)
  await click('收起历史状态')
  expect(region('历史版本').textContent).not.toContain(initial.eventId)
})

test('a mismatched historical event leaves no partial timeline and never overwrites the current state', async () => {
  await mount(list(edited), edited, event(edited), latest, event(latest, '不可显示的中间版'), initial, event(latest))
  await click(entry(edited))
  await click('加载状态时间线')
  expect(screen.getByRole('alert').textContent).toContain('读取状态时间线失败')
  expect(text()).not.toContain('不可显示的中间版')
  expect(region('当前样品').textContent).toContain(edited.eventId)
})

test('denied history never publishes a partial timeline and a refused new sample keeps the input', async () => {
  const h = await mount(list(edited), edited, event(edited), latest, event(latest, '中间结果'), initial,
    denied('FORBIDDEN', 403), denied('FORBIDDEN', 403))
  await click(entry(edited))
  await click('加载状态时间线')
  expect(screen.getByRole('alert').textContent).toContain('无权读取状态时间线')
  expect(text()).not.toContain('中间结果')
  await click('新建样品')
  type('样品名称', value.label)
  type('样品状态', value.state)
  await click('保存样品')
  expect(screen.getByRole('alert').textContent).toContain('无权保存样品')
  expect(field('样品状态').value).toBe(value.state)
  expect(field('样品名称').value).toBe(value.label)
  expect(h.onLock).not.toHaveBeenCalled()
})

test('creates only after validation and preserves an unconfirmed operation through offline and tab switches', async () => {
  const h = await mount(list(), new Error('NETWORK_INTERRUPTED'), event(initial), new Error('NETWORK_INTERRUPTED'),
    list(initial), initial, event(initial))
  await click('新建样品')
  type('样品名称', value.label)
  type('样品状态', '  ')
  expect(button('保存样品').disabled).toBe(true)
  type('样品状态', value.state)
  await click('保存样品')
  expect(text()).toContain('保存结果未确认')
  expect(field('样品状态').matches(':disabled')).toBe(true)
  expect(h.dirty.at(-1)).toBe(true)
  await h.update({ active: false })
  await h.update({ active: true, offline: true })
  expect(button('原样重试保存').disabled).toBe(true)
  await h.update({ offline: false })
  await click('原样重试保存')
  expect(text()).toContain('无需重复保存')
  expect(h.dirty.at(-1)).toBe(false)
  expect(screen.queryByRole('button', { name: '原样重试保存' })).toBeNull()
  await click('重新核对已保存版本')
  expect(region('当前样品').textContent).toContain(initial.eventId)
  const posts = h.calls.flatMap(([path, options, status]) =>
    path === '/sample-events' && options.method === 'POST' ? [{ ...options, status }] : [])
  expect(posts).toHaveLength(2)
  expect(posts[0]!.operationId).toHaveLength(36)
  for (const post of posts) expect(post).toMatchObject({
    body: { action: 'create', value }, operationId: posts[0]!.operationId, status: 201,
  })
})

test('same-name rows keep distinct identities, conflict preserves input until explicit rebase, past reads never replace the head', async () => {
  const h = await mount(list(initial, second), initial, event(initial), denied('VERSION_CONFLICT', 409),
    latest, event(latest), event(edited, '本机原因'), list(edited, second), edited, event(edited, '本机原因'),
    initial, event(initial), second, event(second))
  expect(within(region('样品列表')).getAllByRole('button')).toHaveLength(2)
  await click(entry(initial))
  await click('变更样品状态')
  type('样品状态', edited.state)
  expect(button('保存变更').disabled).toBe(true)
  type('变更原因', '本机原因')
  await click('保存变更')
  expect(text()).toContain('样品已有新版本')
  expect(button('保存变更').disabled).toBe(true)
  await click('读取最新版本')
  expect(region('当前样品').textContent).toContain('最新原因')
  expect(field('样品状态').value).toBe(edited.state)
  expect(field('变更原因').value).toBe('本机原因')
  expect(button('保存变更').disabled).toBe(true)
  await click('保留输入，改用第 2 版')
  expect(h.calls.filter(([path]) => path === '/sample-events')).toHaveLength(1)
  await click('保存变更')
  expect(region('当前样品').textContent).toContain('本机原因')
  const writes = h.calls.flatMap(([, options]) => options.method === 'POST' ? [options] : [])
  expect(writes).toHaveLength(2)
  expect(writes[0]!.operationId).not.toBe(writes[1]!.operationId)
  expect(writes[0]!.body).toMatchObject({ base: { sampleId: initial.sampleId, version: 1 } })
  expect(writes[1]!.body).toMatchObject({ base: { sampleId: initial.sampleId, version: 2 } })
  await click('读取历史版本')
  expect(h.calls.slice(-2).map(([path]) => path)).toEqual([
    '/samples/' + initial.sampleId + '?version=1', '/sample-events/' + initial.eventId,
  ])
  expect(region('历史版本').textContent).toContain(initial.state)
  expect(region('当前样品').textContent).toContain(edited.state)
  await click(entry(second))
  expect(region('当前样品').textContent).toContain(second.eventId)
  expect(screen.queryByRole('region', { name: '历史版本' })).toBeNull()
})

test('replacing the binding clears unsaved input and revocation cancels later detail reads', async () => {
  const h = await mount(list(initial))
  await click('新建样品')
  type('样品名称', '原会话草稿')
  await click('放弃编辑')
  await click('继续编辑')
  expect(field('样品名称').value).toBe('原会话草稿')
  let finish!: (row: SampleState) => void
  const pending = new Promise<SampleState>(resolve => { finish = resolve })
  const next = bind(list(second), pending)
  await h.update({ client: next.client })
  expect(screen.queryByLabelText('样品名称')).toBeNull()
  expect(text()).not.toContain(initial.sampleId)
  expect(h.dirty.at(-1)).toBe(false)
  await click(entry(second))
  act(() => next.lifetime.abort())
  expect(next.calls[1]![1].signal.aborted).toBe(true)
  await act(async () => finish(second))
  expect(text()).not.toContain(second.sampleId)
  expect(next.calls).toHaveLength(2)
})

test('a replayed creation receipt never replaces a later state and is checked against its own version', async () => {
  const h = await mount(list(), new Error('TIMEOUT'), event(initial), list(latest), latest, event(latest), initial)
  await click('新建样品')
  type('样品名称', value.label)
  type('样品状态', value.state)
  await click('保存样品')
  await click('原样重试保存')
  expect(text()).toContain('已核对样品第 1 版，当前为第 2 版')
  expect(region('当前样品').textContent).toContain(latest.state)
  expect(h.calls.at(-1)![0]).toBe('/samples/' + initial.sampleId + '?version=1')
})

test('a stale version rejected after an interrupted change is still available for manual reconciliation', async () => {
  await mount(list(initial), initial, event(initial), new Error('TIMEOUT'), denied('VERSION_CONFLICT', 409),
    latest, event(latest))
  await click(entry(initial))
  await click('变更样品状态')
  type('样品状态', edited.state)
  type('变更原因', '本机原因')
  await click('保存变更')
  await click('原样重试保存')
  await click('读取最新版本')
  expect(field('样品状态').value).toBe(edited.state)
  expect(button('保存变更').disabled).toBe(true)
  await click('保留输入，改用第 2 版')
  expect(button('保存变更').disabled).toBe(false)
})

test('an expired session locks the desk without exposing stale rows', async () => {
  const h = await mount(list(initial), denied('SESSION_EXPIRED', 401))
  await click(entry(initial))
  expect(h.onLock).toHaveBeenCalledOnce()
  expect(text()).not.toContain(initial.sampleId)
})

test('client rejects substituted state, event, cursor and command, historical handles and unissued changes', async () => {
  const { client, calls } = bind({ items: [initial], next: initial.sampleId }, list(second), list(second, initial),
    second, latest, initial, event(second), event(second), event(latest, '替换原因'))
  const page = await client.list()
  const head = page.items[0]!
  await expect(client.list(second.sampleId)).rejects.toThrow('INVALID_INPUT')
  await client.list(page.next!)
  expect(calls[1]![0]).toBe('/samples?after=' + initial.sampleId)
  await expect(client.list()).rejects.toThrow('INVALID_RESPONSE')
  await expect(client.read(initial.sampleId)).rejects.toThrow('INVALID_RESPONSE')
  await expect(client.read(initial.sampleId, 1)).rejects.toThrow('INVALID_RESPONSE')
  const past = await client.read(initial.sampleId, 1)
  for (const invalid of [past, { ...head }, initial]) {
    await expect(client.change(invalid, latest, '原因', uuid(75))).rejects.toThrow('INVALID_INPUT')
  }
  await expect(client.event(head)).rejects.toThrow('INVALID_RESPONSE')
  await expect(client.create(value, uuid(76))).rejects.toThrow('INVALID_RESPONSE')
  await expect(client.change(head, latest, '原因', uuid(77))).rejects.toThrow('INVALID_RESPONSE')
  expect(calls).toHaveLength(9)
})

const ref = ({ sampleId, version }: SampleState) => ({ sampleId, version })
const left = { ...initial, sampleId: uuid(3), eventId: uuid(15), state: '一号管' }
const right = { ...left, sampleId: uuid(4), state: '二号管' }
const split: SampleEvent = {
  eventId: left.eventId, outputs: [left, right],
  command: { action: 'split', parent: ref(latest), children: [left, right].map(({ label, state }) => ({ label, state })) },
}
const merged = { ...initial, sampleId: uuid(5), eventId: uuid(16), label: '合批产物', state: '避光冷藏' }
const combined: SampleEvent = {
  eventId: merged.eventId, outputs: [merged], command: { action: 'combine', parents: [ref(left), ref(right)],
    value: { label: merged.label, state: merged.state } },
}
const parentButton = (row: SampleState) => '查看父样品 ' + row.sampleId + ' · 第 ' + row.version + ' 版'

test('split verifies both outputs after a lost receipt, then walks the pinned parent without promoting it', async () => {
  const page = list(latest, left, right)
  const h = await mount(list(latest), latest, event(latest), new Error('TIMEOUT'), split,
    page, left, split, { ...right, state: '错误状态' }, page, left, split, right, latest, event(latest))
  await click(entry(latest))
  await click('分装两份')
  expect(text()).toContain('原样品保持原状')
  type('第一份名称', left.label)
  type('第一份状态', left.state)
  type('第二份名称', right.label)
  expect(button('确认分装').disabled).toBe(true)
  type('第二份状态', right.state)
  await click('确认分装')
  expect(field('第二份状态').matches(':disabled')).toBe(true)
  await h.update({ active: false })
  await h.update({ active: true })
  await click('原样重试保存')
  expect(text()).toContain('无需重复保存')
  await click('重新核对已保存版本')
  expect(region('当前样品').textContent).toContain(right.sampleId)
  expect(h.dirty.at(-1)).toBe(false)
  await click(parentButton(latest))
  expect(region('父样品历史状态').textContent).toContain(latest.state)
  expect(region('当前样品').textContent).toContain(left.eventId)
  expect(h.calls.slice(-2).map(([path]) => path)).toEqual([
    '/samples/' + latest.sampleId + '?version=2', '/sample-events/' + latest.eventId,
  ])
  const writes = h.calls.flatMap(([, options]) => options.method === 'POST' ? [options] : [])
  expect(writes.map(write => write.body)).toEqual([split.command, split.command])
  expect(writes[1]!.operationId).toBe(writes[0]!.operationId)
})

test('combine retains both parents on conflict and requires explicit confirmation of a changed second parent', async () => {
  const changed = { ...right, version: 2, eventId: uuid(17), state: '二号管新状态' }
  const rebased = { ...combined, command: { ...combined.command, parents: [ref(left), ref(changed)] } }
  const h = await mount(list(left, right), left, split, denied('VERSION_CONFLICT', 409),
    left, split, changed, rebased, list(left, changed, merged), merged, rebased, changed, event(changed))
  await click(entry(left))
  await click('与另一份合批')
  type('合批样品名称', merged.label)
  type('合批样品状态', merged.state)
  expect(button('确认合批').disabled).toBe(true)
  type('另一份父样品', right.sampleId)
  await click('确认合批')
  expect(button('确认合批').disabled).toBe(true)
  await click('读取最新版本')
  expect(region('样品编辑').textContent).toContain(changed.state)
  expect(field('合批样品名称').value).toBe(merged.label)
  expect(button('确认合批').disabled).toBe(true)
  await click('保留输入，使用已核对的父样品版本')
  expect(field('合批样品状态').value).toBe(merged.state)
  await click('确认合批')
  await click(parentButton(changed))
  expect(region('父样品历史状态').textContent).toContain(changed.eventId)
  const writes = h.calls.flatMap(([, options]) => options.method === 'POST' ? [options] : [])
  expect(writes.map(write => write.body)).toEqual([combined.command, rebased.command])
  expect(writes[1]!.operationId).not.toBe(writes[0]!.operationId)
})

test('historical, unissued, same-identity and consumed parents cannot start a new derivation', async () => {
  const consumed = { ...latest, consumed: true }
  const h = bind(list(consumed, left, right), right)
  const page = await h.client.list()
  const a = page.items[1]!, b = page.items[2]!
  const past = await h.client.read(right.sampleId, 1)
  for (const partner of [a, past, { ...b }, page.items[0]!, undefined]) {
    await expect(h.client.derive(a, merged, { kind: 'combine', partner }, uuid(101))).rejects.toThrow('INVALID_INPUT')
  }
  await expect(h.client.derive(past, left, { kind: 'split', second: right }, uuid(102))).rejects.toThrow('INVALID_INPUT')
  expect(h.calls).toHaveLength(2)
})

const transferred: SampleEvent = {
  eventId: latest.eventId, outputs: [latest], command: { action: 'transfer', base: ref(initial),
    value: { label: latest.label, state: latest.state }, reason: '移入冷柜' },
}
const exhausted: SampleState = { ...latest, eventId: uuid(18), version: 3, consumed: true }
const consumed: SampleEvent = {
  eventId: exhausted.eventId, outputs: [exhausted],
  command: { action: 'consume', base: ref(latest), confirmed: true, reason: '检测用尽' },
}
const consent = () => screen.getByRole('checkbox', { name: /我确认这份样品已用尽/ }) as HTMLInputElement

test('transfer reviews the destination, retains a refused draft and verifies its own event on replay', async () => {
  const h = await mount(list(initial), initial, event(initial), denied('FORBIDDEN', 403), new Error('TIMEOUT'),
    transferred, list(exhausted), exhausted, consumed, latest, transferred)
  await click(entry(initial))
  await click('转移样品')
  type('转移原因', '移入冷柜')
  type('转移后的位置或状态', initial.state + ' ')
  expect(button('核对转移').disabled).toBe(true)
  type('转移后的位置或状态', latest.state)
  await click('核对转移')
  const review = screen.getByRole('dialog', { name: '核对样品转移' })
  for (const text of [initial.sampleId, initial.state, latest.state, '移入冷柜']) expect(review.textContent).toContain(text)
  await click('取消转移')
  expect(h.calls).toHaveLength(3)
  await click('核对转移')
  await click('确认转移')
  expect(screen.getByRole('alert').textContent).toContain('无权保存样品')
  expect(field('转移原因').value).toBe('移入冷柜')
  expect(field('转移后的位置或状态').value).toBe(latest.state)
  await click('核对转移')
  await click('确认转移')
  expect(field('转移原因').matches(':disabled')).toBe(true)
  await click('原样重试保存')
  expect(region('当前样品').textContent).toContain(exhausted.eventId)
  expect(region('历史版本').textContent).toContain('移入冷柜')
  expect(field('版本号').value).toBe('2')
  const writes = h.calls.flatMap(([, opts]) => opts.method === 'POST' ? [opts] : [])
  expect(writes.map(w => w.body)).toEqual([transferred.command, transferred.command, transferred.command])
  expect(writes[0]!.operationId).not.toBe(writes[1]!.operationId)
  expect(writes[1]!.operationId).toBe(writes[2]!.operationId)
})

test('consumption requires fresh explicit consent, preserves history and retries only the confirmed operation', async () => {
  const h = await mount(list(latest), latest, transferred, initial, event(initial), new Error('TIMEOUT'),
    consumed, new Error('TIMEOUT'), list(exhausted), exhausted, consumed)
  await click(entry(latest))
  await click('读取历史版本')
  for (const name of ['转移样品', '登记消耗']) expect(screen.queryByRole('button', { name })).toBeNull()
  await click('收起历史状态')
  await h.update({ offline: true })
  for (const name of ['转移样品', '登记消耗']) expect(button(name).disabled).toBe(true)
  await h.update({ offline: false })
  await click('登记消耗')
  type('消耗原因', '   ')
  expect(button('核对消耗').disabled).toBe(true)
  type('消耗原因', '检测用尽')
  await click('核对消耗')
  expect(button('确认消耗').disabled).toBe(true)
  expect(consent().checked).toBe(false)
  fireEvent.click(consent())
  await click('取消消耗')
  await click('核对消耗')
  expect(consent().checked).toBe(false)
  fireEvent.click(consent())
  await h.update({ offline: true })
  expect(button('核对消耗').disabled).toBe(true)
  await h.update({ offline: false })
  await click('核对消耗')
  expect(consent().checked).toBe(false)
  expect(h.calls).toHaveLength(5)
  fireEvent.click(consent())
  await click('确认消耗')
  expect(field('消耗原因').matches(':disabled')).toBe(true)
  await h.update({ active: false })
  await h.update({ active: true })
  await click('原样重试保存')
  expect(text()).toContain('无需重复保存')
  await click('重新核对已保存版本')
  expect(region('当前样品').textContent).toContain('已消耗')
  for (const name of ['转移样品', '登记消耗', '变更样品状态']) expect(screen.queryByRole('button', { name })).toBeNull()
  const writes = h.calls.flatMap(([, opts]) => opts.method === 'POST' ? [opts] : [])
  expect(writes.map(w => w.body)).toEqual([consumed.command, consumed.command])
  expect(writes[0]!.operationId).toBe(writes[1]!.operationId)
  expect(h.dirty.at(-1)).toBe(false)
})

test('consumption consent never follows a version conflict or a changed account', async () => {
  const h = await mount(list(initial), initial, event(initial), denied('VERSION_CONFLICT', 409), latest, transferred)
  await click(entry(initial))
  await click('登记消耗')
  type('消耗原因', '检测用尽')
  await click('核对消耗')
  fireEvent.click(consent())
  await click('确认消耗')
  expect(button('核对消耗').disabled).toBe(true)
  await click('读取最新版本')
  await click('保留输入，改用第 2 版')
  expect(field('消耗原因').value).toBe('检测用尽')
  await click('核对消耗')
  expect(screen.getByRole('dialog').textContent).toContain(latest.state)
  expect(consent().checked).toBe(false)
  fireEvent.click(consent())
  const next = bind(list())
  await h.update({ client: next.client })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(text()).not.toContain('检测用尽')
  expect(next.calls).toHaveLength(1)
  expect(h.calls.filter(([path]) => path === '/sample-events')).toHaveLength(1)
})

test('sample client blocks historical, foreign, spent and unconfirmed writes and rejects a changed consume receipt', async () => {
  const h = bind(latest, initial, exhausted, { ...consumed, outputs: [{ ...exhausted, state: '替换状态' }] })
  const head = await h.client.read(latest.sampleId)
  const past = await h.client.read(initial.sampleId, 1)
  const foreign = await bind(latest).client.read(latest.sampleId)
  const spent = await h.client.read(exhausted.sampleId)
  for (const invalid of [past, foreign, spent, { ...head }]) {
    await expect(h.client.consume(invalid, '检测用尽', true, uuid(51))).rejects.toThrow('INVALID_INPUT')
    await expect(h.client.transfer(invalid, '转冷柜', '移库', uuid(52))).rejects.toThrow('INVALID_INPUT')
  }
  await expect(h.client.consume(head, '检测用尽', false, uuid(53))).rejects.toThrow('INVALID_INPUT')
  expect(h.calls).toHaveLength(3)
  await expect(h.client.consume(head, '检测用尽', true, uuid(54))).rejects.toThrow('INVALID_RESPONSE')
})
