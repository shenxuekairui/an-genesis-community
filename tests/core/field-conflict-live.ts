import assert from 'node:assert/strict'
import { Check } from '@sinclair/typebox/value'
import { expect, type Locator, type Page } from '@playwright/test'
import { bindingDetail, patchWithBindings, type BindingDetail } from '../../contracts/record-bindings.ts'
import { recordReceipt, type RecordReceipt } from '../../contracts/records.ts'
import { register } from './fields-live.ts'

const parameter = '目标浓度或配比'
const time = '制备完成时间'
const stamp = '2026-12-27T12:05:30.120+08:00'
const initial = '0.00', current = '1.25', local = '2.50'
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const button = (scope: Locator, name: string) => scope.getByRole('button', { name, exact: true })
const desk = (page: Page) => region(page, '实验计划')
const detail = (page: Page) => region(page, '计划详情')
const history = (page: Page) => region(page, '历史记录')
const editor = (page: Page) => region(page, '编辑本条记录字段')
const concentration = (page: Page) => editor(page).getByLabel(parameter, { exact: true })
const enter = (page: Page) => button(page.getByRole('navigation', { name: '实验手记' }), '实验计划').click()

// Observe the product's own account-bound requests. No separate reads or writes.
const observe = (page: Page, method: string, path: string) => page.waitForResponse(response =>
  response.request().method() === method && response.url().endsWith('/api/v1/' + path))

function value(view: BindingDetail, label: string) {
  const fields = view.definitions.filter(f => f.definition.label === label)
  assert.equal(fields.length, 1)
  const slot = view.bindings?.fields.find(f => f.fieldVersionId === fields[0]!.fieldVersionId)
  assert(slot)
  return slot.entry?.value
}

async function readVersion(page: Page, record: RecordReceipt, raw: string, action: () => Promise<unknown>) {
  const { recordId, version, revisionId } = record
  const [read] = await Promise.all([
    observe(page, 'GET', 'records/' + recordId + '/fields?version=' + version),
    action(),
  ])
  assert.equal(read.status(), 200)
  const view: unknown = await read.json()
  assert(Check(bindingDetail, view) && view.recordId === recordId && view.version === version &&
    view.revisionId === revisionId && view.bindings?.template?.version === 1)
  assert.deepEqual(value(view, parameter), { kind: 'quantity', raw, unit: 'mg/mL' })
  assert.deepEqual(value(view, time), version === 1 ? undefined : { kind: 'datetime', raw: stamp })
  const panel = detail(page)
  await expect(panel.getByLabel('记录版本')).toHaveValue(String(version))
  await expect(panel).toContainText(raw + ' mg/mL')
  await expect(panel).toContainText('合成甲')
  if (version === 1) await expect(panel).not.toContainText(stamp)
  else await expect(panel).toContainText(stamp)
  return view
}

async function reopen(page: Page, record: RecordReceipt, raw: string) {
  const list = history(page)
  await expect(list).toContainText('实验库执行次数 1')
  const row = list.locator('button[id="plan-' + record.recordId + '"]')
  await expect(row).toContainText('第 ' + record.version + ' 版')
  return readVersion(page, record, raw, () => row.click())
}

async function edit(page: Page, raw: string, reason: string, before = initial) {
  await button(detail(page), '编辑本条记录字段').click()
  await expect(concentration(page)).toHaveValue(before)
  await concentration(page).fill(raw)
  await editor(page).getByLabel('字段修改原因').fill(reason)
}

async function save(page: Page, base: RecordReceipt, trigger: Locator) {
  const [result] = await Promise.all([observe(page, 'PATCH', 'records/' + base.recordId), trigger.click()])
  assert.equal(result.status(), 200)
  const body: unknown = result.request().postDataJSON()
  assert(Check(patchWithBindings, body) && 'bindings' in body && body.bindings && body.baseVersion === base.version)
  const receipt: unknown = await result.json()
  assert(Check(recordReceipt, receipt) && receipt.recordId === base.recordId && receipt.runId === base.runId &&
    receipt.version === base.version + 1 && receipt.revisionId !== base.revisionId)
  await expect(detail(page).getByLabel('记录版本')).toHaveValue(String(receipt.version))
  await expect(history(page)).toContainText('实验库执行次数 1')
  return { receipt, bindings: body.bindings }
}

