import assert from 'node:assert/strict'
import { Check } from '@sinclair/typebox/value'
import { expect, type Locator, type Page } from '@playwright/test'
import { isFieldVersion } from '../../contracts/field-definition.ts'
import { bindingDetail } from '../../contracts/record-bindings.ts'
import { recordReceipt } from '../../contracts/records.ts'
import { isBatchPreview, isBatchPreviewRequest, isBatchReceipt, isNewBatchWrite } from '../../contracts/batches.ts'
import { BATCH_PRESET_AC11_TEXT } from '../../web/src/views/batch/batch-state.ts'

const button = (scope: Locator, name: string) => scope.getByRole('button', { name, exact: true })
const region = (scope: Page | Locator, name: string) => scope.getByRole('region', { name, exact: true })
const navigate = (page: Page, name: string) =>
  button(page.getByRole('navigation', { name: '实验手记', exact: true }), name).click()
const sample = '样品制备与分装'
const title = '合成实验 · 字段修订'
const label = '合成观测温度'
const stamp = '2026-12-27T12:05:30.120+08:00'

export async function register(page: Page, concentration?: string) {
  await navigate(page, '记录模板')
  await button(region(page, '内置模板'), '查看内置模板「' + sample + '」').click()
  await button(page.getByRole('dialog'), '安装副本').click()
  await expect(region(page, '记录模板')).toContainText('已安装「' + sample + '」')
  await navigate(page, '实验计划')
  const desk = region(page, '实验计划')
  const detail = region(desk, '计划详情')
  await region(desk, '可用模板').getByRole('button').filter({ hasText: sample }).click()
  await button(detail, '登记已完成实验').click()
  await detail.getByLabel('实验摘要').fill(title)
  if (concentration) await detail.getByLabel('目标浓度或配比', { exact: true }).fill(concentration)
  await detail.getByLabel('分装标签').fill('合成甲')
  await detail.getByLabel('实测净重').fill('0.00')
  await button(detail, '核对实验登记').click()
  await detail.getByRole('checkbox', { name: /本次实验已完成且尚未登记/ }).check()
  const [reply] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/records')),
    button(detail, '确认登记并新增 1 次运行').click(),
  ])
  const receipt: unknown = await reply.json()
  assert(Check(recordReceipt, receipt) && receipt.version === 1 && receipt.runId)
  await expect(desk).toContainText('已完成实验登记并核对')
  return receipt
}

// Only observe product responses. All mutations go through the visible account-bound workbench.
export async function fieldsChecks(first: Page, peer: Page, other: Page) {
  const source = await register(first)
  const desk = region(first, '实验计划')
  await button(desk, '编辑本条记录字段').click()
  const editor = region(desk, '编辑本条记录字段')
  await editor.getByLabel('制备完成时间', { exact: true }).fill(stamp)
  await button(editor, '分装明细表添加一行').click()
  await editor.getByLabel('分装明细表第 2 行分装标签', { exact: true }).fill('合成乙')
  await editor.getByLabel('分装明细表第 2 行实测净重', { exact: true }).fill('0.50')
  await button(editor, '新建自由字段').click()
  const form = editor.getByRole('form', { name: '新建字段定义' })
  await form.getByLabel('字段名称').fill(label)
  await form.getByLabel('含义').fill('本次环境温度')
  await form.getByLabel('对象').fill('合成环境')
  await form.getByLabel('方法').fill('人工记录')
  await form.getByLabel('字段类型').selectOption('quantity')
  await form.getByLabel('固定单位').fill('°C')
  const [created] = await Promise.all([
    first.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/field-definitions')),
    button(form, '保存定义并添加到本条').click(),
  ])
  const definition: unknown = await created.json()
  assert(isFieldVersion(definition) && definition.definition.label === label)
  await editor.getByLabel(label, { exact: true }).fill('−0.20')
  await editor.getByLabel('字段修改原因').fill('补充观测及第二行')
  const path = '/api/v1/records/' + source.recordId
  const [patch, read] = await Promise.all([
    first.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith(path)),
    first.waitForResponse(r => r.url().endsWith(path + '/fields?version=2')),
    button(editor, '保存本条字段').click(),
  ])
  const receipt: unknown = await patch.json()
  const detail: unknown = await read.json()
  assert(Check(recordReceipt, receipt) && receipt.recordId === source.recordId && receipt.version === 2 &&
    receipt.runId === source.runId && receipt.revisionId !== source.revisionId)
  assert(Check(bindingDetail, detail) && detail.revisionId === receipt.revisionId && detail.bindings?.template?.version === 1)
  assert.deepEqual(detail.bindings, patch.request().postDataJSON().bindings)
  assert.deepEqual(detail.definitions.at(-1), definition)
  assert.deepEqual(detail.bindings.fields.at(-1)?.entry?.value, { kind: 'quantity', unit: '°C', raw: '−0.20' })
  await expect(desk).toContainText('字段已保存并核对，第 2 版。')
  await expect(region(desk, '历史记录')).toContainText('实验库执行次数 1')

  await navigate(peer, '实验计划')
  const second = region(peer, '实验计划')
  await region(second, '历史记录').getByRole('button').filter({ hasText: title }).click()
  const saved = region(second, '计划详情')
  for (const text of [stamp, '合成甲', '0.00 mg', '合成乙', '0.50 mg', '−0.20 °C']) await expect(saved).toContainText(text)
  await saved.getByLabel('记录版本').selectOption('1')
  await expect(saved).toContainText('此版本的字段只读')
  await expect(saved).not.toContainText('合成乙')
  await expect(saved).not.toContainText(label)
  await expect(saved).toContainText('合成甲')
  await navigate(other, '实验计划')
  await expect(region(other, '历史记录')).toContainText('暂无历史记录')
  console.log('PASS G11 field edits from template record, precise values, separate rows, pinned revision and account isolation')
  await batchConditions(first, peer, other)
}

