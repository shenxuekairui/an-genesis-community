import assert from 'node:assert/strict'
import { expect, type Locator, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../contracts/identity.ts'
import { undoneBatch } from '../../contracts/batch-undo.ts'
import { isBatchPreview, isBatchPreviewRequest, isBatchReceipt, isNewBatchWrite, type BatchPreviewRequest,
  type NewBatchWrite, type BatchReceipt as Receipt } from '../../contracts/batches.ts'
import { isMeasurement, measurementPage } from '../../contracts/measurements.ts'
import { recordDetail } from '../../contracts/records.ts'
import { isSampleState } from '../../contracts/samples.ts'

type Kind = BatchPreviewRequest['rowKind']
export { inventory as batchInventory, reviewGroup as reviewBatch, submit as submitBatch }

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const go = (page: Page, name: string) => button(page.getByRole('navigation', { name: '实验手记' }), name).click()
const table = (page: Page) => page.getByRole('textbox', { name: '原始表格' })
const bodies = ['合成批次运行甲', '合成批次运行乙', '合成批次运行丙']
const samples = ['常温', '冷藏', '密封'].map((state, i) => ({ label: '合成批次样品' + (i + 1), state }))
const shared = '合成批次读数所属运行'
const omitted = '未选对照'
const readings = [
  { label: '电位甲', status: 'quantified', raw: '-1.40', unit: 'mV', timepoint: '10 min' },
  { label: '电位乙', status: 'quantified', raw: '0.00', unit: 'mV', timepoint: '20 min' },
  { label: '电位丙', status: 'pending', timepoint: '30 min' },
]
const plans = {
  run: { name: '运行', columns: ['运行正文'], text: ['正文', ...bodies].join('\n'),
    values: bodies.map(body => ({ body })), counts: [3, 0, 0] },
  sample: { name: '样品', columns: ['样品名称', '样品状态'],
    text: ['名称\t状态', ...samples.map(row => row.label + '\t' + row.state)].join('\n'),
    values: samples, counts: [0, 3, 0] },
  reading: { name: '读数', columns: ['读数名称', '读数状态', '原始数值', '单位', '读数时点'],
    text: ['项目,状态,数值,单位,时点', '电位甲,quantified,-1.40,mV,10 min',
      omitted + ',quantified,99,mV,15 min', '电位乙,quantified,0.00,mV,20 min', '电位丙,pending,,,30 min'].join('\n'),
    values: readings.map(reading => ({ reading })), counts: [1, 0, 3] },
} as const

// Only read persisted data here. All creation and replay actions go through the visible Web controls.
async function inventory(page: Page, count: number, sampleCount: number) {
  const [records, stock] = await page.evaluate(async () => Promise.all(['records', 'samples'].map(async path => {
    const reply = await fetch('/api/v1/' + path + '?limit=10', { cache: 'no-store' })
    if (reply.status !== 200) throw new Error(path + ' ' + reply.status)
    return reply.json()
  })))
  assert.equal(records.nextCursor, null)
  assert.equal(stock.next, null)
  assert.equal(records.distinctRunCount, count)
  assert.equal(records.items.length, count)
  assert.equal(stock.items.length, sampleCount)
  const runs = new Map<string, string>()
  for (const row of records.items) {
    assert(Check(recordDetail, row) && row.kind === 'experiment' && row.execution === 'ended' && row.runId)
    runs.set(row.body, row.runId)
  }
  assert.equal(runs.size, count)
  const byId = new Map<string, { label: string, state: string }>()
  for (const row of stock.items) {
    assert(isSampleState(row) && row.version === 1 && !row.consumed)
    byId.set(row.sampleId, { label: row.label, state: row.state })
  }
  assert.equal(byId.size, sampleCount)
  return { runs, byId }
}

async function preview(page: Page, kind: Kind) {
  const plan = plans[kind]
  await page.getByRole('radio', { name: '每行一个' + plan.name, exact: true }).check()
  await table(page).fill(plan.text)
  if (kind === 'reading') await page.getByRole('checkbox', { name: '选择第 3 行', exact: true }).uncheck()
  await expect(region(page, '解析和选行')).toContainText('已选 3 行')
  for (const [index, name] of plan.columns.entries()) {
    await page.getByRole('combobox', { name: new RegExp('^' + name + '（') }).selectOption({ index: index + 1 })
  }
  await button(page, '复核所选行').click()
  await expect(button(page, '提交所选行')).toHaveCount(0)
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/batches/preview')),
    button(page, '确认预检').click(),
  ])
  assert.equal(response.status(), 200)
  const request: unknown = response.request().postDataJSON()
  const result: unknown = await response.json()
  assert(isBatchPreviewRequest(request) && isBatchPreview(result, request) && result.canCommit)
  assert.equal(request.rowKind, kind)
  assert.deepEqual(request.rows.map(row => row.changes), plan.values)
  assert.deepEqual(request.selectedRowIds, request.rows.map(row => row.rowId))
  const [addedRuns, addedSamples, addedReadings] = plan.counts
  assert.deepEqual(result.counts, { addedRuns, addedSamples, addedReadings })
  await expect(region(page, '所选行复核')).toContainText('送验行预检通过')
  const form = region(page, '批量提交')
  const consent = form.getByRole('checkbox', { name: '确认所选行已实际执行' })
  const submit = button(form, '提交所选行')
  const write: NewBatchWrite = { request }
  if (kind === 'sample') {
    await expect(consent).toHaveCount(0)
  } else {
    await expect(submit).toBeDisabled()
    await expect(consent).not.toBeChecked()
    await expect(form.getByRole('combobox', { name: '运行状态' })).toHaveValue('ended')
    if (kind === 'reading') {
      await expect(consent).toBeDisabled()
      await form.getByLabel('本次运行正文').fill(shared)
      await page.getByRole('radio', { name: '每行一个样品', exact: true }).click()
      const decision = page.getByRole('dialog', { name: '更改每行含义？' })
      await button(decision, '保留运行信息').click()
      await expect(form.getByLabel('本次运行正文')).toHaveValue(shared)
      await expect(consent).not.toBeChecked()
    }
    await consent.check()
    write.execution = { state: 'ended', confirmedRowIds: request.selectedRowIds, ...(kind === 'reading' && { body: shared }) }
  }
  await expect(submit).toBeEnabled()
  return { write, counts: result.counts }
}

