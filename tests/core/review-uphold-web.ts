// Run separately with node tests/core/review-uphold-web.ts on the exclusive test cluster.
// Pass --retold for the AC24 refusal when only the copied number is linked.
// Pass --attributed for the same refusal with a K2 parent and no textual marker.
// From version 2 onwards, only use the mounted Web UI and observe its own HTTP exchanges.
import assert from 'node:assert/strict'
import { expect, type Locator, type Page, type Response } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { recordHistory } from '../../contracts/device-history.ts'
import { recordReceipt, type RecordReceipt } from '../../contracts/records.ts'
import { structuredPage } from '../../contracts/structured-search.ts'
import { checkDeskWidths } from './desk-widths.ts'
import { withReviewDesk, type Scenario } from './review-uphold-web-fixture.ts'

const markReason = 'S4 与 S2 纸本电位不符'
const upholdReason = '核对 S5 日志后维持纸本电位'
const undoReason = '撤销本次人工核准'
const desktop = { width: 1440, height: 900 }
const narrow = { width: 390, height: 844 }
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const go = (page: Page, name: string) => button(page.getByRole('navigation', { name: '实验手记' }), name).click()
const detail = (page: Page) => region(page, '计划详情')
const editor = (page: Page) => region(page, '编辑本条记录字段')
const edit = (page: Page) => button(detail(page), '编辑本条记录字段')
const catalog = (page: Page) => page.getByTestId('catalog-workspace')
const tab = (page: Page, name: string) => catalog(page).getByRole('tab', { name, exact: true })
const fields = (page: Page, id: string, version: number) => observe(page, 'GET', 'records/' + id + '/fields?version=' + version)

async function observe(page: Page, method: 'POST' | 'GET', path: string) {
  const response = await page.waitForResponse(r =>
    r.url().endsWith('/api/v1/' + path) && r.request().method() === method)
  assert.equal(response.status(), 200, method + ' ' + path)
  return response
}

function next(base: RecordReceipt, value: unknown) {
  assert(Check(recordReceipt, value))
  assert.notEqual(value.revisionId, base.revisionId)
  assert.deepEqual(value, { ...base, version: base.version + 1, revisionId: value.revisionId })
  return value
}

async function checkFields(page: Page, data: Scenario, target: RecordReceipt, response: Response) {
  const { recordId, revisionId, version } = target
  assert.deepEqual(await response.json(), {
    recordId, revisionId, version, bindings: data.expected[version - 1], definitions: version === 1 ? [] : data.definitions,
  })
  const panel = detail(page)
  await expect(panel.getByLabel('记录版本')).toHaveValue(String(version))
  await expect(panel).toContainText(data.body)
  await expect(panel).toContainText('来源 ' + (version < 4 ? 4 : 5) + ' 份')
  if (version === 1) {
    await expect(panel).not.toContainText('−1.40 V')
    await expect(panel).not.toContainText('下次计划调整搅拌条件')
    return
  }
  await expect(panel).toContainText('已确认 · 下次计划调整搅拌条件')
  await expect(panel).toContainText('Ag/AgCl')
  await expect(panel).toContainText(([2, 5].includes(version) ? '已确认' : '有争议') + ' · −1.40 V')
}

async function openPlan(page: Page, data: Scenario, target: RecordReceipt) {
  await go(page, '实验计划')
  const history = region(page, '历史记录')
  await expect(history).toContainText('实验库执行次数 1')
  const row = history.locator('button[id="plan-' + target.recordId + '"]')
  await expect(row).toContainText('第 ' + target.version + ' 版')
  const [revisions, read] = await Promise.all([
    observe(page, 'GET', 'records/' + target.recordId + '/revisions'),
    fields(page, target.recordId, target.version),
    row.click(),
  ])
  const result: unknown = await revisions.json()
  assert(Check(recordHistory, result))
  assert.equal(result.items.length, target.version)
  await checkFields(page, data, target, read)
  await expect(edit(page)).toBeEnabled()
  return result.items
}

function pin(index: number, ref: Scenario['s2']) {
  const { start, end } = ref.locator
  return '来源 ' + index + ' · 第 ' + ref.version + ' 版 · 原文第 ' + (start + 1) + ' 至 ' + end + ' 字'
}

