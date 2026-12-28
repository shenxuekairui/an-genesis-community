// node tests/core/handoff-widths-web.ts — actual Web UI, exclusive synthetic PG, no ZIP creation.
import assert from 'node:assert/strict'
import { expect, type Locator, type Page } from '@playwright/test'
import { withFieldDesk } from './handoff-field-web-fixture.ts'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (root: Page | Locator, name: string) => root.getByRole('region', { name, exact: true })
const widths = [360, 390, 768, 1366]
const failures: string[] = []

await withFieldDesk(async (page, { title }) => {
  const desk = region(page, '工作流')
  const panel = region(desk, '完整交接包')
  const scope = region(panel, '交接范围')
  const review = region(panel, '交接包预览')
  const entry = button(desk, '完整交接包')
  const collapse = button(panel, '收起交接包')
  const share = scope.getByRole('checkbox', { name: /^分享字段 R-01/ })
  const quantity = scope.getByRole('checkbox', { name: /^附带量值 R-01/ })
  let previews = 0, unexpected = 0
  page.on('download', () => ++unexpected)
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (!path.startsWith('/api/v1/handoffs')) return
    if (request.method() !== 'POST') unexpected++
    else if (path === '/api/v1/handoffs/preview') previews++
    else if (!['/api/v1/handoffs/choices', '/api/v1/handoffs/history'].includes(path)) unexpected++
  })
  await button(page, '工作流').click()
  await button(desk, '刷新列表').click()
  await desk.getByRole('complementary', { name: '已保存的工作流' })
    .getByRole('button', { name: new RegExp(title) }).click()
  await expect(button(desk, '修订工作流')).toBeEnabled()

  for (const width of widths) {
    await page.setViewportSize({ width, height: 800 })
    const fail = (reason: string) => failures.push(width + ' ' + reason)
    async function layout(node: Locator, stage: string, focus = true) {
      const flags = await node.evaluate((host, focus) => {
        const root = document.documentElement
        const issues: string[] = []
        if (root.scrollWidth > root.clientWidth + 1) issues.push('page overflow')
        if (host.scrollWidth > host.clientWidth + 1) issues.push('section overflow')
        if (focus) {
          const active = document.activeElement
          if (!active || !host.contains(active)) issues.push('focus lost')
          else {
            const rect = active.getBoundingClientRect()
            if (rect.top < 0 || rect.bottom > innerHeight || !active.contains(
              document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))) {
              issues.push('focus obscured')
            }
          }
        }
        return issues
      }, focus)
      for (const flag of flags) fail(stage + ' ' + flag)
    }
    async function touch(node: Locator, stage: string) {
      await node.scrollIntoViewIfNeeded()
      const result = await node.evaluate(control => {
        const rect = control.getBoundingClientRect()
        return { height: rect.height, width: rect.width, fits: rect.left >= 0 && rect.right <= innerWidth &&
          control.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)) }
      })
      if (!result.fits || result.width < 44 || result.height < 44) fail(stage + ' ' + JSON.stringify(result))
    }
    await touch(entry, 'entry')
    await entry.click()
    await expect(button(panel, '预览交接包')).toBeEnabled()
    await layout(scope, 'open')
    await expect(share).not.toBeChecked()
    await expect(quantity).toBeDisabled()
    for (const field of [share, quantity]) {
      const label = field.locator('xpath=ancestor::label')
      await touch(label, 'label')
      await label.click()
      await expect(field).toBeChecked()
    }
    await touch(button(panel, '预览交接包'), 'preview')
    await button(panel, '预览交接包').click()
    await expect(region(review, '包内字段与量值')).toContainText('量值 −1.40 V · 参比 Ag/AgCl')
    await layout(review, 'review')
    const originals = region(review, '预览包内原文')
    for (const name of ['sources.md', 'runs.csv']) {
      const toggle = originals.locator('summary').filter({ hasText: name })
      await touch(toggle, name)
      await toggle.click()
      const document = originals.getByRole('group', { name: name + ' 原文', exact: true })
      await expect(document).toBeVisible()
      if (name === 'sources.md') await expect(document).toContainText('摘录　核对原始日志，B 组维持 −1.40 V')
      else assert((await document.innerText()).trim().length > 0)
      await page.keyboard.press('Tab')
      await expect(document).toBeFocused()
      await layout(document, name, false)
      await page.keyboard.press('Shift+Tab')
      await expect(toggle).toBeFocused()
      await page.keyboard.press('Space')
      await expect(document).toBeHidden()
    }
    const back = button(review, '返回修改范围')
    await touch(button(review, '确认生成交接包'), 'confirm')
    await touch(back, 'back')
    await back.click()
    await expect(share).toBeChecked()
    await expect(quantity).toBeChecked()
    await layout(scope, 'back')
    await touch(collapse, 'collapse')
    await collapse.click()
    await expect(entry).toBeEnabled()
    await layout(entry, 'closed')
    await expect(panel).toHaveCount(0)
  }
  assert.equal(previews, widths.length)
  assert.equal(unexpected, 0)
})
assert.deepEqual(failures, [])
console.log('PASS G35 synthetic Web handoff — four widths, keyboard reading, focus, retained choices and zero ZIPs')