async function submit(page: Page, plan: { write: NewBatchWrite, counts: Receipt['counts'] }, retry = false) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/batches')),
    button(page, retry ? '重试原提交' : '提交所选行').click(),
  ])
  assert.equal(response.status(), 201)
  assert.deepEqual(response.request().postDataJSON(), plan.write)
  const key = await response.request().headerValue('idempotency-key')
  assert(key && Check(id, key))
  const result: unknown = await response.json()
  assert(isBatchReceipt(result, plan.write))
  const { batchId, rowKind, selectedRowIds } = plan.write.request
  assert.deepEqual(result.rows.map(row => row.rowId), selectedRowIds)
  const targets = result.rows.map(row => row.targetId)
  assert(targets.every(target => Check(id, target)) && new Set(targets).size === selectedRowIds.length)
  assert.deepEqual(result, { batchId, rowKind, counts: plan.counts, rows: selectedRowIds.map((rowId, i) =>
    ({ rowId, targetId: targets[i] })) })
  return { key, result }
}

async function impact(page: Page, { result, key }: Awaited<ReturnType<typeof submit>>, ordinal: number) {
  const panel = region(page, '撤销影响')
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/batches/undo-preview')),
    button(panel, '查看撤销影响').click(),
  ])
  assert.equal(response.status(), 200)
  assert.equal(await response.request().headerValue('idempotency-key'), null)
  const ref = { batchId: result.batchId, operationId: key }
  assert.deepEqual(response.request().postDataJSON(), ref)
  const { addedRuns: runs, addedSamples: samples, addedReadings: readings } = result.counts
  const expected = { ...ref, ordinal, rowKind: result.rowKind, rows: result.rows,
    counts: { runs, samples, readings }, blockers: [] }
  assert.deepEqual(await response.json(), expected)
  await expect(panel).toContainText('第 ' + ordinal + ' 组 · 仅预览，未撤销')
  await expect(panel).toContainText('本组涉及运行 ' + runs + '、样品 ' + samples + '、读数 ' + readings)
  if (ordinal > 1 && readings) await expect(panel).toContainText('保留共用运行和前组读数')
  return expected
}

