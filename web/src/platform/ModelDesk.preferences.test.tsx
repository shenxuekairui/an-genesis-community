// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { Preferences } from '../../../contracts/identity.ts'
import { createSessionClient } from './session-client.ts'
import { HomePreferences } from './HomePreferences.tsx'

afterEach(cleanup)

// The production Web shell puts home and pins in HomePreferences. It and
// ModelDesk use the same session-scoped K1 version guard, including on a 409.
const snapshot = (version: number, home: Preferences['home'] = 'workbench'): Preferences => ({
  version, home, pins: [], aiEnabled: false, textModelId: null, visionModelId: null,
})
const ok = (version: number, home?: Preferences['home']) => Response.json(snapshot(version, home))
const conflict = (baseVersion: number, currentVersion: number, current = snapshot(currentVersion)) =>
  Response.json({ error: { code: 'VERSION_CONFLICT', retryable: false,
    details: { targetId: exampleSession.spaceId, baseVersion, currentVersion, current },
  } }, { status: 409 })
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const home = () => screen.getByLabelText<HTMLSelectElement>('默认首页')
const reload = () => fireEvent.click(button('重新读取设置'))
const save = () => fireEvent.click(button('保存首页设置'))

async function chooseLibrary(...replies: Response[]) {
  const writes: { baseVersion: number, home: string }[] = []
  const keys: (string | null)[] = []
  const responses = [ok(1), ...replies]
  const client = createSessionClient(async (path, init) => {
    if (path === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
    if (path !== '/api/v1/preferences') throw new Error('unexpected request')
    if (init?.method === 'PATCH') {
      writes.push(JSON.parse(String(init.body)))
      keys.push(new Headers(init.headers).get('Idempotency-Key'))
    }
    const reply = responses.shift()
    if (!reply) throw new Error('unexpected read or write')
    return reply
  })
  const port = client.bindPreferences(await client.current())
  const saved = vi.fn()
  const protect = vi.fn()
  render(<HomePreferences port={port} offline={false} signal={new AbortController().signal}
    saved={saved} protect={protect} />)
  await waitFor(() => expect(home().disabled).toBe(false))
  fireEvent.change(home(), { target: { value: 'library' } })
  save()
  return { writes, keys, saved, protect }
}

async function keep(version: number) {
  await screen.findByText(/其他设备已更新设置/)
  reload()
  await screen.findByText(new RegExp('已读取第 ' + version + ' 版'))
  expect(home().value).toBe('library')
  fireEvent.click(button('保留本次修改'))
  expect(home().value).toBe('library')
}

async function rejectRead() {
  reload()
  await screen.findByText(/无法读取设置，已保留本次输入/)
  expect(home().value).toBe('library')
  expect(screen.queryByText('保留本次修改')).toBeNull()
  expect(screen.queryByText('采用已读取设置')).toBeNull()
}

test('G21-03/09 v1→409 v3→409 v5 时拒收低版与同文 v4，明确保留只用 v3、v5 作新基线', async () => {
  const { writes, keys, saved, protect } = await chooseLibrary(
    conflict(1, 3), ok(2), ok(3), conflict(3, 5), ok(4), ok(4, 'library'), ok(5), ok(6, 'library'),
  )
  await screen.findByText(/其他设备已更新设置/)
  await rejectRead()
  expect(saved).not.toHaveBeenCalled()
  expect(button('保存首页设置').disabled).toBe(true)
  reload()
  fireEvent.click(await screen.findByRole('button', { name: '保留本次修改' }))
  save()
  await screen.findByText(/其他设备已更新设置/)
  await rejectRead()
  await rejectRead()
  expect(saved.mock.calls.map(([value]) => value.version)).toEqual([3])
  expect(protect).toHaveBeenLastCalledWith(true)
  expect(button('保存首页设置').disabled).toBe(true)
  reload()
  await screen.findByText(/已读取第 5 版 · 工作台/)
  expect(home().value).toBe('library')
  fireEvent.click(button('保留本次修改'))
  save()
  await screen.findByText(/已保存，下次登录/)
  expect(writes).toEqual([1, 3, 5].map(baseVersion => ({ baseVersion, home: 'library' })))
  expect(keys.every(Boolean)).toBe(true)
  expect(new Set(keys).size).toBe(3)
  expect(saved.mock.calls.map(([value]) => value.version)).toEqual([3, 5, 6])
  expect(protect).toHaveBeenLastCalledWith(false)
})

test.each([
  ['宣称 v8 却携 v2', conflict(1, 8, snapshot(2))],
  ['错绑基线 987', conflict(987, 988)],
])('G21-03 %s 不能污染下限，合法 v2 可重新核对', async (_, invalid) => {
  const { saved, writes } = await chooseLibrary(invalid, ok(2, 'library'))
  await screen.findByText(/保存结果未确认/)
  expect(saved).not.toHaveBeenCalled()
  expect(home().value).toBe('library')
  reload()
  await screen.findByText(/已核对，当前设置与本次输入一致/)
  expect(saved).toHaveBeenCalledExactlyOnceWith(snapshot(2, 'library'))
  expect(writes).toHaveLength(1)
})

test.each([
  ['成功却返回 v2', ok(2, 'library')],
  ['再报 v2 冲突', conflict(3, 2)],
  ['再报 v3 冲突', conflict(3, 3)],
])('G21-05/08 重定 v3 后%s，保留实验库与原键，真正 v4 才确认', async (_, stale) => {
  const { writes, keys, saved } = await chooseLibrary(conflict(1, 3), ok(3), stale, ok(4, 'library'))
  await keep(3)
  save()
  await screen.findByText(/保存结果未确认/)
  expect(home().value).toBe('library')
  expect(saved.mock.calls.map(([value]) => value.version)).toEqual([3])
  fireEvent.click(button('重试保存首页设置'))
  await screen.findByText(/已保存，下次登录/)
  expect(saved).toHaveBeenLastCalledWith(snapshot(4, 'library'))
  expect(writes).toEqual([1, 3, 3].map(baseVersion => ({ baseVersion, home: 'library' })))
  expect(keys[0]).not.toBe(keys[1])
  expect(keys[1]).toBeTruthy()
  expect(keys[2]).toBe(keys[1])
})

test.each([
  ['原 v1', ok(1)],
  ['v2 工作台', ok(2)],
  ['仅 pins 改动', Response.json({ ...snapshot(2), pins: ['daily'] })],
])('G21-05/08 普通保存回显%s，随后同版异值不能替代原修改', async (_, stale) => {
  const { saved, writes, keys } = await chooseLibrary(stale, ok(1, 'library'), ok(2, 'library'))
  await screen.findByText(/保存结果未确认/)
  await rejectRead()
  expect(saved).not.toHaveBeenCalled()
  fireEvent.click(button('重试保存首页设置'))
  await screen.findByText(/已保存，下次登录/)
  expect(saved).toHaveBeenCalledExactlyOnceWith(snapshot(2, 'library'))
  expect(writes).toEqual(Array(2).fill({ baseVersion: 1, home: 'library' }))
  expect(keys[0]).toBeTruthy()
  expect(keys[1]).toBe(keys[0])
})