export async function fieldConflictChecks(first: Page, peer: Page, other: Page) {
  const base = await register(first, initial)
  await enter(peer)
  const original = await reopen(peer, base, initial)
  const definition = original.definitions.find(f => f.definition.label === parameter)!
  assert.equal(definition.definition.role, 'planned')
  const fieldId = definition.fieldVersionId
  await edit(first, current, '录入另一端核定浓度和制备时间')
  await editor(first).getByLabel(time, { exact: true }).fill(stamp)
  const reason = '核对本机浓度修订'
  await edit(peer, local, reason)

  const remote = await save(first, base, button(editor(first), '保存本条字段'))
  await expect(detail(first)).toContainText(current + ' mg/mL')
  await expect(detail(first)).toContainText(stamp)
  const [refused] = await Promise.all([
    observe(peer, 'PATCH', 'records/' + base.recordId),
    button(editor(peer), '保存本条字段').click(),
  ])
  assert.equal(refused.status(), 409)
  assert.equal((await refused.json()).error.code, 'VERSION_CONFLICT')
  const attempted: unknown = refused.request().postDataJSON()
  assert(Check(patchWithBindings, attempted) && 'bindings' in attempted && attempted.bindings && attempted.baseVersion === 1)
  const mine = attempted.bindings.fields.find(f => f.fieldVersionId === fieldId)
  assert(mine)
  assert.deepEqual(mine.entry?.value, { kind: 'quantity', raw: local, unit: 'mg/mL' })
  await expect(concentration(peer)).toHaveValue(local)
  await expect(editor(peer).getByLabel('字段修改原因')).toHaveValue(reason)
  const compare = button(desk(peer), '对比最新字段')
  const direct = button(editor(peer), '保存本条字段')
  await expect(compare).toBeEnabled()
  await expect(direct).toBeDisabled()
  await compare.click()
  const review = region(peer, '核对字段冲突')
  for (const text of [parameter, initial + ' mg/mL', current + ' mg/mL', local + ' mg/mL']) {
    await expect(review).toContainText(text)
  }
  const keep = review.getByRole('radio', { name: /保留本机/ })
  const accept = review.getByRole('radio', { name: /采用当前/ })
  const confirm = button(review, '确认合并并保存')
  await expect(review.getByRole('radio')).toHaveCount(2)
  await expect(keep).not.toBeChecked()
  await expect(accept).not.toBeChecked()
  await expect(confirm).toBeDisabled()
  // Adopting the server version is a read-only choice. Reversing it
  // restores the original draft, which still has a stale base revision.
  await accept.check()
  await expect(keep).not.toBeChecked()
  await expect(review).toContainText('不新增修订')
  const adopted = await readVersion(peer, remote.receipt, current,
    () => button(review, '确认采用当前版本').click())
  assert.deepEqual(adopted.bindings, remote.bindings)
  assert.deepEqual(adopted.definitions, original.definitions)
  await expect(desk(peer)).toContainText('已采用当前版本，未新增修订，第 2 版。')
  await expect(detail(peer).getByLabel('记录版本').getByRole('option')).toHaveCount(2)
  await expect(button(detail(peer), '撤销本次字段合并')).toHaveCount(0)
  await button(detail(peer), '撤回选择并继续编辑草稿').click()
  await expect(editor(peer)).toContainText('第 1 版')
  await expect(concentration(peer)).toHaveValue(local)
  await expect(editor(peer).getByLabel('字段修改原因')).toHaveValue(reason)
  await expect(compare).toBeEnabled()
  await expect(direct).toBeDisabled()
  const [latest] = await Promise.all([
    observe(peer, 'GET', 'records/' + base.recordId + '/fields?version=2'), compare.click(),
  ])
  assert.equal(latest.status(), 200)
  assert.deepEqual(await latest.json(), adopted)
  for (const text of ['当前第 2 版', initial + ' mg/mL', current + ' mg/mL', local + ' mg/mL', stamp]) {
    await expect(review).toContainText(text)
  }
  await expect(accept).not.toBeChecked()
  await expect(keep).not.toBeChecked()
  await expect(confirm).toBeDisabled()
  await keep.check()
  const merged = await save(peer, remote.receipt, confirm)
  assert.deepEqual(merged.bindings, {
    ...remote.bindings, fields: remote.bindings.fields.map(f => f.fieldVersionId === fieldId ? mine : f),
  })
  await expect(detail(peer)).toContainText(local + ' mg/mL')
  await expect(detail(peer)).toContainText(stamp)
  // The other session must read back the decision while the merging session
  // still has the exact revision available for undo.
  await button(desk(first), '刷新列表').click()
  const choice = await reopen(first, merged.receipt, local)
  assert.deepEqual(choice.bindings, merged.bindings)
  assert.deepEqual(choice.definitions, original.definitions)

  await button(detail(peer), '撤销本次字段合并').click()
  const undo = region(peer, '撤销字段合并')
  const why = '撤销本次浓度选择，保留制备时间'
  await undo.getByLabel('撤销原因').fill(why)
  const [response] = await Promise.all([
    observe(peer, 'POST', 'revisions/' + merged.receipt.revisionId + '/undo'),
    button(undo, '确认撤销字段合并').click(),
  ])
  assert.equal(response.status(), 200)
  const command = response.request().postDataJSON()
  assert.equal(command.baseVersion, 3)
  assert.equal(command.reason, why)
  const result = await response.json()
  assert.equal(result.blocked, null)
  assert.equal(result.compensationRequired, false)
  assert.equal(result.preview, command.preview)
  assert.equal(result.items.length, 1)
  const restored: unknown = result.items[0]
  assert(Check(recordReceipt, restored) && restored.recordId === base.recordId && restored.runId === base.runId &&
    restored.version === 4)
  assert.equal(new Set([base, remote.receipt, merged.receipt, restored].map(r => r.revisionId)).size, 4)
  await expect(desk(peer)).toContainText('字段合并已撤销并核对，第 4 版。')
  await expect(detail(peer)).toContainText(current + ' mg/mL')
  await expect(detail(peer)).toContainText(stamp)

  await button(desk(first), '刷新列表').click()
  const [undone, revisions] = await Promise.all([
    reopen(first, restored, current),
    observe(first, 'GET', 'records/' + base.recordId + '/revisions'),
  ])
  assert.equal(revisions.status(), 200)
  const { items } = await revisions.json()
  assert.equal(items.length, 4)
  assert.equal(items[3].action, 'undo')
  assert.equal(items[3].undoes, merged.receipt.revisionId)
  assert.equal(items[3].reason, why)
  assert.deepEqual(undone.bindings, remote.bindings)
  assert.deepEqual(undone.definitions, original.definitions)
  const select = detail(first).getByLabel('记录版本')
  await expect(select.getByRole('option')).toHaveCount(4)
  for (const [record, raw, expected] of [[base, initial, original.bindings], [remote.receipt, current, remote.bindings],
    [merged.receipt, local, merged.bindings]] as const) {
    const old = await readVersion(first, record, raw, () => select.selectOption(String(record.version)))
    assert.deepEqual(old.bindings, expected)
    assert.deepEqual(old.definitions, original.definitions)
    await expect(detail(first)).toContainText('此版本的字段只读')
    await expect(button(detail(first), '编辑本条记录字段')).toHaveCount(0)
  }
  assert.deepEqual(await readVersion(first, restored, current, () => select.selectOption('4')), undone)
  await enter(other)
  await expect(history(other)).toContainText('暂无历史记录')
  await expect(history(other)).toContainText('实验库执行次数 0')
  await expect(history(other).getByRole('button')).toHaveCount(0)
  console.log('AC05 参数冲突通过 · 手选本机浓度，撤销回到另一端浓度，保留制备时间和四版历史')
  await concurrentMerge(first, peer, restored, fieldId)
}

