// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { exampleSession } from '../../../../contracts/examples.ts'
import { AccountView } from './AccountView.tsx'
import { logoutFailureCode } from './account-validation.ts'

afterEach(cleanup)

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

test.each([
  ['UNSAVED_BATCH', '批量预检'],
  ['UNSAVED_SAMPLES', '样品台账'],
  ['UNSAVED_RUNS', '运行与测量'],
  ['UNSAVED_PLANS', '实验计划'],
  ['UNSAVED_TEMPLATES', '记录模板'],
  ['UNSAVED_PREFERENCES', '首页设置'],
  ['UNSAVED_REPORT', '简报正文'],
  ['UNSAVED_WORKFLOW', '工作流'],
] as const)('the open logout dialog explains %s without displaying private details', async (code, area) => {
  const onLogout = vi.fn().mockRejectedValue({ code, message: 'SYNTHETIC_ONLY' })
  render(<AccountView session={exampleSession} unsyncedCount={0} onLogout={onLogout} />)
  click('退出登录')
  click('确认退出登录')
  const message = await within(screen.getByRole('dialog')).findByRole('alert')
  expect(message.textContent).toContain(area)
  expect(message.textContent).not.toContain('SYNTHETIC_ONLY')
  expect(onLogout).toHaveBeenCalledWith('keep-local')
})

test.each([
  [new Error('DRAFT_CHANGED'), 'DRAFT_CHANGED', '尚未清除'],
  [new Error('STALE_SESSION'), 'STALE_SESSION', '账号状态已变更'],
  [{ code: 'DRAFT_CHANGED', message: 'SYNTHETIC_ONLY' }, 'DRAFT_CHANGED', '尚未清除'],
  [new Error('SYNTHETIC_ONLY'), 'LOGOUT_FAILED', '本机退出未完成'],
  [{ code: 'INVALID_INPUT', message: 'SYNTHETIC_ONLY' }, 'LOGOUT_FAILED', '本机退出未完成'],
] as const)('a failed local clear returns only an allowed code and keeps the confirmation open (%#)', async (error, code, text) => {
  const onLogout = vi.fn(async () => { throw new Error(logoutFailureCode(error)) })
  render(<AccountView session={exampleSession} unsyncedCount={1} onLogout={onLogout} />)
  fireEvent.click(screen.getByRole('button', { name: /退出登录/ }))
  click('清空本机未传项并退出')
  expect(onLogout).not.toHaveBeenCalled()
  click('确认清空并退出')
  const message = await within(screen.getByRole('dialog')).findByRole('alert')
  expect(message.textContent).toContain(text)
  expect(message.textContent).not.toContain('SYNTHETIC_ONLY')
  expect(onLogout).toHaveBeenCalledWith('clear-local')
  expect(logoutFailureCode(error)).toBe(code)
})