async function undoGroup(page: Page, expected: Awaited<ReturnType<typeof impact>>, onLost?: () => Promise<void>) {
  const panel = region(page, '撤销影响')
  const { batchId, operationId, ordinal } = expected
  const success = '已撤销第 ' + ordinal + ' 组'
  const confirm = button(page, '确认整组撤销')
  await expect(confirm).toHaveCount(0)
  await button(panel, '撤销本组').click()
  await expect(confirm).toBeVisible()
  async function send(action: Locator) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/batches/undo')),
      action.click(),
    ])
    assert.equal(response.status(), 201)
    assert.deepEqual(response.request().postDataJSON(), { batchId, operationId, confirmed: true })
    const key = await response.request().headerValue('idempotency-key')
    assert(key && Check(id, key) && key !== operationId && key !== batchId)
    const result: unknown = await response.json()
    assert(Check(undoneBatch, result))
    assert.deepEqual(result, { ...expected, undoOperationId: key })
    return result
  }
  const result = await send(confirm)
  if (onLost) {
    const retry = button(page, '重试原撤销')
    await expect(retry).toBeEnabled()
    await expect(page.getByText(success)).toHaveCount(0)
    await onLost()
    assert.deepEqual(await send(retry), result)
  }
  await expect(page.getByText(success)).toBeVisible()
  return result.undoOperationId
}

async function finish(page: Page, saved: Awaited<ReturnType<typeof submit>>) {
  const { result } = saved
  const panel = region(page, '提交回执')
  await expect(panel.getByRole('heading', { name: '已提交' })).toBeVisible()
  await expect(panel).toContainText(result.batchId)
  const partial = result.rowKind === 'reading'
  const numbers = partial ? [2, 4, 5] : [2, 3, 4]
  for (const [i, row] of result.rows.entries()) {
    await expect(panel).toContainText('第 ' + numbers[i] + ' 行')
    await expect(panel).toContainText(row.rowId)
    await expect(panel).toContainText(row.targetId)
  }
  await impact(page, saved, 1)
  if (partial) return
  await button(page, '开始新表格').click()
  await expect(table(page)).toHaveValue('')
  await expect(panel).toHaveCount(0)
}