async function concurrentMerge(first: Page, peer: Page, base: RecordReceipt, fieldId: string) {
  const earlier = '3.75', newer = '4.00', mine = '5.25'
  const reason = '二次核对本机浓度'
  const review = region(peer, '核对字段冲突')
  const keep = review.getByRole('radio', { name: /保留本机/ })
  const confirm = button(review, '确认合并并保存')
  const direct = button(editor(peer), '保存本条字段')
  const compare = button(desk(peer), '对比最新字段')
  async function retry(trigger: Locator, stale: RecordReceipt, latest: RecordReceipt, raw: string) {
    const [failure] = await Promise.all([observe(peer, 'PATCH', 'records/' + base.recordId), trigger.click()])
    assert.equal(failure.status(), 409)
    assert.equal((await failure.json()).error.code, 'VERSION_CONFLICT')
    const attempt: unknown = failure.request().postDataJSON()
    assert(Check(patchWithBindings, attempt) && 'bindings' in attempt && attempt.bindings &&
      attempt.baseVersion === stale.version && attempt.reason === reason)
    const field = attempt.bindings.fields.find(f => f.fieldVersionId === fieldId)
    assert(field)
    assert.deepEqual(field.entry?.value, { kind: 'quantity', raw: mine, unit: 'mg/mL' })
    await expect(review).toHaveCount(0)
    await expect(compare).toBeEnabled()
    await expect(direct).toBeDisabled()
    await expect(concentration(peer)).toHaveValue(mine)
    await expect(editor(peer).getByLabel('字段修改原因')).toHaveValue(reason)
    const [read] = await Promise.all([
      observe(peer, 'GET', 'records/' + base.recordId + '/fields?version=' + latest.version), compare.click(),
    ])
    assert.equal(read.status(), 200)
    const data: unknown = await read.json()
    assert(Check(bindingDetail, data) && data.recordId === base.recordId && data.revisionId === latest.revisionId)
    assert.deepEqual(value(data, parameter), { kind: 'quantity', raw, unit: 'mg/mL' })
    await expect(review).toContainText('当前第 ' + latest.version + ' 版')
    for (const number of [current, raw, mine]) await expect(review).toContainText(number + ' mg/mL')
    await expect(keep).not.toBeChecked()
    await expect(review.getByRole('radio', { name: /采用当前/ })).not.toBeChecked()
    await expect(confirm).toBeDisabled()
    await keep.check()
    return field
  }

  await edit(first, earlier, '首次核定浓度', current)
  await edit(peer, mine, reason, current)
  const preview = await save(first, base, button(editor(first), '保存本条字段'))
  await retry(direct, base, preview.receipt, earlier)
  // Leave the selected v5 preview open while the other session commits v6.
  await edit(first, newer, '复核期间再次核定浓度', earlier)
  const head = await save(first, preview.receipt, button(editor(first), '保存本条字段'))
  await expect(review).toContainText('当前第 5 版')
  await expect(keep).toBeChecked()
  const slot = await retry(confirm, preview.receipt, head.receipt, newer)
  const merged = await save(peer, head.receipt, confirm)
  assert.deepEqual(merged.bindings, {
    ...head.bindings, fields: head.bindings.fields.map(f => f.fieldVersionId === fieldId ? slot : f),
  })
  await expect(detail(peer)).toContainText(mine + ' mg/mL')
  await expect(detail(peer)).toContainText(stamp)
  console.log('AC05 再次冲突通过 · 第 5 版预览失效后重新选择，从第 6 版合并到第 7 版')

  const { edited, before, changed } = await editBody(first, merged.receipt)
  const restored = await compensate(peer, merged.receipt, edited, mine, newer)
  await expect(detail(peer)).toContainText(changed)
  await enter(first)
  const [recovered, revisions] = await Promise.all([
    reopen(first, restored, newer),
    observe(first, 'GET', 'records/' + base.recordId + '/revisions'),
  ])
  assert.deepEqual(recovered.bindings, head.bindings)
  assert.equal(revisions.status(), 200)
  const { items } = await revisions.json()
  assert.equal(items.length, 9)
  assert.equal(items[8].action, 'compensate')
  assert.equal(items[8].undoes, merged.receipt.revisionId)
  assert.equal(items[8].reason, compensationReason)
  const select = detail(first).getByLabel('记录版本')
  await expect(select.getByRole('option')).toHaveCount(9)
  for (const [record, body, raw, bindings] of [
    [merged.receipt, before, mine, merged.bindings],
    [edited, changed, mine, merged.bindings],
    [restored, changed, newer, head.bindings],
  ] as const) {
    const snapshot = items[record.version - 1].snapshot
    assert.equal(snapshot.revisionId, record.revisionId)
    assert.equal(snapshot.runId, base.runId)
    assert.equal(snapshot.body, body)
    const view = await readVersion(first, record, raw, () => select.selectOption(String(record.version)))
    assert.deepEqual(view.bindings, bindings)
    assert.deepEqual(view.definitions, recovered.definitions)
    await expect(detail(first)).toContainText(body + ' · ' + base.recordId.slice(-8))
  }
  console.log('AC05 补偿撤销通过 · 第 9 版恢复第 6 版字段，保留第 8 版正文和同一次运行')
}

