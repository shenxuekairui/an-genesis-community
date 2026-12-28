import assert from 'node:assert/strict'
import { expect, type Locator, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { structuredPage } from '../../contracts/structured-search.ts'
import { storedView, viewPage } from '../../contracts/structured-views.ts'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const go = (page: Page, name: string) => button(page.getByRole('navigation', { name: '实验手记' }), name).click()
const panel = (page: Page) => region(page, '字段查询与智能视图')
const starter = '样品制备与分装'
const query = '苹果酸 pH 2.5'
const firstGroup = 'A 组 · 原文记录 ' + query
const secondGroup = 'B 组 E-018 苹果酸'
const filename = 'B-018-result.txt'
const viewName = '合成酸度复核'
const pinned = '已固定 · ' + viewName

async function register(page: Page, title: string) {
  await region(page, '可用模板').getByRole('button').filter({ hasText: starter }).click()
  const detail = region(page, '计划详情')
  await button(detail, '登记已完成实验').click()
  await detail.getByLabel('实验摘要').fill(title)
  await button(detail, '核对实验登记').click()
  await detail.getByRole('checkbox', { name: /本次实验已完成且尚未登记/ }).check()
  await button(detail, '确认登记并新增 1 次运行').click()
  await expect(region(page, '实验计划')).toContainText('已完成实验登记并核对')
}

async function attachAndMeasure(page: Page) {
  await go(page, '录入')
  await page.locator('[data-capture-action="file"]').click()
  await page.getByTestId('capture-files-input').setInputFiles({
    name: filename, mimeType: 'text/plain', buffer: Buffer.from('synthetic group B reading 2.50'),
  })
  await page.getByText(filename, { exact: true }).first().waitFor()
  await button(page, '保存草稿').click()
  await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  await button(page, '关联已有记录').click()
  const dialog = page.getByRole('dialog', { name: '关联已有记录' })
  await dialog.getByRole('checkbox', { name: /B 组 E-018 苹果酸/ }).check()
  await button(dialog, '核对已选记录').click()
  await button(dialog, '确认关联并同步').click()
  await page.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()

  await go(page, '运行与测量')
  const list = region(page, '运行列表')
  await expect(list).toContainText('实验库执行次数 2')
  await list.getByRole('button').filter({ hasText: secondGroup }).click()
  await expect(region(page, '运行详情')).toContainText(secondGroup)
  await button(page, '测量登记').click()
  const form = page.getByRole('form', { name: '登记测量' })
  await form.getByLabel('测量名称').fill('合成酸度读数')
  await form.getByLabel('测量样品').selectOption('none')
  await form.getByLabel('读数名称').fill('pH')
  await form.getByLabel('原始数值').fill('2.50')
  await form.getByLabel('单位').fill('pH')
  await form.getByLabel('原件', { exact: true }).check()
  await button(form, '保存测量').click()
  await expect(region(page, '测量历史')).toContainText('2.50')
}

async function search(page: Page) {
  const box = page.getByRole('searchbox', { name: '全局查找', exact: true })
  await box.fill(query)
  const [reply] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/v1/search/structured') && r.request().method() === 'POST'),
    box.press('Enter'),
  ])
  const result: unknown = await reply.json()
  assert(reply.status() === 200 && Check(structuredPage, result))
  assert.deepEqual(result.criteria, { keyword: '苹果酸', field: { label: 'pH', unit: 'pH', min: '2.5', max: '2.5' } })
  return result
}

async function comparison(page: Page) {
  const scope = panel(page)
  await button(scope, '切换到实验表').click()
  const table = scope.getByTestId('experiment-table-section')
  const common = table.locator('th[data-column-key="reason"]')
  const files = table.locator('th[data-column-key="files"]')
  await expect(table.getByTestId('experiment-common-summary')).toContainText('关键词命中')
  await expect(files).toHaveAttribute('data-column-role', 'difference')
  await expect(table.locator('td[data-column-key="files"]').filter({ hasText: filename })).toHaveCount(1)
  await expect(common).toHaveCount(0)
  await table.getByRole('button', { name: /展开共同列/ }).click()
  await expect(common).toHaveAttribute('data-column-role', 'common')
  await button(table, '收起共同列').click()
  await expect(common).toHaveCount(0)
  await expect(files).toBeVisible()
  await button(scope, '逐条查看').click()
  console.log('PASS default differences, expanded shared columns, then only differences on the real two-group result')
}

