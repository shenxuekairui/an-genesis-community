// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { WebSignIn } from './WebSignIn.tsx'

afterEach(cleanup)

const login = 'sample.user'
const password = ' synthetic🧪password '
const account = () => screen.getByLabelText<HTMLInputElement>('账号')
const secret = () => screen.getByLabelText<HTMLInputElement>('密码')
const submit = () => screen.getByRole<HTMLButtonElement>('button', { name: '登录' })

function enter(name = login, value = password) {
  fireEvent.input(account(), { target: { value: name } })
  fireEvent.input(secret(), { target: { value } })
}

test('Enter sends exact credentials once and clears the password before the host runs', async () => {
  const user = userEvent.setup()
  let finish!: () => void
  let remaining: string | undefined
  const pending = new Promise<void>(resolve => { finish = resolve })
  const onLogin = vi.fn(() => {
    // Reentrant submission happens before React commits the disabled state.
    remaining = secret().value
    if (onLogin.mock.calls.length === 1) fireEvent.submit(screen.getByRole('form'))
    return pending
  })
  render(<WebSignIn onLogin={onLogin} busy={false} />)
  expect(secret().type).toBe('password')
  enter()
  await user.click(secret())
  await user.keyboard('{Enter}')
  expect(onLogin).toHaveBeenCalledTimes(1)
  expect(onLogin).toHaveBeenCalledWith(login, password)
  expect(remaining).toBe('')
  expect(secret().value).toBe('')
  expect(submit().disabled).toBe(true)
  expect(account().disabled).toBe(true)
  expect(secret().disabled).toBe(true)
  await user.click(submit())
  expect(onLogin).toHaveBeenCalledTimes(1)
  await act(async () => { finish(); await pending })
  expect(submit().disabled).toBe(false)
  expect(screen.queryByRole('alert')).toBeNull()
})

test('invalid credentials stay local, focus the field and do not echo the input', () => {
  const onLogin = vi.fn()
  render(<WebSignIn onLogin={onLogin} busy={false} />)
  enter('bad name')
  fireEvent.click(submit())
  expect(document.activeElement).toBe(account())
  expect(screen.getByRole('alert').textContent).not.toContain('bad name')
  expect(secret().value).toBe('')
  enter(login, '🧪'.repeat(11))
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(submit())
  expect(document.activeElement).toBe(secret())
  expect(screen.getByRole('alert').textContent).toContain('12')
  expect(secret().value).toBe('')
  expect(onLogin).not.toHaveBeenCalled()
})

test('untrusted failures are mapped to safe messages and a new attempt requires a new password', async () => {
  const onLogin = vi.fn()
    .mockRejectedValueOnce({ code: 'NETWORK_INTERRUPTED', message: password, details: 'private cause' })
    .mockImplementationOnce(() => { throw new Error('private cause') })
    .mockResolvedValueOnce(undefined)
  render(<WebSignIn onLogin={onLogin} busy={false} />)
  for (const fragment of ['网络', '请稍后重试']) {
    enter()
    fireEvent.click(submit())
    expect((await screen.findByRole('alert')).textContent).toContain(fragment)
    expect(document.body.textContent).not.toContain('private cause')
    expect(document.body.textContent).not.toContain(password)
    expect(secret().value).toBe('')
    expect(account().value).toBe(login)
    fireEvent.click(submit())
    expect(document.activeElement).toBe(secret())
  }
  expect(onLogin).toHaveBeenCalledTimes(2)
  enter()
  await userEvent.setup().click(submit())
  expect(onLogin).toHaveBeenCalledTimes(3)
  expect(screen.queryByRole('alert')).toBeNull()
})

test('external busy state prevents even programmatic submission and preserves the host notice', () => {
  const onLogin = vi.fn()
  const view = render(<WebSignIn onLogin={onLogin} busy={false} />)
  enter()
  view.rerender(<WebSignIn onLogin={onLogin} busy notice="正在核验会话" />)
  expect(screen.getByText('正在核验会话')).toBeTruthy()
  expect(submit().disabled).toBe(true)
  fireEvent.submit(screen.getByRole('form'))
  expect(onLogin).not.toHaveBeenCalled()
})

test('claiming an invitation passes both secrets once and clears them before the request', async () => {
  const user = userEvent.setup()
  const token = 'x'.repeat(43)
  const invitation = () => screen.getByLabelText<HTMLInputElement>('邀请码')
  const onLogin = vi.fn(async () => {
    expect(invitation().value).toBe('')
    expect(secret().value).toBe('')
    throw { code: 'INVALID_INPUT', message: token }
  })
  render(<WebSignIn onLogin={onLogin} busy={false} />)
  enter()
  await user.click(screen.getByRole('button', { name: '领取邀请' }))
  expect(secret().value).toBe('')
  expect(invitation().type).toBe('password')
  const claim = screen.getByRole('button', { name: '领取邀请并登录' })
  fireEvent.input(invitation(), { target: { value: 'short' } })
  enter()
  await user.click(claim)
  expect(onLogin).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(invitation())
  expect(invitation().value).toBe('')
  fireEvent.input(invitation(), { target: { value: token } })
  enter()
  await user.click(claim)
  expect(onLogin).toHaveBeenCalledExactlyOnceWith(login, password, token)
  expect(screen.getByRole('alert').textContent).toContain('邀请')
  expect(document.body.textContent).not.toContain(token)
  await user.click(screen.getByRole('button', { name: '返回登录' }))
  expect(screen.queryByLabelText('邀请码')).toBeNull()
  expect(submit().disabled).toBe(false)
})