async function reviewAndSubmit(page: Page, count: number) {
  const workspace = region(page, '批量录入预览')
  await workspace.getByRole('combobox', { name: /^运行正文（/ }).selectOption('合并后的运行正文')
  await button(workspace, '复核所选行').click()
  const [preview] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/batches/preview')),
    button(workspace, '确认预检').click(),
  ])
  const request: unknown = preview.request().postDataJSON()
  const result: unknown = await preview.json()
  assert(isBatchPreviewRequest(request) && isBatchPreview(result, request) && result.canCommit && request.rowKind === 'run')
  assert.equal(result.counts.addedRuns, count)
  const form = region(workspace, '批量提交')
  const consent = form.getByRole('checkbox', { name: '确认所选行已实际执行' })
  await expect(consent).not.toBeChecked()
  await expect(button(form, '提交所选行')).toBeDisabled()
  await consent.check()
  const [reply] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/batches')),
    button(form, '提交所选行').click(),
  ])
  const write: unknown = reply.request().postDataJSON()
  const receipt: unknown = await reply.json()
  assert(isNewBatchWrite(write) && isBatchReceipt(receipt, write))
  assert.deepEqual(write.request, request)
  assert.deepEqual(receipt.counts, result.counts)
  const operation = await reply.request().headerValue('idempotency-key')
  assert(operation)
  await expect(region(workspace, '提交回执')).toContainText(request.batchId)
  return { request, receipt, operation }
}

// Send the real keyboard shortcut inside the isolated browser. Substitute
// just the clipboard data so no test can read or replace the host clipboard.
// Only the production paste handler may consume the event and change the text.
async function pasteAndScroll(page: Page, original: Locator, grid: Locator) {
  await original.focus()
  await original.press('Control+a')
  await original.evaluate((element, text) => {
    document.addEventListener('keydown', function keyboard(event) {
      if (!event.ctrlKey || event.code !== 'KeyV') return
      event.preventDefault()
      document.removeEventListener('keydown', keyboard, true)
      if (event.target !== element) throw new Error('Expected focus in the batch input')
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', text)
      const paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData })
      if (element.dispatchEvent(paste)) throw new Error('The production paste handler did not accept the table')
    }, true)
  }, BATCH_PRESET_AC11_TEXT.replace(/\r?\n/g, '\r\n'))
  await original.press('Control+v')
  await expect(original).toHaveValue(BATCH_PRESET_AC11_TEXT.replace(/\r\n/g, '\n'))

  const size = page.viewportSize()
  assert(size)
  await page.setViewportSize({ width: 390, height: 600 })
  try {
    await expect(grid).toBeVisible()
    await grid.focus()
    await grid.evaluate(el => el.scrollIntoView({ block: 'center' }))
    const metrics = () => grid.evaluate(el => ({
      left: el.scrollLeft, top: el.scrollTop, pageLeft: window.scrollX, pageTop: window.scrollY,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      horizontal: el.scrollWidth > el.clientWidth, vertical: el.scrollHeight > el.clientHeight,
    }))
    const before = await metrics()
    assert(before.horizontal && before.vertical && before.overflow <= 1)
    await page.keyboard.press('ArrowRight')
    await expect.poll(async () => (await metrics()).left).toBeGreaterThan(before.left)
    await page.keyboard.press('ArrowDown')
    await expect.poll(async () => (await metrics()).top).toBeGreaterThan(before.top)
    const moved = await metrics()
    assert.equal(moved.pageLeft, before.pageLeft)
    assert.equal(moved.pageTop, before.pageTop)
    assert(moved.overflow <= 1)
  } finally {
    await page.setViewportSize(size)
  }
  console.log('PASS G11 keyboard paste with a synthetic clipboard and independent two-axis table scroll at 390px')
}

