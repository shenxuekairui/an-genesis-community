import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { exampleSession } from '../../../contracts/examples.ts'
import { id } from '../../../contracts/identity.ts'
import { isTemplateVersion, type TemplateVersion } from '../../../contracts/template-version.ts'
import { createGeneralExperimentStarterTemplate } from '../../../modules/templates/catalog.ts'

async function routes(page: Page) {
  // Select the same Web entry as web-offline.config.ts, retaining Vite's HTML
  // and React preamble. The actual login, workspace and bound client run in-page.
  await page.route(/\/src\/main\.tsx(?:\?.*)?$/, route => route.fulfill({
    contentType: 'text/javascript', body: "import '/src/platform/web-main.tsx'",
  }))
  const instance = randomUUID()
  await page.route('**/web-instance', route => route.fulfill({ contentType: 'text/plain', body: instance }))

  const content = createGeneralExperimentStarterTemplate()
  const pins = content.modules.flatMap(section => section.fields.map(({ key }) => ({
    key, version: 1, fieldId: randomUUID(), fieldVersionId: randomUUID(),
  })))
  const templateId = randomUUID()
  const first = { templateId, content, pins, version: 1, removed: false }
  if (!isTemplateVersion(first)) throw new Error('Invalid synthetic template')
  const collection = '/api/v1/record-templates'
  const detail = collection + '/' + templateId
  const csrf = randomUUID()
  const reads: string[] = [], writes: string[] = []
  let head: TemplateVersion | undefined

  await page.route('**/api/v1/**', async route => {
    const request = route.request()
    const { pathname, search } = new URL(request.url())
    const path = pathname + search
    if (request.method() === 'POST' && path === '/api/v1/sessions') {
      return route.fulfill({ json: exampleSession, headers: { 'X-CSRF-Token': csrf } })
    }
    const headers = request.headers()
    expect(headers['x-csrf-token']).toBe(csrf)
    if (request.method() === 'GET') {
      if (path === '/api/v1/preferences') return route.fulfill({ json: {
        version: 1, home: 'workbench', pins: [], aiEnabled: false, textModelId: null, visionModelId: null,
      } })
      reads.push(path)
      if (path === collection) {
        const items = head && !head.removed ? [{ templateId, title: content.title, version: head.version, removed: false }] : []
        return route.fulfill({ json: { items, next: null } })
      }
      expect(path).toBe(detail)
      expect(head).toBeDefined()
      return route.fulfill({ json: head })
    }
    expect(request.method()).toBe('POST')
    // Home also requests pinned views. This read-only query has no operation key.
    if (path === '/api/v1/search/views/list') {
      expect(request.postDataJSON()).toEqual({ pinnedOnly: true })
      expect(headers['idempotency-key']).toBeUndefined()
      return route.fulfill({ json: { items: [], nextCursor: null } })
    }
    const operation = headers['idempotency-key']
    if (!Check(id, operation)) throw new Error('Missing or invalid operation key')
    if (path === collection + '/starters') {
      expect(request.postDataJSON()).toEqual({ key: content.key })
      writes.push(operation)
      if (!head) {
        head = first // Commit once, then lose the response.
        return route.abort('failed')
      }
      expect(operation).toBe(writes[0])
      return route.fulfill({ status: 201, json: first })
    }
    expect(path).toBe(collection)
    expect(head).toBe(first)
    expect(request.postDataJSON()).toEqual({ action: 'remove', templateId, baseVersion: first.version })
    expect(operation).not.toBe(writes[0])
    writes.push(operation)
    head = { ...head!, removed: true, version: first.version + 1 }
    return route.fulfill({ status: 201, json: head })
  })
  return { reads, writes, collection, detail }
}

test.use({ viewport: { width: 360, height: 760 }, serviceWorkers: 'block' })

test('Web template preview, interrupted install across areas and confirmed removal at 360px', async ({ page, context }) => {
  const { reads, writes, collection, detail } = await routes(page)
  await page.goto('/')
  await page.getByLabel('账号', { exact: true }).fill('starter-user')
  await page.getByLabel('密码', { exact: true }).fill(randomUUID())
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const home = page.locator('[data-capture-action="camera"]')
  await expect(home).toBeVisible()
  const nav = page.getByRole('navigation', { name: '实验手记', exact: true })
  const open = nav.getByRole('button', { name: '记录模板', exact: true })
  const panel = page.locator('.eln-starters')
  const builtIn = panel.getByRole('button', { name: '查看内置模板「通用实验记录」' })
  const installed = panel.getByRole('button', { name: '查看已安装模板「通用实验记录」' })
  const dialog = page.getByRole('dialog')
  await expect(panel).toHaveCount(0)
  expect(reads).toEqual([])
  await open.click()
  await expect(panel).toHaveAccessibleName('记录模板')
  await builtIn.click()
  await expect(dialog).toHaveAccessibleName('内置模板预览')
  await dialog.getByText(/方案与假设/).click()
  await expect(dialog.getByText('实验假设', { exact: true })).toBeVisible()
  const scrollArea = dialog.locator('.starter-structure').locator('..')
  expect(await scrollArea.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  const install = dialog.getByRole('button', { name: '安装副本' })
  await expect(install).toBeInViewport({ ratio: 1 })
  expect(reads).toEqual([collection])
  expect(writes).toEqual([])

  await install.click()
  const retry = panel.getByRole('button', { name: '重试安装' })
  await expect(retry).toBeEnabled()
  expect(writes).toHaveLength(1)
  const original = writes[0]
  await nav.getByRole('button', { name: '录入', exact: true }).click()
  await expect(home).toBeVisible()
  await expect(panel).toBeAttached()
  await expect(panel).toBeHidden()
  await open.click()
  await expect(retry).toBeEnabled()
  expect(writes).toEqual([original])
  await retry.click()
  await expect(installed).toBeEnabled()
  expect(writes).toEqual([original, original])
  expect(reads).toEqual([collection, detail, collection])
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)

  await installed.click()
  const remove = dialog.getByRole('button', { name: '移除模板', exact: true })
  await remove.click()
  await expect(dialog).toContainText('历史记录')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await remove.click()
  expect(writes).toHaveLength(2)
  await dialog.getByRole('button', { name: '确认移除' }).click()
  await expect(panel.getByRole('status')).toContainText('已移除「通用实验记录」')
  await expect(installed).toHaveCount(0)
  expect(writes).toHaveLength(3)
  expect(reads).toEqual([collection, detail, collection, detail, collection])

  await builtIn.click()
  await expect(install).toBeVisible()
  await expect(install).toBeEnabled()
  await context.setOffline(true)
  try {
    // A native modal can make the navigation inert. Observe the status in
    // the DOM and allow the host to either disable the write or close it.
    await expect(page.locator('nav[aria-label="实验手记"] [role="status"]')).toContainText('离线')
    await expect(page.locator('dialog[open] button:visible:enabled').filter({ hasText: /^安装副本$/ })).toHaveCount(0)
    expect(writes).toHaveLength(3)
  } finally {
    await context.setOffline(false)
  }
})
