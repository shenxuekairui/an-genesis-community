import assert from 'node:assert/strict'
import type { Page } from '@playwright/test'

// Hold the actual bytes returned for A until B has opened the same view.
// Deliberately ignore cancellation here to exercise the login generation guard.
export async function prepareLatePage(page: Page) {
  await page.addInitScript(() => {
    const original = window.fetch.bind(window)
    let held = false
    window.fetch = async (path, init) => {
      if (held || document.body?.dataset.oldPage !== 'armed' ||
          !String(path).startsWith('/api/v1/sources?')) return original(path, init)
      held = true
      const reply = await original(path, init)
      const bytes = await reply.text()
      const items = JSON.parse(bytes).items
      if (reply.status !== 200 || items.length !== 2) throw new Error('Missing source fixture')
      const release = new Promise<void>(resolve => window.addEventListener('release-old-page',
        () => resolve(), { once: true }))
      document.body.dataset.oldPage = 'held'
      await release
      document.body.dataset.oldPage = 'released'
      return new Response(bytes, { headers: { 'Content-Type': 'application/json' } })
    }
  })
}

export async function latePage(page: Page, loginOther: () => Promise<void>, originalText: string) {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.keyboard.press('Escape')
  await page.evaluate(() => { document.body.dataset.oldPage = 'armed' })
  await button('刷新首页').click()
  await page.waitForFunction(() => document.body.dataset.oldPage === 'held')
  await button('保留草稿退出').click()
  await button('登录').waitFor()
  await loginOther()
  await button('来源库').click()
  await page.getByText('本页暂无来源。').waitFor()
  await page.evaluate(() => window.dispatchEvent(new Event('release-old-page')))
  await page.waitForFunction(() => document.body.dataset.oldPage === 'released')
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  assert.equal(await page.getByText(originalText).count(), 0)
  assert.equal(await page.getByText('synthetic.png').count(), 0)
  assert(await page.getByText('本页暂无来源。').isVisible())
  await button('本机草稿').click()
  await page.getByText('当前账号在此浏览器还没有草稿。').waitFor()
  await button('待续传').click()
  await page.getByText('暂无待续传版本。').waitFor()
  assert.deepEqual(await page.evaluate(async () => {
    const urls: string[] = []
    for (const name of await caches.keys()) {
      const cache = await caches.open(name)
      for (const request of await cache.keys()) {
        if (new URL(request.url).pathname.startsWith('/api/')) urls.push(request.url)
      }
    }
    return urls
  }), [])
}