async function compareOriginals(form: Locator, s5?: string) {
  const open = button(form, '查看依据原文')
  const panel = form.getByRole('region', { name: '依据原文对照', exact: true })
  const quotes = panel.locator('blockquote')
  // S2 starts after an emoji. S4 also contains a separate, unselected plan.
  // The two retelling cases pin only the number from S5, not its surrounding sentence.
  const expected = ['−1.40 V', '−1.50 V']
  if (s5 !== undefined) expected.push(s5)
  await expect(open).toBeVisible()
  await expect(panel).toHaveCount(0)
  await expect(form.locator('blockquote')).toHaveCount(0)
  await open.click()
  await expect(panel).toBeVisible()
  await expect(quotes).toHaveText(expected)
  for (const i of expected.keys()) await expect(quotes.nth(i)).toBeVisible()
  assert.deepEqual(await quotes.allTextContents(), expected)
  await expect(panel).not.toContainText('搅拌')
  await button(form, '收起依据原文').click()
  await expect(panel).toHaveCount(0)
  await expect(form.locator('blockquote')).toHaveCount(0)
  await expect(open).toBeVisible()
}

async function decide(page: Page, data: Scenario, target: RecordReceipt, action: 'dispute' | 'uphold', writes: string[]) {
  const marking = action === 'dispute'
  const reason = marking ? markReason : upholdReason
  const evidence = marking ? [data.s2, data.s4] : [data.s5]
  const form = editor(page)
  const checkbox = (name: string) => form.getByRole('checkbox', { name, exact: true })
  const explanation = form.getByRole('textbox', { name: marking ? '冲突说明' : '核准理由', exact: true })
  const review = button(form, marking ? '核对争议依据' : '核对依据和理由')
  const dialog = page.getByRole('dialog', { name: marking ? '将「电位」标记为有争议？' : '维持「电位」原值？' })
  await page.setViewportSize(narrow)
  await edit(page).click()

  async function selectEvidence() {
    await button(form, marking ? '标记电位争议' : '核对电位原值').click()
    await expect(form).toContainText('−1.40 V · 参比 Ag/AgCl · 只读')
    await explanation.fill(reason)
    await expect(review).toBeDisabled()
    if (marking) {
      await checkbox(pin(1, data.s2)).check()
      await expect(review).toBeDisabled()
      await checkbox(pin(2, data.s4)).check()
    } else {
      const previous = form.getByRole('group', { name: '已有依据' })
      await expect(previous).toContainText(pin(1, data.s2))
      await expect(previous).toContainText(pin(2, data.s4))
      await expect(form.getByRole('checkbox')).toHaveCount(1)
      await checkbox(pin(3, data.s5)).check()
    }
    await expect(review).toBeEnabled()
  }

  await selectEvidence()
  await compareOriginals(form, marking ? undefined : '核对原始日志，B 组维持 −1.40 V')
  await checkDeskWidths(page, form, 'AC23 ' + action)
  await review.click()
  await expect(dialog).toContainText('−1.40 V · 参比 Ag/AgCl')
  await expect(dialog).toContainText(reason)
  await expect(dialog).toContainText(marking ? '该值不参与比较' : '保留原有 2 处依据')
  await button(dialog, '返回修改').click()
  await expect(explanation).toHaveValue(reason)
  if (marking) {
    // Two different locations from S4 must not qualify as two independent sources.
    await checkbox(pin(1, data.s2)).uncheck()
    await checkbox(pin(2, data.plan)).check()
    await expect(review).toBeDisabled()
  }
  await button(form, marking ? '取消标记争议' : '取消核准').click()
  await expect(explanation).toHaveCount(0)
  if (marking) await expect(form.getByLabel('电位', { exact: true })).toHaveValue('−1.40')
  assert.equal(writes.length, marking ? 0 : 2)
  await selectEvidence()
  await review.click()
  for (const name of marking ? [pin(1, data.s2), pin(2, data.s4)] : [pin(3, data.s5)]) {
    await expect(dialog).toContainText(name)
  }
  const [saved, read] = await Promise.all([
    observe(page, 'POST', 'review/' + action),
    fields(page, target.recordId, target.version + 1),
    button(dialog, marking ? '确认标记争议' : '确认维持原值').click(),
  ])
  assert.deepEqual(saved.request().postDataJSON(), { target, fieldVersionId: data.fieldVersionId, evidence, reason })
  const receipt = next(target, await saved.json())
  await checkFields(page, data, receipt, read)
  await expect(region(page, '实验计划')).toContainText('字段已保存并核对，第 ' + receipt.version + ' 版。')
  await expect(edit(page)).toBeEnabled()
  await page.setViewportSize(desktop)
  return receipt
}

