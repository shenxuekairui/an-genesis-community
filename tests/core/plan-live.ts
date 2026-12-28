import assert from 'node:assert/strict'
import { expect, type Locator, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { isExecutePlansReceipt, isExecutePlansRequest, type ExecutePlansRequest } from '../../contracts/execute-plans.ts'
import { recordHistory } from '../../contracts/device-history.ts'
import { bindingDetail, type RecordBindings } from '../../contracts/record-bindings.ts'
import { recordReceipt } from '../../contracts/records.ts'
import { isTemplateVersion, type TemplateVersion } from '../../contracts/template-version.ts'

const button = (parent: Locator, name: string) => parent.getByRole('button', { name, exact: true })
const region = (parent: Page | Locator, name: string) => parent.getByRole('region', { name, exact: true })
const nav = (page: Page) => page.getByRole('navigation', { name: '实验手记', exact: true })
const general = '通用实验记录'
const sample = '样品制备与分装'
const saved = '新计划已保存并核对，未增加执行次数。'

async function install(page: Page, name: string) {
  const manager = region(page, '记录模板')
  await button(region(manager, '内置模板'), '查看内置模板「' + name + '」').click()
  const [result] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/record-templates/starters')),
    button(page.getByRole('dialog', { name: '内置模板预览' }), '安装副本').click(),
  ])
  assert.equal(result.status(), 201)
  const original: unknown = await result.json()
  assert(isTemplateVersion(original) && original.version === 1 && original.content.title === name)
  await expect(manager.getByRole('status')).toHaveText('已安装「' + name + '」，当前为第 1 版。')
  return original
}

async function open(page: Page, count: number) {
  await button(nav(page), '实验计划').click()
  const desk = region(page, '实验计划')
  await expect(button(desk, '刷新列表')).toBeEnabled()
  await expect(region(desk, '历史记录').getByText('实验库执行次数 0', { exact: true })).toBeVisible()
  await expect(region(desk, '历史记录').getByRole('button')).toHaveCount(count)
  return desk
}

function expected(template: TemplateVersion): RecordBindings {
  const fields = template.pins.map(({ fieldVersionId, key }) => {
    const value = key === 'planned_protocol_mode' ? { kind: 'single' as const, raw: '对照验证' }
      : key === 'preparation_route' ? { kind: 'single' as const, raw: '稀释定容' }
        : key === 'target_concentration' ? { kind: 'quantity' as const, raw: '0.00', unit: 'mg/mL' } : undefined
    if (!value) return { fieldVersionId }
    return { fieldVersionId, entry: {
      fieldVersionId, role: 'planned' as const, status: 'confirmed' as const, disputed: false, evidence: [], value,
      ...(key === 'target_concentration' && { reference: '纯溶剂空白基准' }),
    } }
  })
  return { template: { templateId: template.templateId, version: template.version }, fields }
}

// Only observe the UI's own create and read-back. An OK response alone cannot
// establish the selected revision, exact field versions or zero executions.
async function write(desk: Locator, label: string, command: object, bindings: RecordBindings, count: number,
  body: string, relatedIds: string[]) {
  const page = desk.page()
  const [created, history, fields, refreshed] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/records')),
    page.waitForResponse(r => /\/api\/v1\/records\/[\da-f-]+\/revisions$/.test(r.url())),
    page.waitForResponse(r => /\/api\/v1\/records\/[\da-f-]+\/fields\?version=1$/.test(r.url())),
    page.waitForResponse(r => r.url().endsWith('/api/v1/catalog/records?limit=20')),
    button(region(desk, '计划详情'), label).click(),
  ])
  assert.equal(created.status(), 201)
  assert.deepEqual(created.request().postDataJSON(), command)
  const receipt: unknown = await created.json()
  assert(Check(recordReceipt, receipt) && receipt.version === 1 && !receipt.runId)
  const revisions: unknown = await history.json()
  assert(Check(recordHistory, revisions) && revisions.items.length === 1)
  const row = revisions.items[0]!.snapshot
  assert.equal(row.recordId, receipt.recordId)
  assert.equal(row.revisionId, receipt.revisionId)
  assert.equal(row.kind, 'plan')
  assert.equal(row.execution, 'planned')
  assert.equal(row.runId, undefined)
  assert.equal(row.body, body)
  assert.deepEqual(row.relatedIds, relatedIds)
  assert.deepEqual(row.sourceRefs, [])
  assert.deepEqual(row.sections, {})
  assert.deepEqual(row.events, [])
  assert.deepEqual(row.occurred, { precision: 'unknown', localDate: null })
  const data: unknown = await fields.json()
  assert(Check(bindingDetail, data))
  assert.deepEqual(data, { ...receipt, bindings, definitions: data.definitions })
  assert.deepEqual(data.definitions.map(f => f.fieldVersionId), bindings.fields.map(f => f.fieldVersionId))
  const library = await refreshed.json()
  assert.equal(library.distinctRunCount, 0)
  assert.equal(library.totalMatched, count)
  await expect(desk.getByRole('status')).toHaveText(saved)
  await expect(region(desk, '历史记录').getByRole('button')).toHaveCount(count)
  await expect(region(desk, '计划详情')).toContainText('尚未执行 · 来源 0 份')
  return receipt
}

