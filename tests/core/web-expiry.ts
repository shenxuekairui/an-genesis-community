import assert from 'node:assert/strict'
import type { Page } from '@playwright/test'

// Hold a real 401 at the fetch boundary until the library has unmounted.
// Its AbortSignal no longer owns a view, but the login still owns a grant.
export async function holdUnauthorized(page: Page) {
  await page.addInitScript(() => {
    const original = window.fetch.bind(window)
    window.fetch = async (path, init) => {
      const reply = await original(path, init)
      if (!String(path).startsWith('/api/v1/sources?') || reply.status !== 401) return reply
      const ready = new Promise<void>(resolve =>
        window.addEventListener('release-401', () => resolve(), { once: true }))
      document.body.dataset.unauthorized = 'held'
      await ready
      document.body.dataset.unauthorized = init?.signal?.aborted ? 'cancelled' : 'active'
      return reply
    }
  })
}

export async function expireCancelled(page: Page, origin: string, loginAgain: () => Promise<void>) {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const text = '合成稿件 · 迟到失效'
  const field = page.getByLabel('文字说明或粘贴内容')
  await field.fill(text)
  await button('保存草稿').click()
  await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  const context = page.context()
  const peer = await context.newPage()
  await peer.goto(origin)
  await peer.getByText('已准备离线页面', { exact: true }).waitFor()
  await context.clearCookies()
  await button('来源库').click()
  await page.waitForFunction(() => document.body.dataset.unauthorized === 'held')
  await button('录入').click()
  assert.equal(await field.inputValue(), text)
  await page.evaluate(() => window.dispatchEvent(new Event('release-401')))
  await page.waitForFunction(() => document.body.dataset.unauthorized === 'cancelled')
  await button('登录').waitFor()
  await peer.getByRole('button', { name: '登录', exact: true }).waitFor()
  await peer.close()
  await context.setOffline(true)
  assert((await page.reload())?.fromServiceWorker())
  await button('登录').waitFor()
  assert.equal(await button('本机草稿').count(), 0)
  await context.setOffline(false)
  await loginAgain()
  await button('本机草稿').click()
  await page.getByRole('button', { name: /草稿 .*版本 1/ }).click()
  assert.equal(await field.inputValue(), text)
}