async function editBody(page: Page, merged: RecordReceipt) {
  await button(page.getByRole('navigation', { name: '实验手记' }), '记录与日历').click()
  const catalog = page.getByTestId('catalog-workspace')
  const row = catalog.getByTestId('library-record-scroll').locator('[data-record-id="' + merged.recordId + '"]')
  await row.getByRole('button', { name: /^打开详情：/ }).click()
  const body = catalog.getByLabel('自由正文', { exact: true })
  await expect(body).toHaveValue(/合成实验/)
  const before = await body.inputValue()
  const changed = before + ' · 合成补记须保留'
  await body.fill(changed)
  const [written] = await Promise.all([
    observe(page, 'PATCH', 'records/' + merged.recordId), catalog.getByTestId('save-record-btn').click(),
  ])
  assert.equal(written.status(), 200)
  const command = written.request().postDataJSON()
  assert.equal(command.baseVersion, merged.version)
  assert.deepEqual(command.changes, { body: changed })
  assert(!('bindings' in command))
  const edited: unknown = await written.json()
  assert(Check(recordReceipt, edited) && edited.version === 8 && edited.recordId === merged.recordId &&
    edited.runId === merged.runId)
  await expect(catalog.getByTestId('catalog-status-notice')).toContainText('已保存修订 v8')
  await expect(body).toHaveValue(changed)
  return { edited, before, changed }
}

