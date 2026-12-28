import { expect, test } from 'vitest'
import { mapAccountError } from './account-validation.ts'

test('reset in a second tab directs the user back to the active workspace', () => {
  expect(mapAccountError(new Error('ACTIVE_IN_ANOTHER_TAB'), 'reset')).toContain('其他页面')
  expect(mapAccountError({ code: 'INVALID_INPUT' }, 'reset')).toContain('重置令牌')
})

test.each([
  ['LOCAL_COPY_REQUIRED', '保存'],
  ['PEER_NOT_READY', '其他页面'],
  ['LOGOUT_FAILED', '未完成'],
  ['DRAFT_CHANGED', '尚未清除'],
])('logout explains %s without returning exception text', (code, hint) => {
  const message = mapAccountError({ code, message: 'SYNTHETIC_ONLY' }, 'logout')
  expect(message).toContain(hint!)
  expect(message).not.toContain('SYNTHETIC_ONLY')
})