// Observe the position the operator actually clicked, after any scrolling by
// the pointer action. Returning a row at the opposite edge is a visible jump.
async function openAtPosition(control: Locator) {
  const start = await control.evaluateHandle(el => {
    let at: number[] = []
    el.addEventListener('pointerdown', () => {
      at = [window.scrollY, el.getBoundingClientRect().top]
    }, { once: true })
    return () => at
  })
  try {
    await control.click()
    const before = await start.evaluate(read => read())
    assert.equal(before.length, 2)
    return before
  } finally { await start.dispose() }
}

async function returnedPosition(control: Locator, before: number[]) {
  await expect(control).toBeFocused()
  await expect(control).toBeInViewport({ ratio: 0.95 })
  const after = await control.evaluate(async el => {
    await new Promise<void>(ready => requestAnimationFrame(() => requestAnimationFrame(() => ready())))
    return [window.scrollY, el.getBoundingClientRect().top]
  })
  return { before, after, stable: after.every((n, i) => Math.abs(n - before[i]!) <= 1) }
}

async function returnAtSize(page: Page, width: number, height: number) {
  const original = page.viewportSize()
  assert(original)
  try {
    await page.setViewportSize({ width, height })
    const scope = panel(page)
    const table = scope.getByTestId('experiment-table-section')
    const scroller = table.getByTestId('experiment-table-scroll')
    const open = button(table, '打开详情：' + secondGroup)
    await expect(open).toBeVisible()
    const overflow = await scroller.evaluate(el => el.scrollWidth - el.clientWidth)
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (width <= 390) assert(overflow > 0)
    const x = await open.evaluate(el => el.getBoundingClientRect().left)
    if (overflow > 0) await button(table, '向右滚动表格列').click()
    const left = await scroller.evaluate(el => el.scrollLeft)
    assert((overflow > 0 ? left > 0 : left === 0) && Math.abs(await open.evaluate(el => el.getBoundingClientRect().left) - x) < 2)
    const rowStart = await openAtPosition(open)
    const body = page.getByTestId('catalog-workspace').getByLabel('自由正文', { exact: true })
    await expect(body).toHaveValue(secondGroup)
    await button(page, '返回筛选结果').click()
    await expect(open).toHaveAttribute('aria-current', 'true')
    await expect.poll(() => scroller.evaluate(el => el.scrollLeft)).toBe(left)
    const rowPosition = await returnedPosition(open, rowStart)
    await button(scope, '逐条查看').click()
    const card = button(scope, secondGroup)
    await expect(card).toHaveAttribute('aria-current', 'true')
    const cardStart = await openAtPosition(card)
    await expect(body).toHaveValue(secondGroup)
    // The saved-view links above the cards can arrive after the result list.
    // Hold the real reply until the returned card has taken focus.
    if (width === 768) {
      await page.evaluate(() => window.dispatchEvent(new Event('hold-view-list')))
      try {
        await button(page, '返回筛选结果').click()
        await expect(card).toBeFocused()
        await expect(page.locator('html')).toHaveAttribute('data-list-held', 'true')
        await expect(scope.getByRole('group', { name: '已保存的智能视图' })).toHaveCount(0)
      } finally {
        await page.evaluate(() => window.dispatchEvent(new Event('resume-view-list')))
      }
      await expect(scope.getByRole('group', { name: '已保存的智能视图' })).toContainText(pinned)
    } else await button(page, '返回筛选结果').click()
    await expect(card).toHaveAttribute('aria-current', 'true')
    const cardPosition = await returnedPosition(card, cardStart)
    console.log(width + ' px return positions', JSON.stringify({ rowPosition, cardPosition, overflow, left }))
    assert(rowPosition.stable && cardPosition.stable, 'Root scroll or result position changed on return')
    await expect(button(scope, '移除条件 pH = 2.5 pH')).toBeVisible()
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await expect(scope).toContainText('测量读数 · pH · 2.50 · pH · 定量 · 已确认')
    const source = scope.getByRole('button', { name: /文件 · B-018-result/ })
    const evidence = region(page, '关联来源详情')
    const start = await openAtPosition(source)
    for (const mode of ['click', 'Escape']) {
      if (mode === 'Escape') await page.keyboard.press('Enter')
      const close = button(evidence, '关闭来源')
      await expect(evidence).toContainText(filename)
      await expect(close).toBeFocused()
      await expect(close).toBeInViewport({ ratio: 0.95 })
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      if (mode === 'Escape') await page.keyboard.press('Escape')
      else await close.click()
      await expect(evidence).toHaveCount(0)
      const restored = await returnedPosition(source, start)
      console.log(width + ' px source return ' + mode, JSON.stringify(restored))
      if (!restored.stable) return false
    }
    if (width === 390) {
      await source.click()
      await expect(evidence).toContainText(filename)
      await button(scope, '切换到实验表').click()
      await button(scope, '逐条查看').click()
      await button(evidence, '关闭来源').click()
      await expect(source).toBeFocused()
      await source.click()
      await expect(evidence).toContainText(filename)
      await button(scope, '切换到实验表').click()
      const previousLeft = await scroller.evaluate(el => el.scrollLeft)
      await button(evidence, '关闭来源').click()
      await expect(open).toBeFocused()
      await expect(open).toBeInViewport({ ratio: 0.95 })
      assert.equal(await scroller.evaluate(el => el.scrollLeft), previousLeft)
      await button(scope, '逐条查看').click()
      console.log('PASS source dismissal returns to the current card or row after switching views')
    }
    return true
  } finally {
    await page.setViewportSize(original)
  }
}

