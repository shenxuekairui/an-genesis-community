// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { Preferences } from '../../../contracts/identity.ts'
import { HomePreferences } from './HomePreferences.tsx'
import { createSessionClient } from './session-client.ts'

afterEach(cleanup)

const initial: Preferences = {
  version: 1, home: 'workbench', pins: [], aiEnabled: false, textModelId: null, visionModelId: null,
}
const accepted = { ...initial, home: 'library', pins: ['daily'], version: 2 }
const remote = { ...initial, home: 'find', pins: ['workflow', 'synthetic'], version: 2 }
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const home = () => screen.getByLabelText<HTMLSelectElement>('默认首页')
const pin = () => screen.getByLabelText<HTMLInputElement>('固定每日记录')
const conflict = () => Response.json({ error: {
  code: 'VERSION_CONFLICT', retryable: false, details: {
    targetId: exampleSession.spaceId, baseVersion: 1, currentVersion: 2, current: remote,
  },
} }, { status: 409 })

async function editing(...replies: (Response | Error)[]) {
  const writes: { key: string | null, body: string }[] = []
  const client = createSessionClient(async (path, init) => {
    if (path === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
    if (path !== '/api/v1/preferences') throw new Error('unexpected request')
    if (init?.method === 'PATCH') {
      writes.push({ key: new Headers(init.headers).get('Idempotency-Key'), body: String(init.body) })
    }
    const reply = replies.shift()
    if (!reply || reply instanceof Error) throw reply ?? new Error('unexpected request')
    return reply
  })
  replies.unshift(Response.json(initial))
  const port = client.bindPreferences(await client.current())
  const saved = vi.fn()
  const protect = vi.fn()
  const ctrl = new AbortController()
  const panel = (offline: boolean) => <HomePreferences {...{ port, signal: ctrl.signal, saved, protect, offline }} />
  const { rerender } = render(panel(false))
  await waitFor(() => expect(home().disabled).toBe(false))
  fireEvent.change(home(), { target: { value: 'library' } })
  fireEvent.click(pin())
  expect(button('重新读取设置').disabled).toBe(true)
  expect(protect).toHaveBeenLastCalledWith(true)
  return { writes, saved, protect, offline: (value: boolean) => rerender(panel(value)) }
}

async function fixture(...replies: (Response | Error)[]) {
  const context = await editing(...replies)
  fireEvent.click(button('保存首页设置'))
  return context
}

test('losing connectivity in open settings blocks save and replay without replacing the draft or key', async () => {
  const { writes, protect, offline } = await editing(new TypeError('lost'), Response.json(accepted))
  offline(true)
  expect(button('保存首页设置').disabled).toBe(true)
  fireEvent.click(button('保存首页设置'))
  expect(writes).toHaveLength(0)
  expect(home().value).toBe('library')
  expect(pin().checked).toBe(true)
  offline(false)
  fireEvent.click(button('保存首页设置'))
  await screen.findByText(/保存结果未确认/)
  offline(true)
  expect(button('重新读取设置').disabled).toBe(true)
  expect(button('重试保存首页设置').disabled).toBe(true)
  fireEvent.click(button('重试保存首页设置'))
  fireEvent.click(button('重新读取设置'))
  expect(writes).toHaveLength(1)
  expect(protect).toHaveBeenLastCalledWith(true)
  offline(false)
  fireEvent.click(button('重试保存首页设置'))
  await screen.findByText(/下次登录时打开所选首页/)
  expect(writes[0]?.key).toBeTruthy()
  expect(writes).toEqual([writes[0], writes[0]])
  expect(protect).toHaveBeenLastCalledWith(false)
})

test('reconnecting after a conflict permits a fresh read and keeps the unsaved input', async () => {
  const { writes, protect, offline } = await fixture(conflict(), Response.json(remote))
  await screen.findByText(/其他设备/)
  offline(true)
  expect(button('重新读取设置').disabled).toBe(true)
  fireEvent.click(button('重新读取设置'))
  expect(protect).toHaveBeenLastCalledWith(true)
  offline(false)
  fireEvent.click(button('重新读取设置'))
  fireEvent.click(await screen.findByRole('button', { name: '保留本次修改' }))
  expect(home().value).toBe('library')
  expect(pin().checked).toBe(true)
  expect(screen.getByLabelText<HTMLInputElement>('固定工作流').checked).toBe(true)
  expect(writes).toHaveLength(1)
  expect(button('保存首页设置').disabled).toBe(false)
})

test('an interrupted write keeps the original operation key and payload even after a failed read', async () => {
  const { writes, saved, protect } = await fixture(new TypeError('lost'), new TypeError('offline'), Response.json(accepted))
  await screen.findByText(/保存结果未确认/)
  expect(button('重新读取设置').disabled).toBe(false)
  fireEvent.click(button('重新读取设置'))
  await screen.findByText(/无法读取设置/)
  expect(home().value).toBe('library')
  expect(pin().checked).toBe(true)
  expect(pin().disabled).toBe(true)
  expect(saved).not.toHaveBeenCalled()
  expect(protect).toHaveBeenLastCalledWith(true)
  fireEvent.click(button('重试保存首页设置'))
  await screen.findByText(/下次登录时打开所选首页/)
  expect(writes).toHaveLength(2)
  expect(writes[0]?.key).toBeTruthy()
  expect(writes[1]).toEqual(writes[0])
  expect(JSON.parse(writes[1]!.body)).toEqual({ baseVersion: 1, home: 'library', pins: ['daily'] })
  expect(protect).toHaveBeenLastCalledWith(false)
  expect(saved).toHaveBeenCalledWith(accepted)
})

test('a conflict offers a guarded comparison, then preserves unrelated pins when retaining local edits', async () => {
  const merged = { ...remote, home: 'library', pins: ['workflow', 'synthetic', 'daily'], version: 3 }
  const { writes, saved, protect } = await fixture(conflict(), Response.json(remote), Response.json(merged))
  await screen.findByText(/其他设备/)
  expect(button('重新读取设置').disabled).toBe(false)
  fireEvent.click(button('重新读取设置'))
  await screen.findByText('保留本次修改')
  expect(home().value).toBe('library')
  expect(pin().checked).toBe(true)
  expect(protect).toHaveBeenLastCalledWith(true)
  expect(writes).toHaveLength(1)
  fireEvent.click(button('保留本次修改'))
  expect(screen.getByLabelText<HTMLInputElement>('固定工作流').checked).toBe(true)
  fireEvent.click(button('保存首页设置'))
  await screen.findByText(/下次登录时打开所选首页/)
  expect(writes[1]?.key).not.toBe(writes[0]?.key)
  expect(JSON.parse(writes[1]!.body)).toEqual({ baseVersion: 2, home: 'library', pins: merged.pins })
  expect(saved).toHaveBeenLastCalledWith(merged)
})

test('a matching GET resolves a lost response without issuing a second write', async () => {
  const { writes, saved, protect } = await fixture(Response.json({}), Response.json(accepted))
  await screen.findByText(/保存结果未确认/)
  fireEvent.click(button('重新读取设置'))
  await screen.findByText(/与本次输入一致/)
  expect(home().disabled).toBe(false)
  expect(protect).toHaveBeenLastCalledWith(false)
  expect(saved).toHaveBeenCalledWith(accepted)
  expect(writes).toHaveLength(1)
})

test('leaving an uncertain save is explicit and prevents editing against an obsolete baseline', async () => {
  const { writes, saved, protect } = await fixture(new TypeError('lost'), Response.json(accepted))
  await screen.findByText(/保存结果未确认/)
  fireEvent.click(screen.getByText('放弃首页修改'))
  expect(protect).toHaveBeenLastCalledWith(true)
  fireEvent.click(button('确认停止重试并放弃本次输入'))
  expect(protect).toHaveBeenLastCalledWith(false)
  expect(home().disabled).toBe(true)
  expect(saved).not.toHaveBeenCalled()
  fireEvent.click(button('重新读取设置'))
  await screen.findByText('已重新读取设置。')
  expect(home().disabled).toBe(false)
  expect(home().value).toBe('library')
  expect(writes).toHaveLength(1)
})

test('a GET at the old version and a later denial cannot disprove the first write', async () => {
  const denial = Response.json({ error: { code: 'FORBIDDEN', retryable: false } }, { status: 403 })
  const { writes, saved, protect } = await fixture(new TypeError('lost'), Response.json(initial), denial, Response.json(accepted))
  await screen.findByText(/保存结果未确认/)
  fireEvent.click(button('重新读取设置'))
  await screen.findByText(/尚未读到此次修改/)
  fireEvent.click(button('重试保存首页设置'))
  await screen.findByText(/保存结果未确认/)
  expect(saved).not.toHaveBeenCalled()
  expect(protect).toHaveBeenLastCalledWith(true)
  fireEvent.click(button('重试保存首页设置'))
  await screen.findByText(/下次登录时打开所选首页/)
  expect(writes).toEqual([writes[0], writes[0], writes[0]])
})

test('a definitive rejection permits editing and reading again without resetting inputs', async () => {
  const denial = Response.json({ error: { code: 'FORBIDDEN', retryable: false } }, { status: 403 })
  const { writes, protect } = await fixture(denial, Response.json(initial), Response.json({ ...accepted, pins: [] }))
  await screen.findByText(/未能保存/)
  fireEvent.click(button('重新读取设置'))
  await screen.findByText(/设置版本未变/)
  expect(protect).toHaveBeenLastCalledWith(true)
  expect(home().value).toBe('library')
  expect(pin().checked).toBe(true)
  fireEvent.click(pin())
  fireEvent.click(button('保存首页设置'))
  await screen.findByText(/下次登录时打开所选首页/)
  expect(writes[1]?.key).not.toBe(writes[0]?.key)
  expect(JSON.parse(writes[1]!.body)).toEqual({ baseVersion: 1, home: 'library' })
})

test('choosing the current version explicitly replaces the draft and releases the host guard', async () => {
  const { writes, saved, protect } = await fixture(conflict(), Response.json(remote))
  await screen.findByText(/其他设备/)
  fireEvent.click(button('重新读取设置'))
  await screen.findByText('采用已读取设置')
  expect(home().value).toBe('library')
  fireEvent.click(button('采用已读取设置'))
  expect(home().value).toBe('find')
  expect(pin().checked).toBe(false)
  expect(protect).toHaveBeenLastCalledWith(false)
  expect(saved).toHaveBeenCalledWith(remote)
  expect(writes).toHaveLength(1)
})
