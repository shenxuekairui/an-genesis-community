// node tests/core/method-widths-web.ts — exclusive synthetic cluster, production Web in Edge.
import { isDeepStrictEqual } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import { expect, type Locator, type Page } from '@playwright/test'
import { workflowList } from '../../contracts/workflows.ts'
import { withHandoffDesk, type Scenario } from './handoff-web-fixture.ts'

const widths = [[360, 640], [390, 844], [768, 900], [1366, 900]] as const
const rule = '电流密度单位 mA·cm⁻²，判断规则 ' + 'SignalWindow'.repeat(10)
const title = '合成方法复核'
const action = '核对参比与电位单位'
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
type Row = {
  width: number, height: number, metrics: Record<string, number>, issues: string[],
  cancelled: string[], unchanged: boolean, writes: number, downloads: number,
}

async function measure(page: Page, data: Scenario, row: Row) {
  const { width, height, metrics, issues } = row
  const origin = new URL(page.url()).origin
  const desk = page.getByRole('region', { name: '工作流', exact: true })
  const method = desk.getByRole('region', { name: '方法与复用', exact: true })
  const root = method.getByTestId('method-view-root')
  const extract = button(method, '提取方法')
  const refresh = button(desk, '刷新列表')
  const summary = method.locator('summary').filter({ hasText: '通用角色、判断规则、参数与实验模板' })
  const input = method.getByLabel('通用规则', { exact: true }).first()
  const name = root.getByTestId('method-title-input')
  const step = root.getByTestId('method-action-input-step-1')
  const groups = root.getByTestId('method-plan-group-count')
  const trigger = root.getByTestId('method-create-plan-btn')
  const dialog = page.getByRole('dialog', { name: '确认使用模板生成未执行新计划', exact: true })
  const cancel = button(dialog, '取消')
  let stage = 'viewport'
  function check(ok: boolean, label: string) {
    if (!ok) issues.push(stage + '/' + label)
  }
  async function frame() {
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  }
  // Measure the actual clickable element, not the heading text or its container.
  async function target(control: Locator, label: string) {
    const size = await control.evaluate(el => {
      if (!el.closest('dialog')) el.scrollIntoView({ block: 'center', inline: 'nearest' })
      const r = el.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return { height: r.height, hit: !!hit && el.contains(hit), fits: r.left >= -1 && r.right <= innerWidth + 1 }
    })
    metrics[label + 'Height'] = size.height
    check(size.height >= 43.5, label + '-under-44px')
    check(size.hit, label + '-covered')
    check(size.fits, label + '-outside-viewport')
  }
  async function layout(label: string) {
    const sizes = await root.evaluate(el => ({
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      method: el.scrollWidth - el.clientWidth,
    }))
    metrics[label + 'PageOverflow'] = sizes.page
    metrics[label + 'MethodOverflow'] = sizes.method
    check(sizes.page <= 1, 'page-overflow')
    check(sizes.method <= 1, 'method-overflow')
  }
  // Compare the real UI's list reads, including IDs and revisions. Never
  // print a response, a draft, a request body or an account identifier.
  async function list() {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'GET' && r.url() === origin + '/api/v1/workflows'),
      refresh.click(),
    ])
    const value: unknown = await response.json()
    if (response.status() !== 200 || !Check(workflowList, value)) throw new Error('INVALID_LIST')
    await expect(refresh).toBeEnabled()
    return value
  }

  try {
    await page.setViewportSize({ width, height })
    if (width !== widths[0][0]) await page.reload()
    // The first local workspace opens asynchronously and sets the home tab.
    // Wait for its mount rather than racing the user's first navigation.
    await page.locator('[data-capture-action="manual"]').waitFor({ state: 'attached' })
    await frame()
    check(await page.evaluate(() => innerWidth) === width, 'css-width')
    stage = 'open-workflow'
    if (width < 768) {
      await button(page.getByRole('navigation', { name: '移动端主导航' }), '更多').click()
      await button(page.getByRole('region', { name: '其他功能' }), '工作流').click()
    } else await button(page.getByRole('navigation', { name: '主导航', exact: true }), '工作流').click()
    const saved = desk.getByRole('complementary', { name: '已保存的工作流' })
      .getByRole('button', { name: new RegExp(data.title) })
    await saved.waitFor()
    stage = 'read-initial-list'
    const before = await list()
    check(before.items.length === 1 && before.items[0]?.workflowId === data.target.workflowId &&
      before.items[0]?.version === data.target.version, 'wrong-seed')
    stage = 'open-saved'
    await saved.click()
    stage = 'extract'
    await target(extract, 'extract')
    await extract.click()
    await root.waitFor()
    await page.evaluate(() => document.fonts.ready.then(() => true))
    await layout('initial')
    stage = 'summary'
    await target(summary, 'summary')
    await summary.click()
    await input.waitFor()

    stage = 'long-rule'
    await input.fill(rule)
    const shown = root.getByText('通用规则：' + rule, { exact: true })
    await shown.waitFor()
    await frame()
    await layout('longRule')
    const overflow = await shown.evaluate(el => {
      const row = el.parentElement!
      const r = el.getBoundingClientRect(), bounds = row.getBoundingClientRect()
      return Math.max(0, row.scrollWidth - row.clientWidth, el.scrollWidth - el.clientWidth,
        r.right - bounds.right, bounds.left - r.left)
    })
    metrics.ruleOverflow = overflow
    check(overflow <= 1, 'rule-outside-row')
    check(await root.getByTestId('method-retained-list').evaluate((el, value) =>
      el.textContent?.includes(value) === true, rule), 'retained-rule-changed')

    stage = 'review-changes'
    await root.getByTestId('method-reconfirm-changes-btn').click()
    stage = 'edit-method'
    await name.fill(title)
    await step.fill(action)
    await root.getByTestId('method-handwritten-confirm').check()
    await groups.fill('2')
    stage = 'plan-trigger'
    await target(trigger, 'plan')
    check(await trigger.isEnabled(), 'disabled')
    for (const mode of ['cancel', 'escape'] as const) {
      stage = mode + '-open'
      await trigger.click()
      await dialog.waitFor()
      await frame()
      check(await cancel.evaluate(el => document.activeElement === el), 'initial-focus')
      const text = await dialog.textContent() ?? ''
      check(text.includes(title + '（v1）') && text.includes('2 组') && text.includes('0 次') &&
        text.includes('未执行计划'), 'wrong-plan')
      check(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'dialog-overflow')
      if (mode === 'cancel') await target(cancel, 'cancel')
      stage = mode + '-close'
      if (mode === 'cancel') await cancel.click()
      else await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      await frame()
      row.cancelled.push(mode)
      // No focus(), scrolling or second click before checking the real return.
      const returned = await trigger.evaluate(el => {
        const r = el.getBoundingClientRect()
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        return { focus: document.activeElement === el, reachable: !!hit && el.contains(hit) }
      })
      check(returned.focus, 'trigger-not-focused')
      check(returned.reachable, 'trigger-obscured')
      check(await input.inputValue() === rule && await name.inputValue() === title &&
        await step.inputValue() === action && await groups.inputValue() === '2' &&
        await root.getByTestId('method-handwritten-confirm').isChecked(), 'draft-changed')
    }
    stage = 'cancel-extraction'
    await button(method, '取消提取').click()
    await extract.waitFor()
    check(await root.count() === 0, 'editor-remains')
    stage = 'read-final-list'
    row.unchanged = isDeepStrictEqual(before, await list())
    check(row.unchanged, 'workflow-list-changed')
  } catch (error) {
    issues.push(stage + (error instanceof Error && error.name === 'TimeoutError' ? '/timeout' : '/incomplete'))
  }
}