async function create(desk: Locator, template: TemplateVersion, body: string, count: number) {
  await region(desk, '可用模板').getByRole('button').filter({ hasText: template.templateId.slice(-8) }).click()
  const detail = region(desk, '计划详情')
  await detail.getByLabel('计划名称', { exact: true }).fill(body)
  if (template.content.title === general) {
    await detail.getByLabel('方案类型', { exact: true }).selectOption({ label: '对照验证' })
    await expect(detail.getByLabel('实际控制温度')).toHaveCount(0)
    await expect(detail.getByLabel('计划开始时间')).toHaveCount(0)
  } else {
    await detail.getByLabel('制备方法', { exact: true }).selectOption({ label: '稀释定容' })
    const number = detail.getByLabel('目标浓度或配比', { exact: true })
    await number.fill('0 mg/mL')
    await expect(button(detail, '创建计划')).toBeDisabled()
    await number.fill('0.00')
  }
  const bindings = expected(template)
  const result = await write(desk, '创建计划', { record: { kind: 'plan', execution: 'planned', body }, bindings },
    bindings, count, body, [])
  await expect(detail).toContainText(template.content.title + ' · 模板第 1 版')
  await expect(detail).toContainText(template.content.title === general ? '已确认 · 对照验证' : '已确认 · 0.00 mg/mL')
  return result
}

export async function planChecks(first: Page, peer: Page, other: Page) {
  assert.equal(new Set([first.context(), peer.context(), other.context()]).size, 3)
  await first.addInitScript(() => {
    const send = window.fetch.bind(window)
    let dropped = false
    window.fetch = async (input, init) => {
      const response = await send(input, init)
      if (!dropped && response.status === 201 && new URL(response.url).pathname === '/api/v1/batches/execute-plans') {
        dropped = true
        window.fetch = send
        await response.arrayBuffer()
        throw new TypeError('Network interrupted')
      }
      return response
    }
  })
  await first.reload()
  await button(nav(first), '记录模板').click()
  const experiment = await install(first, general)
  const preparation = await install(first, sample)
  const desk = await open(first, 0)
  const untouched = await create(desk, experiment, '合成方案甲', 1)
  const title = '合成制备计划 · 旧样品说明'
  const source = await create(desk, preparation, title, 2)

  // Retire the installed copy before the second session loads any plans.
  await button(nav(first), '记录模板').click()
  const manager = region(first, '记录模板')
  await button(region(manager, '已安装模板'), '查看已安装模板「' + sample + '」').click()
  const dialog = first.getByRole('dialog')
  await button(dialog, '移除模板').click()
  await button(dialog, '确认移除').click()
  await expect(manager.getByRole('status')).toContainText('已移除「' + sample + '」。')

  const second = await open(peer, 2)
  await expect(region(second, '可用模板')).not.toContainText(sample)
  const detail = region(second, '计划详情')
  const [pinned] = await Promise.all([
    peer.waitForResponse(r => r.url().endsWith('/record-templates/' + preparation.templateId + '?version=1')),
    region(second, '历史记录').getByRole('button').filter({ hasText: title }).click(),
  ])
  assert.deepEqual(await pinned.json(), preparation)
  await expect(detail).toContainText('已确认 · 0.00 mg/mL')
  await expect(detail).toContainText('已确认 · 稀释定容')
  await expect(button(detail, '复制为新计划')).toBeDisabled()
  await detail.getByLabel('复制制备方法').selectOption({ label: '只保留字段，值留空' })
  await detail.getByLabel('复制目标浓度或配比').selectOption({ label: '带入计划值' })
  const quantity = expected(preparation).fields.find(slot => slot.entry?.value?.kind === 'quantity')!
  const method = preparation.pins.find(pin => pin.key === 'preparation_route')!
  const command = { copyPlan: { ...source, fields: [
    { fieldVersionId: method.fieldVersionId, includeProposed: false },
    { fieldVersionId: quantity.fieldVersionId, includeProposed: true },
  ] } }
  const bindings = { fields: [{ fieldVersionId: method.fieldVersionId }, quantity] }
  const copy = await write(second, '复制为新计划', command, bindings, 3, '', [source.recordId])
  assert.notEqual(copy.recordId, source.recordId)
  await expect(detail).toContainText('关联记录尾号 ' + source.recordId.slice(-8))
  await expect(detail.getByText('未填写', { exact: true })).toBeVisible()
  await expect(detail).not.toContainText(/旧样品说明|稀释定容/)
  await expect(detail).toContainText('已确认 · 0.00 mg/mL')

  const again = await open(first, 3)
  await region(again, '历史记录').getByRole('button').filter({ hasText: copy.recordId.slice(-8) }).click()
  await expect(region(again, '计划详情')).toContainText('已确认 · 0.00 mg/mL')
  const isolated = await open(other, 0)
  await expect(region(isolated, '历史记录')).toContainText('暂无历史记录。')
  await expect(region(isolated, '可用模板')).toContainText('暂无可用模板')
  console.log('PASS plan creation, retired template pins, selective historical copy, zero runs and account isolation')
  await executeSelectedPlans(again, second, isolated, [source, copy], untouched.recordId,
    new Map([[source.recordId, expected(preparation)], [copy.recordId, bindings]]))
}