async function comparison(page: Page, head: RecordReceipt, status: 'confirmed' | 'disputed') {
  await go(page, '记录与日历')
  await tab(page, '实验库与目录').click()
  const panel = region(page, '字段查询与智能视图')
  await panel.getByText('设置字段、范围和样品', { exact: true }).click()
  for (const [name, value] of Object.entries({ 字段名: '电位', 原单位: 'V', 下限: '-1.4', 上限: '-1.4' })) {
    await panel.getByLabel(name, { exact: true }).fill(value)
  }
  async function search(trigger: string, mode: 'confirmed' | 'original') {
    const [response] = await Promise.all([observe(page, 'POST', 'search/structured'), button(panel, trigger).click()])
    const result: unknown = await response.json()
    assert(Check(structuredPage, result))
    assert.equal(result.mode, mode)
    assert.deepEqual(result.criteria, { field: { label: '电位', unit: 'V', min: '-1.4', max: '-1.4' } })
    const count = status === 'disputed' && mode === 'confirmed' ? 0 : 1
    assert.equal(result.totalMatched, count)
    assert.equal(result.distinctRunCount, count)
    assert.equal(result.items.length, count)
    await expect(panel).toContainText('全库命中 ' + count + ' 条 · 独立运行 ' + count + ' 次')
    if (!count) return
    const { recordId, runId, version, value } = result.items[0]!
    assert.deepEqual({ recordId, runId, version }, { recordId: head.recordId, runId: head.runId, version: head.version })
    assert(value && value.status === status && value.raw === '−1.40' && value.unit === 'V' && value.reference === 'Ag/AgCl')
    await expect(panel).toContainText(status === 'confirmed' ? '已确认 · Ag/AgCl' : '有争议 · Ag/AgCl')
  }
  await search('查询全库', 'confirmed')
  if (status === 'disputed') {
    await search('查看原值和争议', 'original')
    await search('仅看已确认值', 'confirmed')
  }
  await button(panel, '收起结果').click()
}

async function refuseRetelling(page: Page, data: Scenario, target: RecordReceipt) {
  assert.deepEqual(data.s5.locator, { kind: 'text', start: 9, end: 16 })
  const reason = '按所选 S5 电位核对原值'
  const form = editor(page)
  const location = pin(3, data.s5)
  const selected = form.getByRole('checkbox', { name: location, exact: true })
  const explanation = form.getByRole('textbox', { name: '核准理由', exact: true })
  const dialog = page.getByRole('dialog', { name: '维持「电位」原值？' })
  await page.setViewportSize(narrow)
  await edit(page).click()
  await button(form, '核对电位原值').click()
  const prior = form.getByRole('group', { name: '已有依据' })
  await expect(prior).toContainText(pin(1, data.s2))
  await expect(prior).toContainText(pin(2, data.s4))
  await expect(form.getByRole('checkbox')).toHaveCount(1)
  await selected.check()
  await explanation.fill(reason)
  await compareOriginals(form, '−1.40 V')
  await button(form, '核对依据和理由').click()
  await expect(dialog).toContainText(location)
  await expect(dialog).toContainText(reason)
  const url = new URL('/api/v1/review/uphold', page.url()).href
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === url && r.request().method() === 'POST'),
    button(dialog, '确认维持原值').click(),
  ])
  assert.deepEqual(response.request().postDataJSON(), {
    target, fieldVersionId: data.fieldVersionId, evidence: [data.s5], reason,
  })
  assert.equal(response.fromServiceWorker(), false)
  assert.equal(response.status(), 400)
  const { error } = await response.json()
  assert.equal(error.code, 'INVALID_INPUT')
  assert.equal(error.retryable, false)
  const alert = form.getByRole('alert')
  await expect(alert).toBeVisible()
  await expect(alert).toContainText('转述')
  await expect(selected).toBeChecked()
  await expect(explanation).toHaveValue(reason)
  await button(form, '取消核准').click()
  await button(form, '取消字段编辑').click()
  await page.setViewportSize(desktop)

  // Requery both the searchable value and the revision chain after refusal.
  await comparison(page, target, 'disputed')
  const items = await openPlan(page, data, target)
  assert.deepEqual(items.map(row => row.action), ['create', 'edit', 'edit'])
  assert.equal(items[2]!.reason, markReason)
  const { snapshot } = items[2]!
  assert.equal(snapshot.revisionId, target.revisionId)
  assert.equal(snapshot.body, data.body)
  assert.deepEqual(snapshot.sourceRefs, data.sourceRefs)
  return response
}