async function continueReadings(page: Page, peer: Page, first: Awaited<ReturnType<typeof submit>>,
  request: BatchPreviewRequest, runId: string, readingsUrl: string) {
  const manifest = request.sourceRowIds
  assert(manifest && manifest.length === 4)
  assert.deepEqual([manifest[0], manifest[2], manifest[3]], request.selectedRowIds)
  assert(!JSON.stringify(request).includes(omitted))
  await button(page, '同批补交').click()
  const pick = (n: number) => page.getByRole('checkbox', { name: '选择第 ' + n + ' 行', exact: true })
  for (const n of [2, 4, 5]) await expect(pick(n)).toBeDisabled()
  await expect(pick(3)).not.toBeChecked()
  await expect(button(page, '提交所选行')).toHaveCount(0)
  await button(page, '修正第 3 行').click()
  const dialog = page.getByRole('dialog', { name: '修正第 3 行' })
  const corrected = { label: '对照补录', status: 'quantified', raw: '-0.25', unit: 'mV', timepoint: '15 min' }
  await dialog.getByRole('textbox', { name: '第 3 行原文' }).fill('对照补录,quantified,-0.25,mV,15 min')
  await button(dialog, '应用修正').click()
  await expect(pick(3)).not.toBeChecked()
  await pick(3).check()
  for (const [index, name] of plans.reading.columns.entries()) {
    await page.getByRole('combobox', { name: new RegExp('^' + name + '（') }).selectOption({ index: index + 1 })
  }
  await button(page, '复核所选行').click()
  const [previewResponse] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/batches/preview')),
    button(page, '确认预检').click(),
  ])
  assert.equal(previewResponse.status(), 200)
  const next: unknown = previewResponse.request().postDataJSON()
  const reviewed: unknown = await previewResponse.json()
  assert(isBatchPreviewRequest(next) && isBatchPreview(reviewed, next) && reviewed.canCommit)
  assert.deepEqual(next, {
    batchId: request.batchId, rowKind: 'reading', afterOperationId: first.key,
    rows: [{ rowId: manifest[1], changes: { reading: corrected } }], selectedRowIds: [manifest[1]],
  })
  const counts = { addedRuns: 0, addedSamples: 0, addedReadings: 1 }
  assert.deepEqual(reviewed.counts, counts)
  await expect(region(page, '所选行复核')).toContainText('预计新增运行 0、样品 0、读数 1')
  const form = region(page, '批量提交')
  const consent = form.getByRole('checkbox', { name: '确认所选行已实际执行' })
  await expect(form.getByLabel('本次运行正文')).toHaveValue(shared)
  await expect(form.getByLabel('本次运行正文')).not.toBeEditable()
  await expect(form.getByRole('combobox', { name: '运行状态' })).toBeDisabled()
  await expect(consent).not.toBeChecked()
  await expect(button(form, '提交所选行')).toBeDisabled()
  const measurements = async () => {
    const result: unknown = await peer.evaluate(async url => {
      const response = await fetch(url, { cache: 'no-store' })
      if (response.status !== 200) throw new Error('read failed')
      return response.json()
    }, readingsUrl)
    assert(Check(measurementPage, result) && result.next === null)
    return result.items
  }
  const original = await measurements()
  assert.equal(original.length, 3)
  await consent.check()
  const plan = { counts, write: { request: next, execution: {
    confirmedRowIds: next.selectedRowIds, body: shared, state: 'ended' as const,
  } } }
  const lost = await submit(page, plan)
  assert.notEqual(lost.key, first.key)
  await expect(button(page, '重试原提交')).toBeEnabled()
  const after = await measurements()
  assert.equal(after.length, 4)
  const retry = await submit(page, plan, true)
  assert.deepEqual(retry, lost)
  const panel = region(page, '提交回执')
  await expect(panel).toContainText('第 3 行')
  await expect(panel).toContainText(request.batchId)
  await expect(panel).toContainText(manifest[1]!)
  await expect(button(page, '同批补交')).toHaveCount(0)
  const written = retry.result.rows[0]!
  await expect(panel).toContainText(written.targetId)
  const tail = await impact(page, retry, 2)
  assert.deepEqual(await measurements(), after)
  const added = after.find(row => row.measurementId === written.targetId)
  assert(added && isMeasurement(added) && added.record.runId === runId)
  assert.deepEqual(added.readings, [corrected])
  assert(after.every(item => item.record.runId === runId))
  assert.equal((await inventory(peer, 4, 3)).runs.get(shared), runId)
  const undoTail = await undoGroup(page, tail, async () => {
    // The server already applied the compensation. The submitting page has no receipt yet.
    assert.deepEqual(await measurements(), original)
    assert.equal((await inventory(peer, 4, 3)).runs.get(shared), runId)
  })
  assert.deepEqual(await measurements(), original)
  const runs = region(peer, '运行列表')
  await button(peer, '刷新运行列表').click()
  await expect(runs).toContainText('实验库执行次数 4')
  await runs.getByRole('button').filter({ hasText: shared }).click()
  await button(peer, '测量登记').click()
  const history = region(peer, '测量历史')
  await expect(history.getByRole('article')).toHaveCount(3)
  for (const item of original) await expect(history).toContainText(item.measurementId)
  await expect(history).not.toContainText(written.targetId)
  const undoFirst = await undoGroup(page, await impact(page, first, 1))
  assert.equal(new Set([first.key, retry.key, undoTail, undoFirst]).size, 4)
  const remaining = await inventory(peer, 3, 3)
  assert(!remaining.runs.has(shared))
  await button(peer, '刷新运行列表').click()
  await expect(runs).toContainText('实验库执行次数 3')
  await expect(runs.getByRole('button')).toHaveCount(3)
  await expect(runs).not.toContainText(shared)
  for (const body of bodies) await expect(runs).toContainText(body)
  await button(page, '开始新表格').click()
  await expect(table(page)).toHaveValue('')
  console.log('PASS same batch: corrected original row 3, repeated consent, lost append receipt, replay, four measurements on the same run')
  console.log('PASS reading undo: lost undo receipt replayed once, peer sees three original measurements, then shared run removed')
}