// Hold the actual return request until the operator starts a different
// search. The unmodified reply may select its card, but must not take focus.
async function lateReturn(page: Page) {
  const card = button(panel(page), secondGroup)
  const id = await card.evaluate(el => el.closest('li')?.getAttribute('data-record-id'))
  assert(id)
  await card.click()
  await expect(page.getByTestId('catalog-workspace').getByLabel('自由正文', { exact: true })).toHaveValue(secondGroup)
  const box = page.getByRole('searchbox', { name: '全局查找', exact: true })
  const endpoint = new URL('/api/v1/search/structured', page.url()).href
  const draft = '下次查询合成样品'
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route(endpoint, async route => {
    await held
    await route.continue()
  }, { times: 1 })
  let response: Promise<import('@playwright/test').Response | null>
  let prior: string
  try {
    const [request] = await Promise.all([
      page.waitForRequest(r => r.url() === endpoint && r.method() === 'POST'),
      button(page, '返回筛选结果').click(),
    ])
    assert.equal(request.postDataJSON().checkRecordId, id)
    await expect(panel(page)).toContainText('正在查询全库')
    prior = await box.inputValue()
    await box.fill(draft)
    await expect(box).toBeFocused()
    response = request.response()
  } finally { release() }
  assert.equal((await response)?.status(), 200)
  await expect(card).toHaveAttribute('aria-current', 'true')
  await expect(box).toHaveValue(draft)
  await expect(box).toBeFocused()
  await box.fill(prior)
  console.log('PASS delayed return selects the previous card without taking focus from a new search')
}

async function newNoteFromFilter(page: Page) {
  await button(page, '返回筛选结果').click()
  const scope = panel(page)
  await expect(scope).toContainText('已离开当前视图')
  await expect(scope).toContainText('全库命中 0 条')
  await expect(button(scope, '移除条件 pH = 2.5 pH')).toBeVisible()
  await button(scope, '打开录入（不带入条件）').click()
  const input = page.getByLabel('文字说明或粘贴内容')
  await expect(input).toHaveValue('')
  const text = '从固定视图新建的合成手记'
  await input.fill(text)
  await button(page, '保存草稿').click()
  await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  await button(page, '新建手记并同步').click()
  const [reply] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/v1/records') && r.request().method() === 'POST'),
    button(page, '确认同步').click(),
  ])
  assert.equal(reply.status(), 201)
  const command = reply.request().postDataJSON()
  assert.deepEqual(command, { kind: 'note', body: text, sourceRefs: command.sourceRefs })
  await page.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
  console.log('PASS new workbench note from the filtered view has no inherited field, result threshold or sample')
}

const sameLabel = '同名酸度范围'