async function batchConditions(first: Page, peer: Page, other: Page) {
  await navigate(first, '批量预检')
  const workspace = region(first, '批量录入预览')
  const original = workspace.getByRole('textbox', { name: '原始表格' })
  const pick = (n: number) => workspace.getByRole('checkbox', { name: '选择第 ' + n + ' 行', exact: true })
  await workspace.getByRole('radio', { name: '每行一个运行' }).check()
  await pasteAndScroll(first, original, region(workspace, '选行表格'))
  await expect(pick(5)).toBeDisabled()
  await button(workspace, '按列名和值组成运行正文').click()
  const fields = region(workspace, '共同条件与单行例外')
  for (const [header, value] of Object.entries({ 温度: '30 °C', 时长: '4 h', 电位: '−1.20 V', 参比电极: '参照乙', 电解液: '合成溶液' })) {
    await fields.getByLabel('共同值 ' + header, { exact: true }).fill(value)
  }
  await button(fields, '第 6 行 电位 设置例外').click()
  await fields.getByLabel('单行例外值').fill('−1.40 V')
  await button(fields, '第 2 行 备注 设置例外').click()
  await button(fields, '仅此格明确清空').click()
  await button(fields, '应用共同值与例外').click()
  await fields.getByLabel('共同值 电位', { exact: true }).fill('−1.10 V')
  await button(fields, '应用共同值与例外').click()
  await expect(button(fields, '第 6 行 电位 设置例外')).toContainText('−1.40 V')
  await expect(button(fields, '第 2 行 电位 设置例外')).toContainText('−1.10 V')
  await button(fields, '撤销上次应用').click()
  await expect(original).toHaveValue(BATCH_PRESET_AC11_TEXT)
  const group = await reviewAndSubmit(first, 5)
  const ids = group.request.sourceRowIds
  assert(ids && ids.length === 6)
  assert.deepEqual(group.request.selectedRowIds, ids.filter((_, i) => i !== 3))
  assert(!JSON.stringify(group.request).includes('G-04'))
  await button(workspace, '同批补交').click()
  await expect(pick(2)).toBeDisabled()
  await button(workspace, '修正第 5 行').click()
  const dialog = first.getByRole('dialog', { name: '修正第 5 行' })
  await dialog.getByLabel('第 5 行原文').fill(BATCH_PRESET_AC11_TEXT.split('\n')[4] + '\t补齐合成行')
  await button(dialog, '应用修正').click()
  await expect(pick(5)).not.toBeChecked()
  await pick(5).check()
  const tail = await reviewAndSubmit(first, 1)
  assert.equal(tail.request.batchId, group.request.batchId)
  assert.equal(tail.request.afterOperationId, group.operation)
  assert.deepEqual(tail.request.selectedRowIds, [ids[3]])
  assert.equal(new Set([...group.receipt.rows, ...tail.receipt.rows].map(row => row.targetId)).size, 6)
  const history = region(peer, '历史记录')
  await button(region(peer, '实验计划'), '刷新列表').click()
  await expect(history).toContainText('实验库执行次数 7')
  const expected = new Map<string, string>()
  for (const row of [...group.request.rows, ...tail.request.rows]) {
    const number = ids.indexOf(row.rowId) + 1
    assert('body' in row.changes)
    const { body } = row.changes
    const name = 'G-0' + number
    for (const part of [name, '30 °C', '4 h', number === 5 ? '−1.40 V' : '−1.20 V', '参照乙', '合成溶液']) {
      assert(body.includes(part))
    }
    if (number === 1) assert(body.includes('"备注"：（明确清空）') && !body.includes('基线对照'))
    if (number === 2) assert(body.includes('"备注"：（未填写）'))
    if (number === 4) assert(body.includes('补齐合成行'))
    if (number === 5) assert(body.includes('"产率读数"："0"'))
    await expect(history.getByRole('button').filter({ hasText: name })).toHaveCount(1)
    expected.set(name, body)
  }
  // Read complete persisted bodies in the other session. The list only shows shortened titles.
  await peer.getByRole('navigation', { name: '实验手记', exact: true }).getByRole('button', {
    name: /^(记录与日历|实验库)$/,
  }).first().click()
  const catalog = peer.getByTestId('catalog-workspace')
  const body = catalog.getByLabel('自由正文', { exact: true })
  for (const name of ['G-01', 'G-05']) {
    await catalog.getByRole('button', { name: new RegExp('打开详情.*' + name) }).first().click()
    await expect(body).toHaveValue(expected.get(name)!)
    const persisted = await body.inputValue()
    if (name === 'G-01') assert(persisted.includes('"备注"：（明确清空）') && !persisted.includes('基线对照'))
    else assert(persisted.includes('"电位"："−1.40 V"') && persisted.includes('"产率读数"："0"'))
    await button(catalog, '返回上一处').click()
  }
  await button(region(other, '实验计划'), '刷新列表').click()
  await expect(button(region(other, '实验计划'), '刷新列表')).toBeEnabled()
  await expect(region(other, '历史记录')).toContainText('暂无历史记录')
  console.log('PASS G11 six runs, five common values, protected exception, clear, preview undo, partial write and same-batch repair')
}
