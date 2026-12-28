import assert from 'node:assert/strict'
import { expect, type Page } from '@playwright/test'
import { isSampleEvent, isSampleState, type SampleState } from '../../contracts/samples.ts'

const label = '合成样品 · 同名对照'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const field = (page: Page, name: string) => region(page, '样品编辑').getByLabel(name, { exact: true })
const entry = (page: Page, row: SampleState) => button(page, '查看 ' + row.label + ' · ' + row.sampleId)

function response(page: Page, method: string, path: string) {
  return page.waitForResponse(res => {
    const url = new URL(res.url())
    return res.request().method() === method && url.pathname + url.search === '/api/v1/' + path
  })
}

async function save(page: Page, title: string) {
  const [result] = await Promise.all([response(page, 'POST', 'sample-events'), button(page, title).click()])
  assert.equal(result.status(), 201)
  const event = await result.json()
  assert(isSampleEvent(event))
  assert.deepEqual(event.command, result.request().postDataJSON())
  const row = event.outputs[0]!
  await expect(region(page, '当前样品')).toContainText(row.eventId)
  await expect(entry(page, row)).toContainText(row.state)
  return row
}

async function create(page: Page, state: string) {
  await button(page, '新建样品').click()
  await field(page, '样品名称').fill(label)
  await field(page, '样品状态').fill(state)
  const row = await save(page, '保存样品')
  assert.equal(row.label, label)
  assert.equal(row.state, state)
  assert.equal(row.version, 1)
  return row
}

async function change(page: Page, state: string, reason: string) {
  await button(page, '变更样品状态').click()
  await field(page, '样品状态').fill(state)
  await field(page, '变更原因').fill(reason)
}

async function read(page: Page, expected: SampleState, title: string, historical = false) {
  const path = 'samples/' + expected.sampleId + (historical ? '?version=' + expected.version : '')
  const [result, eventResult] = await Promise.all([
    response(page, 'GET', path), response(page, 'GET', 'sample-events/' + expected.eventId),
    button(page, title).click(),
  ])
  assert.equal(result.status(), 200)
  const row = await result.json()
  assert(isSampleState(row))
  assert.deepEqual(row, expected)
  assert.equal(eventResult.status(), 200)
  const event = await eventResult.json()
  assert(isSampleEvent(event))
  assert.equal(event.eventId, expected.eventId)
  assert.deepEqual(event.outputs, [expected])
  const panel = region(page, historical ? '历史版本' : '当前样品')
  for (const value of [expected.eventId, expected.sampleId, expected.state, '第 ' + expected.version + ' 版']) {
    await expect(panel).toContainText(value)
  }
}