const compensationReason = '只撤销浓度合并，保留另一端补记的正文'
async function compensate(page: Page, merged: RecordReceipt, edited: RecordReceipt, mine: string, newer: string) {
  await button(detail(page), '撤销本次字段合并').click()
  const undo = region(page, '撤销字段合并')
  for (const text of ['仅撤销第 7 版', '当前已到第 8 版。后续正文和其他修改保持不变。', parameter,
    mine + ' mg/mL', newer + ' mg/mL']) await expect(undo).toContainText(text)
  await undo.getByLabel('撤销原因').fill(compensationReason)
  const approve = button(undo, '确认撤销字段合并')
  await expect(approve).toBeDisabled()
  await undo.getByRole('checkbox', { name: /我确认保留引用并生成补偿修订/ }).check()
  const [response] = await Promise.all([
    observe(page, 'POST', 'revisions/' + merged.revisionId + '/undo'), approve.click(),
  ])
  assert.equal(response.status(), 200)
  const command = response.request().postDataJSON()
  assert.equal(command.baseVersion, edited.version)
  assert.equal(command.confirmCompensation, true)
  assert.equal(command.reason, compensationReason)
  const result = await response.json()
  assert.equal(result.blocked, null)
  assert.equal(result.compensationRequired, true)
  assert.equal(result.preview, command.preview)
  assert.equal(result.items.length, 1)
  const restored: unknown = result.items[0]
  assert(Check(recordReceipt, restored) && restored.recordId === merged.recordId && restored.runId === merged.runId &&
    restored.version === 9)
  await expect(desk(page)).toContainText('字段合并已撤销并核对，第 9 版。')
  return restored
}