async function catalogScope(page: Page) {
  const catalog = page.getByTestId('catalog-workspace')
  await catalog.getByRole('tab', { name: '实验库与目录' }).click()
  const scope = panel(page)
  const selector = scope.getByLabel('课题、系列或目录')
  const names = ['课题 · ' + sameLabel, '系列 · ' + sameLabel]
  const ids: string[] = []
  for (const [i, kind] of ['project', 'series'].entries()) {
    await button(catalog, '新建目录').click()
    await catalog.getByLabel('目录类型', { exact: true }).selectOption(kind)
    await catalog.getByLabel('目录名称', { exact: true }).fill(sameLabel)
    const [created] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api/v1/folders') && r.request().method() === 'POST'),
      button(catalog, '创建目录').click(),
    ])
    const folder = await created.json()
    assert(created.ok() && folder.kind === kind && folder.label === sameLabel && folder.id)
    ids.push(folder.id)
    await expect(selector.locator('option').filter({ hasText: names[i]! })).toHaveCount(1)
  }
  assert.notEqual(ids[0], ids[1])
  await catalog.getByRole('button', { name: /^全部记录/ }).first().click()
  const link = catalog.getByRole('button', { name: /添加到目录：.*E-018 苹果酸/ })
  await link.click()
  const dialog = page.getByRole('dialog', { name: '添加到其他目录' })
  await dialog.getByLabel('选择目标目录').selectOption(ids[0]!)
  await button(dialog, '确认添加到目录').click()
  await expect(dialog).toHaveCount(0)
  for (const index of [0, 1]) {
    if (!(await selector.isVisible())) await scope.getByText('设置字段、范围和样品', { exact: true }).click()
    await scope.getByLabel('记录关键词').fill('E-018 苹果酸')
    await selector.selectOption({ label: names[index]! })
    await button(scope, '查询全库').click()
    await expect(scope).toContainText('全库命中 ' + (index ? 0 : 1) + ' 条')
    if (!index) await expect(button(scope, secondGroup)).toBeVisible()
    await button(scope, '移除条件 ' + names[index]!).click()
    await expect(scope).toContainText('全库命中 1 条')
    await expect(button(scope, secondGroup)).toBeVisible()
  }
  console.log('PASS new project and same-name series, linked record, mixed search and condition removal')
}