// first and peer are separate sessions of one empty member account. other
// belongs to a second empty member account. Only the stale peer POST returns 409.
export async function sampleChecks(first: Page, peer: Page, other: Page) {
  await button(first, '样品台账').click()
  await expect(region(first, '样品列表')).toContainText('暂无样品')
  const initial = await create(first, '室温避光')
  const second = await create(first, '冷藏备用')
  assert.notEqual(initial.sampleId, second.sampleId)
  assert.notEqual(initial.eventId, second.eventId)
  await expect(region(first, '样品列表').getByRole('button')).toHaveCount(2)

  await button(peer, '样品台账').click()
  for (const page of [first, peer]) {
    await entry(page, initial).click()
    await expect(region(page, '当前样品')).toContainText(initial.eventId)
  }
  const stale = '另一设备待核对'
  await change(peer, stale, '同一旧版本的编辑')
  const reason = '合成温度记录已核对'
  await change(first, '低温保存', reason)
  const latest = await save(first, '保存变更')
  assert.equal(latest.sampleId, initial.sampleId)
  assert.equal(latest.version, 2)
  assert.equal(latest.state, '低温保存')
  assert.notEqual(latest.eventId, initial.eventId)
  await expect(region(first, '当前样品')).toContainText(reason)

  const [conflict] = await Promise.all([response(peer, 'POST', 'sample-events'), button(peer, '保存变更').click()])
  assert.equal(conflict.status(), 409)
  assert.equal((await conflict.json()).error.code, 'VERSION_CONFLICT')
  assert.deepEqual(conflict.request().postDataJSON().base, { sampleId: initial.sampleId, version: 1 })
  await expect(region(peer, '样品编辑')).toContainText('样品已有新版本')
  await read(peer, latest, '读取最新版本')
  await expect(field(peer, '样品状态')).toHaveValue(stale)
  await expect(button(peer, '保存变更')).toBeDisabled()
  await button(peer, '放弃编辑').click()
  await button(peer, '确认放弃').click()
  await expect(region(peer, '样品编辑')).toHaveCount(0)

  await read(first, latest, '重新读取当前版本')
  await read(first, initial, '读取历史版本', true)
  await expect(region(first, '当前样品')).toContainText(latest.eventId)
  await entry(first, second).click()
  await expect(region(first, '当前样品')).toContainText(second.eventId)
  await expect(region(first, '历史版本')).toHaveCount(0)
  await button(other, '样品台账').click()
  await expect(region(other, '样品列表')).toContainText('暂无样品')
  await expect(region(other, '样品台账')).not.toContainText(label)

  const ref = ({ sampleId, version }: SampleState) => ({ sampleId, version })
  const open = async (page: Page, row: SampleState) => {
    await entry(page, row).click()
    await expect(entry(page, row)).toHaveAttribute('aria-pressed', 'true')
    await expect(region(page, '当前样品')).toContainText(row.eventId)
  }
  async function submitEvent(action: string) {
    const [result] = await Promise.all([response(first, 'POST', 'sample-events'), button(first, action).click()])
    assert.equal(result.status(), 201)
    const event = await result.json()
    assert(isSampleEvent(event))
    assert.deepEqual(event.command, result.request().postDataJSON())
    const view = region(first, '当前样品')
    await expect(view).toContainText(event.eventId)
    for (const child of event.outputs) {
      await expect(view).toContainText(child.sampleId)
      await expect(entry(first, child)).toContainText(child.state)
    }
    return event
  }
  await open(first, latest)
  await button(first, '分装两份').click()
  const children = [{ label: '合成分装', state: '左管密封' }, { label: '合成分装', state: '右管密封' }]
  for (const [index, prefix] of ['第一份', '第二份'].entries()) {
    await field(first, prefix + '名称').fill(children[index]!.label)
    await field(first, prefix + '状态').fill(children[index]!.state)
  }
  const split = await submitEvent('确认分装')
  assert.deepEqual(split.command, { action: 'split', parent: ref(latest), children })
  const left = split.outputs[0]!, right = split.outputs[1]!
  await read(first, latest, '查看 ' + latest.label + ' · ' + latest.sampleId)
  await open(first, left)
  await button(first, '与另一份合批').click()
  await region(first, '样品编辑').getByRole('combobox', { name: '另一份父样品' }).selectOption(right.sampleId)
  const value = { label: '合成合批', state: '均匀混合' }
  await field(first, '合批样品名称').fill(value.label)
  await field(first, '合批样品状态').fill(value.state)
  const combined = await submitEvent('确认合批')
  assert.deepEqual(combined.command, { action: 'combine', parents: [ref(left), ref(right)], value })
  const merged = combined.outputs[0]!
  assert.equal(new Set([initial, second, left, right, merged].map(row => row.sampleId)).size, 5)

  // A later parent change must not replace the state observed at derivation.
  await read(first, latest, '查看 ' + latest.label + ' · ' + latest.sampleId)
  await change(first, '分装后留存', '合成后续核对')
  const advanced = await save(first, '保存变更')
  assert.equal(advanced.version, 3)
  await open(first, merged)
  await button(peer, '刷新样品列表').click()
  await open(peer, merged)
  const pinned = region(peer, '父样品历史状态')
  async function parent(from: string, expected: SampleState) {
    const [result, source] = await Promise.all([
      response(peer, 'GET', 'samples/' + expected.sampleId + '?version=' + expected.version),
      response(peer, 'GET', 'sample-events/' + expected.eventId),
      region(peer, from).getByRole('button', {
        name: '查看父样品 ' + expected.sampleId + ' · 第 ' + expected.version + ' 版', exact: true,
      }).click(),
    ])
    assert.equal(result.status(), 200)
    assert.deepEqual(await result.json(), expected)
    const event = await source.json()
    assert.equal(source.status(), 200)
    assert(isSampleEvent(event))
    assert.equal(event.eventId, expected.eventId)
    if (event.eventId === split.eventId) assert.deepEqual(event, split)
    await expect(pinned).toContainText(expected.state)
    await expect(pinned).toContainText(expected.eventId)
    await expect(region(peer, '当前样品')).toContainText(merged.eventId)
  }
  await parent('当前样品', right)
  await parent('当前样品', left)
  await parent('父样品历史状态', latest)
  await expect(pinned).not.toContainText(advanced.state)
  for (const sample of [left, right]) {
    await open(peer, sample)
    await expect(entry(peer, sample)).toContainText('第 1 版')
    await expect(entry(peer, sample)).toContainText(sample.state)
  }
  await read(peer, advanced, '查看 ' + advanced.label + ' · ' + advanced.sampleId)

  // Keep this lifecycle separate from the parent and sibling trace below.
  const reserve = await create(first, '合成留样 · 原柜')
  await button(first, '转移样品').click()
  const destination = '合成留样 · 二号柜'
  const transferReason = '合成移库核对'
  await field(first, '转移后的位置或状态').fill(destination)
  await field(first, '转移原因').fill(transferReason)
  await button(first, '核对转移').click()
  const transfer = first.getByRole('dialog', { name: '核对样品转移' })
  for (const text of [reserve.sampleId, reserve.state, destination, transferReason]) await expect(transfer).toContainText(text)
  const moved = await submitEvent('确认转移')
  assert.deepEqual(moved.command, { action: 'transfer', base: ref(reserve),
    value: { label, state: destination }, reason: transferReason })
  const stored = moved.outputs[0]!
  assert.deepEqual(stored, { ...reserve, version: 2, state: destination, eventId: moved.eventId })
  const consumeReason = '合成检测全部用尽'
  const consume = first.getByRole('dialog', { name: '核对样品消耗' })
  const ack = consume.getByRole('checkbox', { name: '我确认这份样品已用尽，登记后不再可用' })
  await button(first, '登记消耗').click()
  await field(first, '消耗原因').fill(consumeReason)
  await button(first, '核对消耗').click()
  for (const text of [stored.sampleId, destination, consumeReason, '第 2 版']) await expect(consume).toContainText(text)
  await expect(ack).not.toBeChecked()
  await expect(button(first, '确认消耗')).toBeDisabled()
  await ack.check()
  await button(first, '取消消耗').click()
  await expect(region(first, '样品编辑').getByRole('textbox', { name: '消耗原因', exact: true })).toHaveValue(consumeReason)
  await button(first, '放弃编辑').click()
  await button(first, '确认放弃').click()
  await read(first, stored, '重新读取当前版本')
  await button(first, '登记消耗').click()
  await field(first, '消耗原因').fill(consumeReason)
  await button(first, '核对消耗').click()
  await expect(ack).not.toBeChecked()
  await expect(button(first, '确认消耗')).toBeDisabled()
  await ack.check()
  const used = await submitEvent('确认消耗')
  assert.deepEqual(used.command, { action: 'consume', base: ref(stored), confirmed: true, reason: consumeReason })
  const consumed = used.outputs[0]!
  assert.deepEqual(consumed, { ...stored, eventId: used.eventId, version: 3, consumed: true })
  await expect(region(first, '当前样品')).toContainText('已消耗')
  await expect(entry(first, consumed)).toContainText('已消耗')
  for (const name of ['转移样品', '登记消耗', '变更样品状态', '分装两份', '与另一份合批']) {
    await expect(button(first, name)).toHaveCount(0)
  }
  await read(first, reserve, '读取历史版本', true)
  await region(first, '历史版本').getByLabel('版本号').fill('2')
  await read(first, stored, '读取历史版本', true)
  await expect(region(first, '历史版本')).toContainText(transferReason)
  await read(first, consumed, '重新读取当前版本')
  await open(first, merged)
  const [empty] = await Promise.all([response(other, 'GET', 'samples'), button(other, '刷新样品列表').click()])
  assert.deepEqual(await empty.json(), { items: [], next: null })
  await expect(region(other, '样品列表')).toContainText('暂无样品')
  console.log('PASS samples: same-name children, combine inputs, historical parent, transfer, cancelled and confirmed consumption, isolated account')
  return { merged, parent: latest, branches: split.outputs }
}
