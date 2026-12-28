import { expect, test } from '@playwright/test'

// Exercises the React host with a stub bridge. Does not count as Android acceptance.
test('the embedded route loads without an API and reports a failed probe honestly', async ({ page }) => {
  const probes: string[] = []
  await page.exposeFunction('recordProbe', (method: string) => { probes.push(method) })
  await page.addInitScript(() => {
    Object.assign(window, {
      androidBridge: {},
      Capacitor: {
        PluginHeaders: [{
          name: 'Installation',
          methods: ['inspect', 'probe'].map(name => ({ name, rtype: 'promise' })),
        }],
        nativePromise: async (_plugin: string, method: string) => {
          if (method === 'inspect') return { version: 'test-debug', code: 1, api: 36, canProbe: true }
          await (window as Window & { recordProbe?: (name: string) => Promise<void> }).recordProbe?.(method)
          return { ok: false }
        },
      },
    })
  })
  await page.setViewportSize({ width: 360, height: 720 })
  await page.goto('/')
  await expect(page.getByText('Android API 36')).toBeVisible()
  expect(probes).toEqual([])
  await page.getByRole('button', { name: '检查开发服务' }).click()
  await expect(page.getByRole('status')).toContainText('未连接到开发服务')
  expect(probes).toEqual(['probe'])
  const overflow = await page.getByRole('main').evaluate(node => node.scrollWidth > node.clientWidth)
  expect(overflow).toBe(false)
})
