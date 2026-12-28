// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { DeviceAccount } from './DeviceAccount.tsx'
import styles from './installation.module.css'

afterEach(cleanup)

function device() {
  let resolve!: (value: typeof exampleSession) => void
  const pending = new Promise<typeof exampleSession>(done => { resolve = done })
  const port = { login: vi.fn(() => pending), current: vi.fn(), offline: vi.fn(), logout: vi.fn() }
  return { port, resolve, onAuthenticated: vi.fn() }
}

test('a replaced login cannot identify an account or release the new login lock', async () => {
  const old = device()
  const next = device()
  const login = () => screen.getByRole('button', { name: '登录' })
  const view = render(<DeviceAccount port={old.port} onAuthenticated={old.onAuthenticated} />)
  fireEvent.click(login())
  view.rerender(<DeviceAccount port={next.port} onAuthenticated={next.onAuthenticated} />)
  fireEvent.click(login())
  await act(async () => { old.resolve(exampleSession) })
  expect(old.onAuthenticated).not.toHaveBeenCalled()
  expect(next.onAuthenticated).not.toHaveBeenCalled()
  expect(screen.getByRole('status').textContent).toBe('正在确认身份…')
  expect(login().hasAttribute('disabled')).toBe(true)
  fireEvent.click(login())
  expect(next.port.login).toHaveBeenCalledTimes(1)
  const identity = { ...exampleSession, userId: crypto.randomUUID() }
  await act(async () => { next.resolve(identity) })
  expect(next.onAuthenticated).toHaveBeenCalledWith(identity, false)
  expect(screen.getByRole('status').textContent).toContain(identity.userId.slice(0, 8))
  view.rerender(<DeviceAccount port={old.port} />)
  expect(screen.getByRole('status').textContent).not.toContain(identity.userId.slice(0, 8))
})

test('a login finishing after unmount cannot open the device notebook', async () => {
  const { port, resolve, onAuthenticated } = device()
  const view = render(<DeviceAccount port={port} onAuthenticated={onAuthenticated} />)
  fireEvent.click(screen.getByRole('button', { name: '登录' }))
  expect(port.login).toHaveBeenCalledOnce()
  view.unmount()
  await act(async () => { resolve(exampleSession) })
  expect(onAuthenticated).not.toHaveBeenCalled()
})

test('returning only promotes continue and still requires a valid native receipt for each mode', async () => {
  const { port, onAuthenticated } = device()
  port.current.mockResolvedValueOnce({ ...exampleSession, token: 'never-render-this' }).mockResolvedValueOnce(exampleSession)
  port.offline.mockResolvedValueOnce(exampleSession)
  const view = render(<DeviceAccount port={port} entry="returning" onAuthenticated={onAuthenticated} />)
  const user = userEvent.setup()
  const main = view.container.querySelectorAll('.' + styles.primary)
  expect(main).toHaveLength(1)
  expect(main[0]?.textContent).toBe('继续使用')
  expect(port.current).not.toHaveBeenCalled()
  expect(port.offline).not.toHaveBeenCalled()
  expect(port.login).not.toHaveBeenCalled()
  expect(port.logout).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '继续使用' }))
  expect(onAuthenticated).not.toHaveBeenCalled()
  expect(screen.getByRole('status').textContent).toContain('身份未确认')
  expect(view.container.textContent).not.toContain('never-render-this')
  await user.click(screen.getByRole('button', { name: '继续使用' }))
  expect(onAuthenticated).toHaveBeenCalledWith(exampleSession, false)
  await user.click(screen.getByRole('button', { name: '离线打开' }))
  expect(onAuthenticated).toHaveBeenLastCalledWith(exampleSession, true)
  expect(screen.getByRole('status').textContent).toContain('联网后需重新核验')
  expect(onAuthenticated).toHaveBeenCalledTimes(2)
})

test('existing and expired device identities suggest a recovery action without silently switching accounts', async () => {
  const { port, onAuthenticated } = device()
  port.login.mockRejectedValueOnce(new Error('LOGOUT_REQUIRED'))
  port.current.mockRejectedValueOnce(new Error('SESSION_EXPIRED'))
  const view = render(<DeviceAccount port={port} onAuthenticated={onAuthenticated} />)
  const primary = () => view.container.querySelector('.' + styles.primary)?.textContent
  const user = userEvent.setup()
  expect(primary()).toBe('登录')
  expect(screen.getByRole('button', { name: '退出本机' }).closest('section')).toBeNull()
  await user.click(screen.getByRole('button', { name: '登录' }))
  expect(primary()).toBe('继续使用')
  expect(screen.getByRole('status').textContent).toContain('本机已有账号')
  expect(port.current).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '继续使用' }))
  expect(primary()).toBe('登录')
  expect(screen.getByRole('status').textContent).toContain('请联网登录')
  expect(onAuthenticated).not.toHaveBeenCalled()
  expect(port.logout).not.toHaveBeenCalled()
})

test('only an explicit, valid native receipt can confirm revocation', async () => {
  const logout = vi.fn()
    .mockResolvedValueOnce({ remoteRevoked: 'false' })
    .mockResolvedValueOnce({ remoteRevoked: true, token: 'unexpected' })
    .mockRejectedValueOnce(null)
    .mockResolvedValueOnce({ remoteRevoked: false })
    .mockResolvedValueOnce({ remoteRevoked: true })
  render(<DeviceAccount port={{ login: vi.fn(), current: vi.fn(), offline: vi.fn(), logout }} />)
  const user = userEvent.setup()
  const button = screen.getByRole('button', { name: '退出本机' })
  for (const status of ['本机锁定未确认', '本机锁定未确认', '本机锁定未确认', '远端撤销未确认', '服务器会话已撤销']) {
    await user.click(button)
    expect(screen.getByRole('status').textContent).toContain(status)
    expect(screen.getByRole('status').textContent).not.toContain('unexpected')
  }
})