// Lose only the browser's first acknowledgement, after the real transaction commits.
async function executeSelectedPlans(desk: Locator, peer: Locator, other: Locator,
  plans: ExecutePlansRequest['plans'], untouched: string, expectedFields: Map<string, RecordBindings>) {
  const page = desk.page()
  const history = region(desk, '历史记录')
  const choose = (id: string) => history.getByRole('checkbox', { name: '选择计划 ' + id, exact: true })
  for (const plan of plans) {
    await expect(choose(plan.recordId)).not.toBeChecked()
    await choose(plan.recordId).check()
  }
  await expect(choose(untouched)).not.toBeChecked()
  const area = region(desk, '计划转执行')
  await button(area, '复核所选计划').click()
  await expect(area).toContainText('0.00 mg/mL')
  const consent = area.getByRole('checkbox', { name: '确认所选计划已实际执行' })
  const commit = button(area, '提交计划执行')
  await expect(consent).not.toBeChecked()
  await expect(commit).toBeDisabled()
  await consent.check()
  const state = area.getByRole('combobox', { name: '执行状态' })
  await state.selectOption('running')
  await expect(consent).not.toBeChecked()
  await state.selectOption('ended')
  await consent.check()
  await expect(commit).toBeEnabled()
  async function post(trigger: Locator) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/batches/execute-plans')),
      trigger.click(),
    ])
    assert.equal(response.status(), 201)
    const request: unknown = response.request().postDataJSON()
    assert(isExecutePlansRequest(request))
    assert.equal(request.state, 'ended')
    assert.equal(request.plans.length, plans.length)
    for (const original of plans) assert.deepEqual(request.plans.find(p => p.recordId === original.recordId), original)
    const receipt: unknown = await response.json()
    assert(isExecutePlansReceipt(receipt, request) && receipt.addedRuns === 2)
    const key = await response.request().headerValue('idempotency-key')
    assert(key)
    return { request, key, receipt }
  }
  const first = await post(commit)
  const retry = button(area, '重试原提交')
  await expect(retry).toBeEnabled()
  await expect(button(desk, '刷新列表')).toBeDisabled()
  await expect(choose(untouched)).toBeDisabled()
  await button(peer, '刷新列表').click()
  await expect(region(peer, '历史记录')).toContainText('实验库执行次数 2')
  assert.deepEqual(await post(retry), first)
  const result = region(desk, '执行回执')
  await expect(result).toContainText('已转执行')
  await expect(history).toContainText('实验库执行次数 2')
  await expect(choose(untouched)).not.toBeChecked()
  for (const row of first.receipt.rows) {
    await expect(choose(row.recordId)).toHaveCount(0)
    for (const id of [row.recordId, row.revisionId, row.runId]) await expect(result).toContainText(id)
    const [revisions, fields] = await peer.page().evaluate(async id => Promise.all(['revisions', 'fields'].map(async part => {
      const response = await fetch('/api/v1/records/' + id + '/' + part, { cache: 'no-store' })
      if (response.status !== 200) throw new Error(part)
      return response.json()
    })), row.recordId)
    assert(Check(recordHistory, revisions) && revisions.items.length === 2)
    const [old, revised] = revisions.items
    assert.equal(old!.snapshot.execution, 'planned')
    assert.deepEqual(revised!.snapshot, { ...old!.snapshot, ...row, execution: 'ended',
      modifiedAt: revised!.snapshot.modifiedAt })
    assert(Check(bindingDetail, fields) && fields.revisionId === row.revisionId)
    assert.deepEqual(fields.bindings, expectedFields.get(row.recordId))
  }
  await button(other, '刷新列表').click()
  await expect(region(other, '历史记录')).toContainText('实验库执行次数 0')
  await expect(region(other, '历史记录')).toContainText('暂无历史记录。')
  console.log('PASS execute plans: two of three, consent reset, lost 201 and exact replay, two runs, unchanged planned fields, isolated account')
}