async function organize(page: Page, data: Scenario) {
  await tab(page, '待整理与拆合').click()
  const source = catalog(page).getByTestId('organize-source-select')
  await source.selectOption(data.s5.sourceId + '@' + data.s5.version)
  await expect(source.locator('option:checked')).toContainText('S5')
  const refresh = catalog(page).getByTestId('organize-refresh-btn')
  await refresh.click()
  await expect(refresh).toBeEnabled()
}

async function linkLog(page: Page, data: Scenario, target: RecordReceipt) {
  await organize(page, data)
  await tab(page, '多项引用').click()
  const panel = catalog(page).getByRole('tabpanel', { name: '多项引用', exact: true })
  const record = panel.locator('input[id$="-ref-target-' + target.recordId + '"]')
  await expect(record).toHaveAccessibleName(/B 组合成试验.*v3/)
  const segment = panel.getByRole('checkbox', { name: /片段 2.*核对原始日志/ })
  await record.check()
  await segment.check()
  const [response] = await Promise.all([observe(page, 'POST', 'record-commands'), button(panel, '建立多项引用').click()])
  assert.deepEqual(response.request().postDataJSON(), {
    action: 'reference', targets: [{ id: target.recordId, baseVersion: target.version }], sourceRefs: [data.s5],
  })
  const { items } = await response.json()
  assert.equal(items.length, 1)
  const linked = next(target, items[0])
  await catalog(page).getByText(/已将原件引用关联至 1 条记录/).first().waitFor()
  await segment.uncheck()
  await record.uncheck()
  return linked
}

async function undo(page: Page, data: Scenario, target: RecordReceipt, writes: string[]) {
  await organize(page, data)
  await page.setViewportSize(narrow)
  await catalog(page).getByTestId('organize-mobile-tablist').getByRole('tab', { name: '整理与操作' }).click()
  const trigger = button(catalog(page), '查看撤销影响：编辑 · ' + upholdReason)
  const dialog = page.getByRole('dialog', { name: '撤销影响预览与确认' })
  const path = 'revisions/' + target.revisionId
  async function preview() {
    const [response] = await Promise.all([observe(page, 'GET', path + '/impact'), trigger.click()])
    const impact = await response.json()
    assert.equal(impact.blocked, null)
    assert.equal(impact.compensationRequired, false)
    assert.deepEqual(impact.targets, [{ id: target.recordId, baseVersion: 5 }])
    assert(impact.preview)
    await expect(dialog.getByLabel('撤销原因（必填）')).toBeVisible()
    return impact.preview
  }
  await preview()
  await button(dialog, '取消').click()
  await expect(dialog).toBeHidden()
  assert.equal(writes.length, 3)
  const token = await preview()
  await dialog.getByLabel('撤销原因（必填）').fill(undoReason)
  const [response] = await Promise.all([observe(page, 'POST', path + '/undo'), button(dialog, '确认撤销').click()])
  assert.deepEqual(response.request().postDataJSON(), { baseVersion: 5, reason: undoReason, preview: token })
  const { items } = await response.json()
  assert.equal(items.length, 1)
  const receipt = next(target, items[0])
  await expect(dialog).toBeHidden()
  await expect(trigger).toHaveCount(0)
  await page.setViewportSize(desktop)
  return receipt
}