async function correctSkippedRow(page: Page, peer: Page) {
  const firstLabel = '合成已通过'
  const skippedLabel = '合成待修正'
  const source = '名称\t状态\n' + firstLabel + '\t冷藏\n' + skippedLabel
  await page.getByRole('radio', { name: '每行一个样品', exact: true }).check()
  await table(page).fill(source)
  async function writeOne(label: string, state: string) {
    const pick = page.getByRole('checkbox', { name: '选择第 2 行', exact: true })
    await pick.check()
    await expect(region(page, '解析和选行')).toContainText('已选 1 行')
    await page.getByRole('combobox', { name: /^样品名称（/ }).selectOption({ index: 1 })
    await page.getByRole('combobox', { name: /^样品状态（/ }).selectOption({ index: 2 })
    await button(page, '复核所选行').click()
    await button(page, '确认预检').click()
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/batches')),
      button(page, '提交所选行').click(),
    ])
    assert.equal(response.status(), 201)
    const input: unknown = response.request().postDataJSON(), result: unknown = await response.json()
    assert(isNewBatchWrite(input) && isBatchReceipt(result, input))
    assert.deepEqual(input.request.rows.map(row => row.changes), [{ label, state }])
    assert.equal(result.rows.length, 1)
    await expect(region(page, '提交回执')).toContainText(result.rows[0]!.targetId)
    return result
  }
  const first = await writeOne(firstLabel, '冷藏')
  await button(page, '继续编辑未提交行').click()
  await expect(table(page)).toHaveValue('名称\t状态\n' + skippedLabel)
  await table(page).fill('名称\t状态\n' + skippedLabel + '\t常温')
  await expect(page.getByRole('checkbox', { name: '选择第 2 行', exact: true })).not.toBeChecked()
  const second = await writeOne(skippedLabel, '常温')
  assert.notEqual(first.batchId, second.batchId)
  const state = await inventory(peer, 3, 5)
  assert.equal(state.byId.get(first.rows[0]!.targetId)?.label, firstLabel)
  assert.equal(state.byId.get(second.rows[0]!.targetId)?.label, skippedLabel)
  console.log('PASS batch correction: only the skipped sample was carried forward, repaired, rechecked and written')
}

async function reviewGroup(page: Page) {
  await button(page, '复核所选行').click()
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/batches/preview')),
    button(page, '确认预检').click(),
  ])
  assert.equal(response.status(), 200)
  const request: unknown = response.request().postDataJSON()
  const result: unknown = await response.json()
  assert(isBatchPreviewRequest(request) && isBatchPreview(result, request) && result.canCommit)
  return { request, result }
}

