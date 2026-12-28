import { test, expect } from '@playwright/test'
import { exampleSession } from '../../../contracts/examples.ts'

test('device host distinguishes offline, remote identity, invalid payload and unconfirmed logout', async ({ page }) => {
  await page.addInitScript(identity => {
    Object.assign(window, {
      androidBridge: {},
      Capacitor: {
        PluginHeaders: [
          { name: 'Installation', methods: [{ name: 'inspect', rtype: 'promise' }] },
          { name: 'DeviceSession', methods: ['login', 'current', 'logout', 'offline'].map(name => ({ name, rtype: 'promise' })) },
        ],
        nativePromise: async (_name: string, method: string, args: object) => {
          if (Object.keys(args ?? {}).length) throw new Error('Unexpected bridge arguments')
          if (method === 'inspect') return { version: 'test', code: 1, api: 36, canProbe: false, canAuthenticate: true }
          if (method === 'current') return { ...identity, token: 'forbidden-test-field' }
          if (method === 'logout') return { remoteRevoked: false }
          return identity
        },
      },
    })
  }, exampleSession)
  await page.goto('/')
  await page.getByRole('button', { name: '登录' }).click()
  await expect(page.getByRole('status')).toContainText('服务器已确认')
  await page.getByRole('button', { name: '继续使用' }).click()
  await expect(page.getByRole('status')).toContainText('身份未确认')
  await expect(page.locator('body')).not.toContainText('forbidden-test-field')
  await page.getByRole('button', { name: '离线打开' }).click()
  await expect(page.getByRole('status')).toContainText('联网后需重新核验')
  await page.getByRole('button', { name: '退出本机' }).click()
  await expect(page.getByRole('status')).toContainText('远端撤销未确认')
})