async function history(page: Page, data: Scenario, receipts: RecordReceipt[]) {
  const items = await openPlan(page, data, receipts[5]!)
  assert.deepEqual(items.map(row => row.action), ['create', 'edit', 'edit', 'reference', 'edit', 'undo'])
  assert.equal(items[2]!.reason, markReason)
  assert.equal(items[4]!.reason, upholdReason)
  assert.equal(items[5]!.reason, undoReason)
  assert.equal(items[5]!.undoes, receipts[4]!.revisionId)
  const select = detail(page).getByLabel('记录版本')
  await expect(select.locator('option')).toHaveCount(6)
  for (const [index, target] of receipts.entries()) {
    const { snapshot } = items[index]!
    const { recordId, runId, version, revisionId } = snapshot
    assert.deepEqual({ recordId, runId, version, revisionId }, target)
    assert.equal(snapshot.body, data.body)
    assert.deepEqual(snapshot.sourceRefs, version < 4 ? data.sourceRefs : [...data.sourceRefs, data.s5])
    const [read] = await Promise.all([fields(page, recordId, version), select.selectOption(String(version))])
    await checkFields(page, data, target, read)
    if (version < 6) await expect(edit(page)).toHaveCount(0)
    else await expect(edit(page)).toBeEnabled()
  }
}

const args = process.argv.slice(2)
const attributed = args.length === 1 && args[0] === '--attributed'
const retold = attributed || (args.length === 1 && args[0] === '--retold')
if (args.length && !retold) throw new Error('Usage: node tests/core/review-uphold-web.ts [--retold | --attributed]')

await withReviewDesk(async (page, data) => {
  const writes: string[] = []
  const keys = new Set<string>()
  page.on('request', r => {
    const path = new URL(r.url()).pathname
    if (r.method() === 'GET' || !/^\/api\/v1\/(review\/|record-commands$|records\b|revisions\/)/.test(path)) return
    writes.push(r.method() + ' ' + path.slice('/api/v1/'.length))
    const key = r.headers()['idempotency-key']
    if (key) keys.add(key)
  })
  await openPlan(page, data, data.reading)
  const disputed = await decide(page, data, data.reading, 'dispute', writes)
  if (retold) {
    const refusal = await refuseRetelling(page, data, disputed)
    assert.deepEqual(writes, ['POST review/dispute', 'POST review/uphold'])
    assert.equal(keys.size, 2)
    return refusal
  }
  await edit(page).click()
  await expect(editor(page)).toContainText('尚无新来源的准确定位')
  await expect(button(editor(page), '核对电位原值')).toHaveCount(0)
  await compareOriginals(editor(page))
  assert.deepEqual(writes, ['POST review/dispute'])
  await button(editor(page), '取消字段编辑').click()
  await comparison(page, disputed, 'disputed')
  const linked = await linkLog(page, data, disputed)
  await openPlan(page, data, linked)
  const upheld = await decide(page, data, linked, 'uphold', writes)
  await comparison(page, upheld, 'confirmed')
  const reverted = await undo(page, data, upheld, writes)
  await history(page, data, [data.first, data.reading, disputed, linked, upheld, reverted])
  await comparison(page, reverted, 'disputed')
  assert.deepEqual(writes, ['POST review/dispute', 'POST record-commands', 'POST review/uphold',
    'POST revisions/' + upheld.revisionId + '/undo'])
  assert.equal(keys.size, 4)
}, attributed ? 'attributed' : retold)
if (attributed) console.log('PASS C02 AC24 synthetic Web — unmarked S5 pinned to S2 refused, dispute unchanged at version 3')
else console.log(retold
  ? 'PASS C02 AC24 synthetic Web — retold S5 refused, selection and reason kept, dispute unchanged at version 3'
  : 'PASS C02 AC23 synthetic Web — six revisions, independent evidence, precise S5, cancellation, comparison and undo')