async function continueRuns(page: Page, peer: Page) {
  await button(page, '开始新表格').click()
  await page.getByRole('radio', { name: '每行一个运行', exact: true }).check()
  await page.getByRole('combobox', { name: '表格格式' }).selectOption('markdown')
  const prefix = '|正文|\n|---|\n|分组运行甲|\n'
  await table(page).fill(prefix + '\n|分组运行乙|')
  const pick = (n: number) => page.getByRole('checkbox', { name: '选择第 ' + n + ' 行', exact: true })
  await expect(pick(3)).toBeDisabled()
  await pick(2).check()
  async function confirmRun() {
    await page.getByRole('combobox', { name: /^运行正文（/ }).selectOption({ index: 1 })
    const { request, result } = await reviewGroup(page)
    assert.equal(request.rowKind, 'run')
    assert.deepEqual(result.counts, { addedRuns: 1, addedSamples: 0, addedReadings: 0 })
    const consent = region(page, '批量提交').getByRole('checkbox', { name: '确认所选行已实际执行' })
    await expect(consent).not.toBeChecked()
    await expect(button(page, '提交所选行')).toBeDisabled()
    await consent.check()
    const execution = { state: 'ended' as const, confirmedRowIds: request.selectedRowIds }
    return { request, ...await submit(page, { write: { request, execution }, counts: result.counts }) }
  }
  const first = await confirmRun()
  const ids = first.request.sourceRowIds
  assert(ids && ids.length === 2)
  assert.deepEqual(first.request.rows, [{ rowId: ids[0], changes: { body: '分组运行甲' } }])
  const before = await inventory(peer, 4, 8)
  assert.equal(before.runs.get('分组运行甲'), first.result.rows[0]!.targetId)
  await button(page, '同批补交').click()
  await expect(pick(2)).toBeDisabled()
  await button(page, '修正第 3 行').click()
  const edit = page.getByRole('dialog', { name: '修正第 3 行' })
  await expect(edit).toContainText('空白分隔行')
  await expect(edit.getByRole('textbox', { name: '第 3 行原文' })).toHaveValue('|分组运行乙|')
  await button(edit, '应用修正').click()
  await expect(table(page)).toHaveValue(prefix + '|分组运行乙|')
  await expect(pick(3)).not.toBeChecked()
  await pick(3).check()
  const second = await confirmRun()
  assert.equal(second.request.batchId, first.request.batchId)
  assert.equal(second.request.afterOperationId, first.key)
  assert.notEqual(second.key, first.key)
  assert.deepEqual(second.request.rows, [{ rowId: ids[1], changes: { body: '分组运行乙' } }])
  await expect(region(page, '提交回执')).toContainText('第 3 行')
  await expect(button(page, '同批补交')).toHaveCount(0)
  const after = await inventory(peer, 5, 8)
  assert.equal(after.runs.get('分组运行甲'), first.result.rows[0]!.targetId)
  assert.equal(after.runs.get('分组运行乙'), second.result.rows[0]!.targetId)
  await undoGroup(page, await impact(page, second, 2))
  assert.deepEqual(await inventory(peer, 4, 8), before)
  console.log('PASS same batch: repair blank Markdown separator, reconfirm one run per original row, second session sees both')
}

