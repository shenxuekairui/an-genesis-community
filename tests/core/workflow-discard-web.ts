// node tests/core/workflow-discard-web.ts — exclusive synthetic PG, mounted Windows Web in Edge.
import { isDeepStrictEqual as same } from 'node:util'
import { expect, type Locator, type Page } from '@playwright/test'
import { isWorkflowDetail } from '../../contracts/workflows.ts'
import { withHandoffDesk } from './handoff-web-fixture.ts'

const sizes = [[360, 800], [390, 844], [768, 1024], [1366, 900]] as const
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
class Failure extends Error {}
function check(ok: boolean, issue: string): asserts ok {
  if (!ok) throw new Failure(issue)
}

// Observe the settled native dialog focus, including the product's next-frame
// restoration. Never focus, scroll or click the target to repair the return.
async function focused(control: Locator, width: number) {
  const result = await control.evaluate(async el => {
    await document.fonts.ready
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    const box = el.getBoundingClientRect()
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    const root = document.documentElement
    const modal = el.closest('dialog')
    return {
      focus: document.activeElement === el ? 'control' : document.activeElement === document.body ? 'body' : 'elsewhere',
      reachable: el.matches(':enabled') && !!hit && el.contains(hit),
      fits: box.width >= 44 && box.height >= 44 && box.left >= -1 && box.right <= root.clientWidth + 1 &&
        box.top >= -1 && box.bottom <= innerHeight + 1 && el.scrollWidth <= el.clientWidth + 1,
      width: innerWidth, overflow: root.scrollWidth - root.clientWidth,
      clipped: !!modal && (modal.scrollWidth > modal.clientWidth + 1 || modal.scrollHeight > modal.clientHeight + 1),
    }
  })
  check(result.focus === 'control', 'focus on ' + result.focus)
  check(result.reachable, 'control covered or disabled')
  check(result.fits && !result.clipped, 'target size or clipping')
  check(result.width === width && result.overflow <= 1, 'viewport width or page overflow')
}

