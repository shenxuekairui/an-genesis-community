import assert from 'node:assert/strict'
import { expect, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import type { NewBatchWrite } from '../../contracts/batches.ts'
import { isMeasurement, measurementPage, type Measurement } from '../../contracts/measurements.ts'
import { series } from '../scenarios/b/subject-tables.ts'
import { batchInventory, reviewBatch, submitBatch } from './batch-submit-live.ts'

// Use the G15 source cells for all three fresh spaces. Only the visible mapping changes.
const raw = ['编号\t状态', ...series.map(row => row.join('\t'))].join('\n')
const bodies = series.map(([label, state]) => '"编号"："' + label + '"\n"状态"："' + state + '"')
const shared = '电流随时间变化'
const intents = {
  run: { name: '运行', values: bodies.map(body => ({ body })),
    counts: { addedRuns: 3, addedSamples: 0, addedReadings: 0 } },
  sample: { name: '样品', values: series.map(([label, state]) => ({ label, state })),
    counts: { addedRuns: 0, addedSamples: 3, addedReadings: 0 } },
  reading: { name: '读数', values: series.map(([label, status]) => ({ reading: { label, status } })),
    counts: { addedRuns: 1, addedSamples: 0, addedReadings: 3 } },
}
const go = (page: Page, name: string) => page.getByRole('navigation', { name: '实验手记' })
  .getByRole('button', { name, exact: true }).click()
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true })

async function importTable(first: Page, peer: Page, other: Page, kind: keyof typeof intents) {
  const { name, values, counts } = intents[kind]
  const { addedRuns, addedSamples, addedReadings } = counts
  await batchInventory(peer, 0, 0)
  await go(first, '批量预检')
  const workspace = region(first, '批量录入预览')
  await workspace.getByRole('radio', { name: '每行一个' + name, exact: true }).check()
  const table = workspace.getByRole('textbox', { name: '原始表格' })
  await table.fill(raw)
  await expect(region(first, '解析和选行')).toContainText('共 3 行，已选 3 行，解析错误 0 行')
  if (kind === 'run') {
    await workspace.getByRole('button', { name: '按列名和值组成运行正文' }).click()
    await workspace.getByRole('combobox', { name: /^运行正文（/ }).selectOption('合并后的运行正文')
  } else {
    await workspace.getByRole('combobox', { name: new RegExp('^' + name + '名称（') }).selectOption('编号')
    await workspace.getByRole('combobox', { name: new RegExp('^' + name + '状态（') }).selectOption('状态')
  }
  await expect(table).toHaveValue(raw)
  const { request, result: preview } = await reviewBatch(first)
  assert.equal(request.rowKind, kind)
  assert.deepEqual(request.rows.map(row => row.changes), values)
  assert.deepEqual(request.selectedRowIds, request.rows.map(row => row.rowId))
  assert.deepEqual(preview.counts, counts)
  await batchInventory(peer, 0, 0)

  const form = region(first, '批量提交')
  const consent = form.getByRole('checkbox', { name: '确认所选行已实际执行' })
  const write: NewBatchWrite = { request }
  if (kind === 'sample') {
    await expect(consent).toHaveCount(0)
  } else {
    await expect(form.getByRole('button', { name: '提交所选行' })).toBeDisabled()
    if (kind === 'reading') await form.getByLabel('本次运行正文').fill(shared)
    await expect(consent).not.toBeChecked()
    await consent.check()
    write.execution = { state: 'ended', confirmedRowIds: request.selectedRowIds, ...(kind === 'reading' && { body: shared }) }
  }
  const { result } = await submitBatch(first, { write, counts })
  const receipt = region(first, '提交回执')
  await expect(receipt).toContainText('批次 ' + result.batchId +
    ' · 新增运行 ' + addedRuns + '、样品 ' + addedSamples + '、读数 ' + addedReadings)
  for (const [index, { rowId, targetId }] of result.rows.entries()) {
    const row = receipt.getByRole('row').filter({ hasText: rowId })
    await expect(row).toContainText('第 ' + (index + 2) + ' 行')
    await expect(row).toContainText(targetId)
  }
  await batchInventory(other, 0, 0)
  const saved = await batchInventory(peer, addedRuns, addedSamples)
  await go(peer, '运行与测量')
  const list = region(peer, '运行列表')
  await expect(list).toContainText('实验库执行次数 ' + addedRuns)
  await expect(list.getByRole('button')).toHaveCount(addedRuns)
  return { ...saved, list, rows: result.rows }
}

export async function rowIntentRunChecks(first: Page, peer: Page, other: Page) {
  const { rows, list, runs } = await importTable(first, peer, other, 'run')
  for (const [index, { targetId }] of rows.entries()) {
    assert.equal(runs.get(bodies[index]!), targetId)
    const entry = list.getByRole('button').filter({ hasText: series[index]![0] })
    await expect(entry).toContainText(bodies[index]!)
    await entry.click()
    const detail = region(peer, '运行详情')
    await expect(detail).toContainText('运行 ' + targetId)
    await detail.getByRole('button', { name: '测量登记', exact: true }).click()
    await expect(region(peer, '测量历史')).toContainText('暂无测量')
  }
  console.log('AC12 同一三行 TSV · 三次独立运行，各自保留两列原文')
}

export async function rowIntentSampleChecks(first: Page, peer: Page, other: Page) {
  const { rows, byId } = await importTable(first, peer, other, 'sample')
  await go(peer, '样品台账')
  const list = region(peer, '样品列表')
  await expect(list.getByRole('button')).toHaveCount(3)
  for (const [index, { targetId }] of rows.entries()) {
    const [label, state] = series[index]!
    assert.deepEqual(byId.get(targetId), { label, state })
    await expect(list.getByRole('button', { name: '查看 ' + label + ' · ' + targetId, exact: true })).toContainText(state)
  }
  console.log('AC12 同一三行 TSV · 三个独立样品，零次运行')
}

export async function rowIntentReadingChecks(first: Page, peer: Page, other: Page) {
  const { rows, list, runs } = await importTable(first, peer, other, 'reading')
  const runId = runs.get(shared)
  assert(runId)
  const [response] = await Promise.all([
    peer.waitForResponse(r => r.request().method() === 'GET' && r.url().endsWith('/measurements')),
    list.getByRole('button').filter({ hasText: shared }).click(),
  ])
  assert.equal(response.status(), 200)
  const data: unknown = await response.json()
  assert(Check(measurementPage, data) && data.next === null && data.items.length === 3)
  await peer.getByRole('button', { name: '测量登记', exact: true }).click()
  const history = region(peer, '测量历史').getByRole('article')
  await expect(history).toHaveCount(3)
  const statuses = { pending: '待测', failed: '失败', not_detected: '未检出' }
  for (const [index, { targetId }] of rows.entries()) {
    const [label, status] = series[index]!
    const measurement: Measurement | undefined = data.items.find(item => item.measurementId === targetId)
    assert(isMeasurement(measurement) && measurement.record.runId === runId)
    assert.deepEqual(measurement.readings, [{ label, status }])
    const article = history.filter({ hasText: targetId })
    await expect(article).toContainText('运行 ' + runId)
    await expect(article.getByRole('listitem')).toHaveText(label + ' · ' + statuses[status])
  }
  console.log('AC12 同一三行 TSV · 一次运行包含 10、20、30 分钟三条读数，保留各自状态')
}
