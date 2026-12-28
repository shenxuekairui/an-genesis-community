// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { Installation } from './Installation.tsx'

afterEach(cleanup)

test('a configured device keeps entry actions visible and connection checks optional', async () => {
  const inspect = async () => ({ api: 36, code: 1, version: 'test', canProbe: true, canAuthenticate: true })
  const probe = vi.fn().mockResolvedValue({ ok: true })
  render(<Installation port={{ inspect, probe }} />)
  const user = userEvent.setup()
  expect(await screen.findByRole('heading', { name: '溯光·格物' })).toBeTruthy()
  await screen.findByRole('button', { name: '登录' })
  const summary = screen.getByText('连接与版本')
  const details = summary.closest('details')!
  expect(details.open).toBe(false)
  for (const name of ['登录', '继续使用', '离线打开', '退出本机']) {
    expect(screen.getByRole('button', { name }).closest('details')).toBeNull()
  }
  expect(details.textContent).toContain('Android API 36')
  await user.click(summary)
  expect(details.open).toBe(true)
  expect(probe).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '检查开发服务' }))
  expect(await screen.findByText(/仅确认进程在线/)).toBeTruthy()
  expect(probe).toHaveBeenCalledOnce()
})

test('local start works without probing and an explicit failure can be retried', async () => {
  const probe = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ok: true })
  const inspect = async () => ({ api: 36, code: 1, version: 'test', canProbe: true, canAuthenticate: false })
  render(<Installation port={{ inspect, probe }} />)
  expect(await screen.findByText('Android API 36')).toBeTruthy()
  expect(screen.getByRole('button', { name: '检查开发服务' }).closest('details')).toBeNull()
  expect(screen.queryByRole('button', { name: '登录' })).toBeNull()
  expect(probe).not.toHaveBeenCalled()
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '检查开发服务' }))
  expect(await screen.findByText(/未连接到开发服务/)).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '重新检查' }))
  expect(await screen.findByText(/仅确认进程在线/)).toBeTruthy()
  expect(probe).toHaveBeenCalledTimes(2)
})

test('a failed native bridge cannot claim a connection or expose the debug action', async () => {
  render(<Installation port={{ inspect: async () => { throw new Error('unavailable') }, probe: vi.fn() }} />)
  expect(await screen.findByText('读取失败')).toBeTruthy()
  expect(screen.queryByRole('button')).toBeNull()
})

test.each(['success', 'failure'])('a delayed %s cannot settle a probe after switching ports and back', async outcome => {
  let complete!: (value: { ok: boolean }) => void
  let fail!: (error: Error) => void
  const pending = new Promise<{ ok: boolean }>((resolve, reject) => { complete = resolve; fail = reject })
  const first = {
    inspect: async () => ({ api: 35, code: 1, version: 'a', canProbe: true }),
    probe: vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ ok: false }),
  }
  const second = {
    inspect: async () => ({ api: 36, code: 2, version: 'b', canProbe: true }),
    probe: vi.fn().mockResolvedValue({ ok: true }),
  }
  const view = render(<Installation port={first} />)
  fireEvent.click(await screen.findByText('检查开发服务'))
  expect(screen.getByText('检查中…').hasAttribute('disabled')).toBe(true)
  view.rerender(<Installation port={second} />)
  await screen.findByText('Android API 36')
  fireEvent.click(screen.getByText('检查开发服务'))
  await screen.findByText(/仅确认进程在线/)
  view.rerender(<Installation port={first} />)
  await screen.findByText('Android API 35')
  await act(async () => {
    if (outcome === 'success') complete({ ok: true })
    else fail(new Error('offline'))
  })
  expect(screen.getByRole('status').textContent).toContain('离线启动无需连接')
  fireEvent.click(screen.getByText('检查开发服务'))
  await screen.findByText(/未连接到开发服务/)
  expect(first.probe).toHaveBeenCalledTimes(2)
})