let stage = 'fixture', writes = 0, downloads = 0, cancellations = 0
const replay: Parameters<typeof withHandoffDesk>[0] = async (page, data, _peer, track) => {
  const origin = new URL(page.url()).origin
  const url = origin + '/api/v1/workflows'
  const get = (path: string) => page.waitForResponse(r => r.request().method() === 'GET' && r.url() === path)
  page.on('request', request => {
    const method = request.method()
    if (method === 'POST' && request.url() === origin + '/api/v1/search/views/list' &&
      request.postData() === JSON.stringify({ pinnedOnly: true })) return
    if (method !== 'GET' && method !== 'HEAD') {
      writes++
      // Let the fixture clean up even an unexpected workflow operation.
      const key = request.headers()['idempotency-key']
      if (request.url().startsWith(url) && key && /^[0-9a-f-]{36}$/.test(key)) track(key)
    }
    const path = new URL(request.url()).pathname
    if (path.endsWith('/download') || path.startsWith('/api/v1/exports')) downloads++
  })
  page.on('download', () => { downloads++ })
  const desk = page.getByRole('region', { name: '工作流', exact: true })
  const list = desk.getByRole('complementary', { name: '已保存的工作流' })
  const saved = list.getByRole('button', { name: new RegExp(data.title) })
  const refresh = button(desk, '刷新列表')
  const trigger = button(desk, '放弃本次编辑')
  const dialog = page.getByRole('dialog', { name: '放弃工作流编辑？', exact: true })
  const close = button(dialog, '关闭对话框')
  const step = desk.getByRole('region', { name: '第 2 步', exact: true })
  const action = step.getByLabel('第 2 步行动', { exact: true })
  const reason = step.getByLabel('第 2 步原因', { exact: true })
  const state = step.getByLabel('第 2 步状态', { exact: true })
  const relation = step.locator('summary').filter({ hasText: '第 2 步前置与角色' })
  const parent = step.getByRole('checkbox', { name: '第 2 步依赖第 1 步', exact: true })
  const note = desk.getByRole('checkbox', { name: new RegExp(data.body) })

  // A pinned read alone would miss an accidental new revision. Check the
  // live head through the UI as well, including any extra workflow copies.
  async function head() {
    const [reply] = await Promise.all([get(url), refresh.click()])
    check(reply.status() === 200 && same(await reply.json(), {
      items: [{ ...data.target, title: data.title, code: data.stamp.code }],
    }), 'saved workflow list changed')
    await expect(refresh).toBeEnabled()
  }
  async function open() {
    const path = url + '/' + data.target.workflowId
    const query = '?version=' + data.target.version
    const [detail, timeline] = await Promise.all([get(path + query), get(path + '/process' + query), saved.click()])
    check(detail.status() === 200 && timeline.status() === 200, 'workflow read failed')
    const flow: unknown = await detail.json()
    check(isWorkflowDetail(flow) && flow.workflowId === data.target.workflowId && flow.version === 1 &&
      flow.code === data.stamp.code && flow.steps.length === 2 && same(flow.steps[0], data.retainedStep) &&
      flow.steps[1]?.action === data.action && same(flow.steps[1]?.recordRefs, [data.retired]), 'wrong original steps')
    await expect(saved).toHaveAttribute('aria-pressed', 'true')
    return { flow, timeline: await timeline.json() }
  }
  async function draft(text: string, why: string, status: string) {
    check(await desk.getByRole('heading', { name: '基于第 1 版修订', exact: true }).isVisible(), 'revision lost')
    check(await desk.getByLabel('第 1 步行动', { exact: true }).inputValue() === data.retainedStep.action &&
      await action.inputValue() === text && await reason.inputValue() === why, 'draft or order changed')
    check(await state.inputValue() === status && await parent.isVisible() && await parent.isChecked() &&
      await note.isChecked() && (await step.innerText()).includes(data.body), 'step selection or reference lost')
    check(await button(desk, '保存修订').isEnabled(), 'draft cannot be saved')
  }

  stage = 'open workflow'
  await page.setViewportSize({ width: sizes[0][0], height: sizes[0][1] })
  await page.locator('[data-workspace-state="workbench"]').waitFor()
  await button(page.getByRole('navigation', { name: '移动端主导航' }), '更多').click()
  await button(page.getByRole('region', { name: '其他功能' }), '工作流').click()
  await saved.waitFor()
  await head()
  const original = await open()
  await button(desk, '修订工作流').click()
  await relation.click()
  check(await action.inputValue() === data.action && await state.inputValue() === 'done' &&
    !await parent.isChecked(), 'wrong initial draft')

  // Keep one genuine unsaved revision alive across viewport changes. Reloading
  // a dirty page would introduce a separate browser leave/discard decision.
  for (const [width, height] of sizes) {
    stage = width + 'px edit'
    await page.setViewportSize({ width, height })
    const text = '复核浓度 0.100 M · ' + width
    const why = '待核对参比与电位 −1.40 V'
    const status = width === 360 || width === 768 ? 'aborted' : 'skipped'
    await action.fill(text)
    await state.selectOption(status)
    await reason.fill(why)
    if (width !== sizes[0][0]) await parent.uncheck()
    await parent.check()
    await draft(text, why, status)
    for (const mode of ['close', 'Escape'] as const) {
      stage = width + 'px ' + mode + ' open'
      // The keyboard path starts on the focus returned by the pointer path.
      if (mode === 'close') await trigger.click()
      else await page.keyboard.press('Enter')
      await close.waitFor()
      await focused(close, width)
      check((await dialog.innerText()).includes('将清空本次未保存的输入，已保存的版本不会改变。'), 'wrong warning')
      stage = width + 'px ' + mode + ' dismiss'
      if (mode === 'close') await close.click()
      else await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      stage = width + 'px ' + mode + ' return'
      await focused(trigger, width)
      await draft(text, why, status)
      check(!writes && !downloads, 'unexpected request or download')
      cancellations++
    }
    stage = width + 'px verify head'
    await head()
    await draft(text, why, status)
  }
  stage = 'reopen original'
  check(same(await open(), original), 'saved detail or timeline changed')
  await expect(button(list, '继续修订工作流')).toBeVisible()
  stage = 'cleanup'
}

try {
  await withHandoffDesk(replay)
  check(cancellations === sizes.length * 2 && !writes && !downloads, 'unexpected totals')
  console.log('PASS G35 Edge workflow discard — 360/390/768/1366, 8 cancellations, focus and draft retained, no writes or downloads')
} catch (error) {
  console.error('FAIL G35 Edge workflow discard · ' + stage + ' · ' +
    (error instanceof Failure ? error.message : error instanceof Error ? error.name : 'incomplete'))
  process.exitCode = 1
}