async function continueSamples(page: Page, peer: Page) {
  // Reuse the same page after the independent-batch correction path above.
  await button(page, '开始新表格').click()
  await expect(table(page)).toHaveValue('')
  await page.getByRole('radio', { name: '每行一个样品', exact: true }).check()
  const labels = ['同批 · 甲', '同批 · 乙', '同批 · 丙']
  await table(page).fill('名称\t状态\n同批 · 甲\t常温\n同批 · 乙\n同批 · 丙\t冷藏')
  const pick = (n: number) => page.getByRole('checkbox', { name: '选择第 ' + n + ' 行', exact: true })
  await expect(pick(3)).toBeDisabled()
  await pick(4).uncheck()
  await pick(2).check()
  const viewport = page.viewportSize()!
  const receipts: { key: string, result: Receipt }[] = []
  let manifest: string[] = []
  for (const [i, state] of ['常温', '密封', '冷藏'].entries()) {
    const previous = receipts.at(-1)
    if (previous) {
      if (i === 1) await page.setViewportSize({ width: 390, height: 844 })
      await button(page, '同批补交').click()
      await expect(pick(2)).toBeDisabled()
      await expect(pick(4)).not.toBeChecked()
      if (i === 1) {
        await button(page, '修正第 3 行').click()
        const correction = page.getByRole('dialog', { name: '修正第 3 行' })
        await correction.getByRole('textbox', { name: '第 3 行原文' }).fill('同批 · 乙\t密封')
        await button(correction, '应用修正').click()
        await expect(pick(3)).not.toBeChecked()
      } else {
        await expect(pick(3)).toBeDisabled()
      }
      await button(page, '全选有效行').click()
      await expect(pick(4)).toBeChecked()
      if (i === 1) await pick(4).uncheck()
      await expect(pick(i + 2)).toBeChecked()
    }
    await page.getByRole('combobox', { name: /^样品名称（/ }).selectOption({ index: 1 })
    await page.getByRole('combobox', { name: /^样品状态（/ }).selectOption({ index: 2 })
    const { request, result } = await reviewGroup(page)
    if (!previous) {
      assert(request.sourceRowIds && request.sourceRowIds.length === 3)
      manifest = request.sourceRowIds
      assert(!JSON.stringify(request).includes(labels[1]!))
    } else {
      assert.equal(request.afterOperationId, previous.key)
      assert.equal(request.batchId, previous.result.batchId)
      assert.equal(request.sourceRowIds, undefined)
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    }
    assert.deepEqual(request.rows, [{ rowId: manifest[i], changes: { label: labels[i], state } }])
    assert.deepEqual(result.counts, { addedRuns: 0, addedSamples: 1, addedReadings: 0 })
    const written = await submit(page, { write: { request }, counts: result.counts })
    receipts.push(written)
    await expect(region(page, '提交回执')).toContainText('第 ' + (i + 2) + ' 行')
    await expect(region(page, '提交回执')).toContainText(written.result.rows[0]!.targetId)
    const snapshot = await inventory(peer, 3, 6 + i)
    for (const [j, prior] of receipts.entries()) {
      assert.equal(snapshot.byId.get(prior.result.rows[0]!.targetId)?.label, labels[j])
    }
  }
  assert.equal(new Set(receipts.map(r => r.key)).size, 3)
  await expect(button(page, '同批补交')).toHaveCount(0)
  await page.setViewportSize(viewport)
  console.log('PASS same batch: one sample per group including a missing cell, immutable prior rows, original IDs and 390px layout')
}