// All mutations use visible product controls. Only observe resulting receipts.
export async function structuredSearchChecks(first: Page, peer: Page, other: Page) {
  await go(first, '记录模板')
  await button(region(first, '内置模板'), '查看内置模板「' + starter + '」').click()
  await button(first.getByRole('dialog'), '安装副本').click()
  await expect(region(first, '记录模板')).toContainText('已安装「' + starter + '」')
  await go(first, '实验计划')
  await register(first, firstGroup)
  await register(first, secondGroup)
  await attachAndMeasure(first)

  const result = await search(first)
  assert.equal(result.totalMatched, 1)
  assert.equal(result.distinctRunCount, 1)
  assert.equal(result.items[0]!.value?.raw, '2.50')
  const scope = panel(first)
  await expect(button(scope, secondGroup)).toBeVisible()
  await expect(scope).not.toContainText(firstGroup)
  await expect(scope).toContainText('测量读数 · pH · 2.50 · pH · 定量 · 已确认')
  await scope.getByRole('button', { name: /文件 · B-018-result/ }).click()
  await expect(region(first, '关联来源详情')).toContainText(filename)
  await button(scope, '关闭来源').click()
  await scope.getByLabel('视图名称').fill(viewName)
  await scope.getByLabel('固定到首页').check()
  const [saved] = await Promise.all([
    first.waitForResponse(r => r.url().endsWith('/api/v1/search/views') && r.request().method() === 'POST'),
    button(scope, '保存为智能视图').click(),
  ])
  const receipt: unknown = await saved.json()
  assert(saved.status() === 201 && Check(storedView, receipt) && receipt.settings.pinned)
  assert.deepEqual(receipt.settings.criteria, result.criteria)
  await expect(scope).toContainText('已保存智能视图「' + viewName + '」')
  await button(scope, '移除条件 pH = 2.5 pH').click()
  await expect(scope).toContainText('全库命中 2 条')
  await comparison(first)
  const [literal] = await Promise.all([
    first.waitForResponse(r => r.url().endsWith('/api/v1/search') &&
      r.request().method() === 'POST' && r.request().postDataJSON().mode === 'literal'),
    button(scope, '按原文查找「' + query + '」').click(),
  ])
  assert.equal(literal.status(), 200)
  const catalog = first.getByTestId('catalog-workspace')
  await expect(catalog).toContainText('当前按原话检索')
  await expect(catalog.locator('[data-result-id]').filter({ hasText: firstGroup })).toHaveCount(1)

  await catalogScope(first)

  // Re-enter the workbench in a separate authorized session to re-read pins.
  // The client captures fetch at session creation. Return every real reply
  // except the first saved-view 201 in this separate browser context.
  await peer.addInitScript(() => {
    const send = window.fetch.bind(window)
    let dropped = false
    let pending: Promise<void> | undefined
    window.addEventListener('hold-view-list', () => {
      pending = new Promise<void>(resolve => window.addEventListener('resume-view-list', () => {
        pending = undefined
        delete document.documentElement.dataset.listHeld
        resolve()
      }, { once: true }))
    }, { once: true })
    window.fetch = async (input, init) => {
      const reply = await send(input, init)
      if (pending && reply.status === 200 && new URL(reply.url).pathname === '/api/v1/search/views/list') {
        document.documentElement.dataset.listHeld = 'true'
        await pending
      }
      if (!dropped && reply.status === 201 && new URL(reply.url).pathname === '/api/v1/search/views') {
        dropped = true
        await reply.arrayBuffer()
        throw new TypeError('Network interrupted')
      }
      return reply
    }
  })
  await peer.reload()
  await go(peer, '记录与日历')
  await go(peer, '录入')
  await button(peer.getByRole('group', { name: '首页固定视图' }), pinned).click()
  await expect(panel(peer)).toContainText('全库命中 1 条')
  await button(panel(peer), '切换到实验表').click()
  await expect(panel(peer).getByTestId('experiment-table-section')).toContainText(secondGroup)
  const homeView = button(peer.getByRole('group', { name: '首页固定视图' }), pinned)
  const results = panel(peer)
  async function writeView(trigger: Locator) {
    const [response] = await Promise.all([
      peer.waitForResponse(r => r.url().endsWith('/api/v1/search/views') && r.request().method() === 'POST'),
      trigger.click(),
    ])
    assert.equal(response.status(), 201)
    const data: unknown = await response.json()
    const key = await response.request().headerValue('idempotency-key')
    assert(key && Check(storedView, data))
    return { key, input: response.request().postDataJSON(), data }
  }
  const initial = await writeView(button(results, '更新智能视图'))
  assert.equal(initial.data.id, receipt.id)
  assert.equal(initial.data.version, 2)
  assert.equal(initial.data.settings.presentation, 'table')
  const retry = button(peer, '重试保存')
  await expect(retry).toBeEnabled()
  await expect(button(results, '更新智能视图')).toBeDisabled()
  await go(peer, '录入')
  await homeView.click()
  await expect(retry).toBeEnabled()
  assert.deepEqual(await writeView(retry), initial)
  await expect(retry).toHaveCount(0)
  await expect(results.getByTestId('experiment-table-section')).toContainText(secondGroup)
  await button(results, '收起结果').click()
  await expect(results.getByTestId('experiment-table-section')).toHaveCount(0)
  await go(peer, '录入')
  await homeView.click()
  await expect(results.getByTestId('experiment-table-section')).toContainText(secondGroup)
  console.log('PASS pinned view: lost update receipt, same key across navigation, same pin reopens saved table')
  const lost: number[] = []
  for (const [width, height] of [[360, 800], [390, 844], [768, 1024], [1366, 900]] as const) {
    if (width !== 360) {
      await go(peer, '录入')
      await homeView.click()
      await expect(results.getByTestId('experiment-table-section')).toContainText(secondGroup)
    }
    if (!await returnAtSize(peer, width, height)) lost.push(width)
  }
  assert.deepEqual(lost, [], 'Closing a source must restore the original trigger and position')
  console.log('PASS table, card and source restore position and focus across all four widths')
  await lateReturn(peer)
  await button(panel(peer), secondGroup).click()
  const editor = peer.getByTestId('catalog-workspace')
  const body = editor.getByLabel('自由正文', { exact: true })
  await expect(body).toHaveValue(secondGroup)
  const changed = 'B 组 E-018 校正为另一底物'
  await body.fill(changed)
  const [edited] = await Promise.all([
    peer.waitForResponse(r => r.request().method() === 'PATCH' && r.url().includes('/api/v1/records/')),
    editor.getByTestId('save-record-btn').click(),
  ])
  assert.equal(edited.status(), 200)
  assert.equal((await edited.json()).recordId, result.items[0]!.recordId)
  await editor.getByText('与当前版本一致', { exact: true }).waitFor()
  await button(peer, '返回筛选结果').click()
  await expect(panel(peer)).toContainText('已离开当前视图')
  await expect(panel(peer)).toContainText('全库命中 0 条')
  await button(panel(peer), '回到原记录').click()
  await expect(body).toBeVisible()
  await expect(body).toHaveValue(changed)
  await newNoteFromFilter(peer)

  const [isolated, views] = await Promise.all([
    search(other),
    other.waitForResponse(r => r.url().endsWith('/api/v1/search/views/list') && r.status() === 200),
  ])
  const isolatedViews: unknown = await views.json()
  assert(Check(viewPage, isolatedViews) && !isolatedViews.items.length && isolatedViews.nextCursor === null)
  assert.equal(isolated.totalMatched, 0)
  await expect(panel(other)).toContainText('全库命中 0 条')
  await expect(panel(other)).not.toContainText(viewName)
  await expect(panel(other)).not.toContainText(filename)
  await expect(panel(other)).not.toContainText(sameLabel)
  console.log('字段查询通过 · 实测和原文分流、关联文件、条件移除、跨会话首页固定、实验表、编辑退出与换号隔离')
}
