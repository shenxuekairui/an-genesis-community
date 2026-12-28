import { expect, test } from '@playwright/test'

test('the local API process is reachable', async ({ request }, info) => {
  const response = await request.get(info.config.metadata.apiURL + '/healthz')
  expect(response.ok()).toBe(true)
  expect(await response.json()).toMatchObject({ status: 'ok', scope: 'process' })
})

for (const width of [360, 390, 768, 1366]) {
  test('mounts at ' + width + 'px without page overflow', async ({ page }) => {
    await page.setViewportSize({ width, height: 850 })
    await page.goto('/')
    await expect(page.getByRole('main')).toBeVisible()
    await expect(page).toHaveTitle(/实验手记/)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  })
}