// Observe the application itself, including attempts that fail before a
// successful receipt. Neither downloads nor writes are part of this replay.
async function main() {
  const results: Row[] = []
  let hostFailure = false
  try {
    await withHandoffDesk(async (page, data) => {
      const origin = new URL(page.url()).origin
      let current: Row
      page.on('request', request => {
        if (request.method() === 'GET' || request.method() === 'HEAD') return
        if (request.method() === 'POST' && request.url() === origin + '/api/v1/search/views/list' &&
            request.postData() === JSON.stringify({ pinnedOnly: true })) return
        current.writes++
        const path = new URL(request.url()).pathname
        current.issues.push(path.endsWith('/methods') ? 'method-write' :
          path.endsWith('/plans') ? 'plan-write' : 'unexpected-write')
      })
      page.on('download', () => { current.downloads++; current.issues.push('unexpected-download') })
      for (const [width, height] of widths) {
        current = { width, height, metrics: {}, issues: [], cancelled: [], unchanged: false, writes: 0, downloads: 0 }
        results.push(current)
        await measure(page, data, current)
      }
    })
  } catch { hostFailure = true }
  const passed = !hostFailure && results.length === widths.length &&
    results.every(row => !row.issues.length && row.unchanged && row.cancelled.length === 2)
  console.log(JSON.stringify({ scope: 'G35 Edge method extraction and plan cancellation', passed, hostFailure, results }))
  if (!passed) process.exitCode = 1
}

if (import.meta.main) await main()