export async function batchSubmitChecks(first: Page, peer: Page, other: Page) {
  // Withhold only the first real 201 for each action. Every write still reaches the server.
  await first.addInitScript(() => {
    const send = window.fetch.bind(window)
    let dropInitial = true
    let dropContinuation = true
    let dropUndo = true
    window.fetch = async (input, init) => {
      const reply = await send(input, init)
      if (init?.method !== 'POST' || reply.status !== 201) return reply
      const path = new URL(reply.url).pathname
      if (path === '/api/v1/batches/undo' && dropUndo) {
        dropUndo = false
      } else if (path === '/api/v1/batches') {
        const continuation = typeof init.body === 'string' && !!JSON.parse(init.body).request?.afterOperationId
        if (continuation ? !dropContinuation : !dropInitial) return reply
        if (continuation) dropContinuation = false
        else dropInitial = false
      } else return reply
      if (!dropInitial && !dropContinuation && !dropUndo) window.fetch = send
      await reply.arrayBuffer()
      throw new TypeError('Network interrupted')
    }
  })
  await first.reload()
  await go(first, '批量预检')
  const runPlan = await preview(first, 'run')
  await inventory(peer, 0, 0)
  const lost = await submit(first, runPlan)
  await expect(button(first, '重试原提交')).toBeEnabled()
  await expect(region(first, '提交回执')).toHaveCount(0)
  const before = await inventory(peer, 3, 0)
  lost.result.rows.forEach(({ targetId }, i) => assert.equal(before.runs.get(bodies[i]!), targetId))
  const replay = await submit(first, runPlan, true)
  assert(replay.key === lost.key)
  assert.deepEqual(replay.result, lost.result)
  await finish(first, replay)
  assert.deepEqual(await inventory(peer, 3, 0), before)

  const samplePlan = await preview(first, 'sample')
  const stock = await submit(first, samplePlan)
  await finish(first, stock)
  const persisted = await inventory(peer, 3, 3)
  assert.deepEqual(persisted.runs, before.runs)
  await go(peer, '样品台账')
  const list = region(peer, '样品列表')
  await expect(list.getByRole('button')).toHaveCount(3)
  for (const [i, { targetId }] of stock.result.rows.entries()) {
    const sample = samples[i]!
    assert.deepEqual(persisted.byId.get(targetId), sample)
    await expect(button(list, '查看 ' + sample.label + ' · ' + targetId)).toContainText(sample.state)
  }

  const readingPlan = await preview(first, 'reading')
  const batch = await submit(first, readingPlan)
  assert(new Set([replay.key, stock.key, batch.key]).size === 3)
  assert.equal(new Set([replay, stock, batch].map(({ result }) => result.batchId)).size, 3)
  await finish(first, batch)
  const final = await inventory(peer, 4, 3)
  assert.deepEqual(final.byId, persisted.byId)
  for (const [body, runId] of before.runs) assert.equal(final.runs.get(body), runId)
  const sharedRun = final.runs.get(shared)
  assert(sharedRun)
  await go(peer, '运行与测量')
  const runs = region(peer, '运行列表')
  await expect(runs).toContainText('实验库执行次数 4')
  await expect(runs.getByRole('button')).toHaveCount(4)
  const [response] = await Promise.all([
    peer.waitForResponse(r => r.request().method() === 'GET' && r.url().endsWith('/measurements')),
    runs.getByRole('button').filter({ hasText: shared }).click(),
  ])
  assert.equal(response.status(), 200)
  const data: unknown = await response.json()
  assert(Check(measurementPage, data) && data.next === null && data.items.length === 3)
  await button(peer, '测量登记').click()
  const history = region(peer, '测量历史')
  await expect(history.getByRole('article')).toHaveCount(3)
  for (const [i, { targetId }] of batch.result.rows.entries()) {
    const item: unknown = data.items.find(row => row.measurementId === targetId)
    assert(isMeasurement(item) && item.record.runId === sharedRun)
    assert.deepEqual(item.readings, [readings[i]])
    await expect(history).toContainText(targetId)
  }
  for (const text of ['-1.40', '0.00', '待测', '30 min']) await expect(history).toContainText(text)
  await expect(history).not.toContainText(omitted)

  await continueReadings(first, peer, batch, readingPlan.write.request, sharedRun, response.url())
  await correctSkippedRow(first, peer)
  await continueSamples(first, peer)
  await continueRuns(first, peer)
  await inventory(other, 0, 0)
  await go(other, '运行与测量')
  await expect(region(other, '运行列表')).toContainText('实验库执行次数 0')
  await go(other, '样品台账')
  await expect(region(other, '样品列表')).toContainText('暂无样品')
  console.log('PASS batch submit: three runs after a lost 201 and replay, three samples, one shared run with three selected readings, isolated peer account')
}
