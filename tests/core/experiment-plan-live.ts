import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { expect, type Locator, type Page, type Request } from '@playwright/test'
import { sourceReceipt } from '../../contracts/core.ts'
import { recordHistory } from '../../contracts/device-history.ts'
import { bindingDetail } from '../../contracts/record-bindings.ts'
import { recordReceipt } from '../../contracts/records.ts'
import { sampleUse } from '../../contracts/run-samples.ts'
import { isSampleEvent } from '../../contracts/samples.ts'
import { isPinnedSource } from '../../contracts/source-catalog.ts'
import { isTemplateVersion, type TemplateVersion } from '../../contracts/template-version.ts'

const button = (root: Locator | Page, name: string) => root.getByRole('button', { name, exact: true })
const region = (root: Locator | Page, name: string) => root.getByRole('region', { name, exact: true })
const navigate = (page: Page, name: string) =>
  button(page.getByRole('navigation', { name: '实验手记', exact: true }), name).click()
const sample = '样品制备与分装'
const renamed = '合成制备新版'
const body = '合成旧实验 · 原始摘要'
const day = '2026-12-20'
const label = '合成分装七'
const specimen = '合成母样 AC13'
const filename = 'ac13-weighing.txt'
const bytes = Buffer.from('AC13 synthetic aliquot mass 18.20 mg')
const post = (request: Request) => request.method() === 'POST' && request.url().endsWith('/api/v1/records')

async function install(page: Page) {
  await navigate(page, '记录模板')
  const manager = region(page, '记录模板')
  await button(region(manager, '内置模板'), '查看内置模板「' + sample + '」').click()
  const [reply] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/record-templates/starters')),
    button(page.getByRole('dialog'), '安装副本').click(),
  ])
  const original: unknown = await reply.json()
  assert(isTemplateVersion(original) && original.version === 1 && original.content.title === sample)
  await expect(manager.getByRole('status')).toHaveText('已安装「' + sample + '」，当前为第 1 版。')
  return original
}

async function revise(page: Page, original: TemplateVersion) {
  await navigate(page, '记录模板')
  await button(region(page, '记录模板'), '查看已安装模板「' + sample + '」').click()
  await button(page.getByRole('dialog'), '修订模板').click()
  const edit = region(page, '修订记录模板')
  await expect(edit.getByLabel('字段显示名称')).toHaveValue('目标浓度或配比')
  await expect(edit.getByLabel('显示单位')).toHaveValue('mg/mL')
  await edit.getByLabel('模板名称').fill(renamed)
  await edit.getByLabel('显示单位').fill('mg/L')
  await button(edit, '核对修改').click()
  await expect(region(edit, '确认修订')).toContainText('目标浓度或配比（mg/L）')
  const [reply] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/record-templates')),
    button(edit, '确认保存新版').click(),
  ])
  const next: unknown = await reply.json()
  assert(isTemplateVersion(next) && next.templateId === original.templateId && next.version === 2)
  const old = original.pins.find(p => p.key === 'target_concentration')!
  const updated = next.pins.find(p => p.key === old.key)!
  assert.equal(updated.fieldId, old.fieldId)
  assert.notEqual(updated.fieldVersionId, old.fieldVersionId)
  assert.equal(updated.version, 2)
  const definition = next.content.modules.flatMap(group => group.fields).find(field => field.key === old.key)!.definition
  assert.deepEqual(definition.input, { kind: 'quantity', unit: 'mg/L' })
  await expect(region(page, '记录模板').getByRole('status')).toHaveText('已保存「' + renamed + '」第 2 版。')
}

async function open(page: Page, size: number) {
  await navigate(page, '实验计划')
  const desk = region(page, '实验计划')
  await expect(button(desk, '刷新列表')).toBeEnabled()
  await expect(region(desk, '历史记录').getByRole('button')).toHaveCount(size)
  await expect(region(desk, '历史记录')).toContainText('实验库执行次数 ' + (size ? 1 : 0))
  return desk
}

// Observe the same signed-in requests that drive the screen. No test-side
// write, pre-seeded experiment, key injection or alternate read path.
async function save(desk: Locator, action: string, size: number) {
  const page = desk.page()
  const [created, revisions, fields, refresh] = await Promise.all([
    page.waitForResponse(r => post(r.request())),
    page.waitForResponse(r => /\/api\/v1\/records\/[\da-f-]+\/revisions$/.test(r.url())),
    page.waitForResponse(r => /\/api\/v1\/records\/[\da-f-]+\/fields\?version=1$/.test(r.url())),
    page.waitForResponse(r => r.url().endsWith('/api/v1/catalog/records?limit=20')),
    button(region(desk, '计划详情'), action).click(),
  ])
  assert.equal(created.status(), 201)
  const receipt: unknown = await created.json()
  const history: unknown = await revisions.json()
  const detail: unknown = await fields.json()
  assert(Check(recordReceipt, receipt) && receipt.version === 1)
  assert(Check(recordHistory, history) && history.items.length === 1)
  assert(Check(bindingDetail, detail))
  const { recordId, revisionId, version } = receipt
  const row = history.items[0]!.snapshot
  for (const read of [row, detail]) {
    assert.deepEqual([read.recordId, read.revisionId, read.version], [recordId, revisionId, version])
  }
  assert.equal(row.runId, receipt.runId)
  const library = await refresh.json()
  assert.equal(library.distinctRunCount, 1)
  assert.equal(library.totalMatched, size)
  await expect(region(desk, '历史记录').getByRole('button')).toHaveCount(size)
  await expect(region(desk, '历史记录')).toContainText('实验库执行次数 1')
  return { command: created.request().postDataJSON(), row, detail, pointer: { recordId, revisionId, version } }
}

async function register(desk: Locator, original: TemplateVersion) {
  const page = desk.page()
  const detail = region(desk, '计划详情')
  let count = 0
  const observe = (request: Request) => { if (post(request)) count++ }
  page.on('request', observe)
  try {
    await region(desk, '可用模板').getByRole('button').filter({ hasText: sample }).click()
    await button(detail, '登记已完成实验').click()
    await detail.getByLabel('实验摘要').fill(body)
    await detail.getByLabel('制备方法').selectOption({ label: '稀释定容' })
    await detail.getByLabel('制备完成时间').fill(day)
    await detail.getByLabel('目标浓度或配比').fill('1.250')
    await detail.getByLabel('分装标签').fill(label)
    await detail.getByLabel('实测净重').fill('18.20')
    await button(detail, '核对实验登记').click()
    const review = region(detail, '核对已完成实验')
    for (const text of [body, day, label, '1.250 mg/mL', '稀释定容', '18.20 mg', '新增 1 次运行']) {
      await expect(review).toContainText(text)
    }
    const action = '确认登记并新增 1 次运行'
    await expect(button(detail, action)).toBeDisabled()
    await detail.getByRole('checkbox', { name: /本次实验已完成且尚未登记/ }).check()
    assert.equal(count, 0)
    const source = await save(desk, action, 1)
    await expect(desk.getByRole('status')).toHaveText('已完成实验登记并核对，新增 1 次运行。')
    assert.equal(count, 1)
    assert(source.row.runId && source.row.kind === 'experiment' && source.row.execution === 'ended')
    assert.equal(source.row.body, body)
    assert.deepEqual(source.command, { record: { kind: 'experiment', execution: 'ended', confirmExecution: true, body },
      bindings: source.detail.bindings })
    const pins = original.pins
    assert.deepEqual(source.detail.bindings?.template, { templateId: original.templateId, version: 1 })
    assert.deepEqual(source.detail.definitions.map(f => f.fieldVersionId), pins.map(p => p.fieldVersionId))
    const entry = (key: string) => source.detail.bindings!.fields[pins.findIndex(p => p.key === key)]!.entry!
    assert.deepEqual(entry('preparation_route').value, { kind: 'single', raw: '稀释定容' })
    assert.deepEqual(entry('target_concentration').value, { kind: 'quantity', raw: '1.250', unit: 'mg/mL' })
    assert.equal(entry('prepared_at').role, 'actual')
    assert.deepEqual(entry('prepared_at').value, { kind: 'datetime', raw: day })
    assert.equal(entry('aliquot_sheet').role, 'result')
    assert.deepEqual(entry('aliquot_sheet').value, { kind: 'table', rows: [[
      { key: 'aliquot_label', value: { kind: 'text', raw: label } },
      { key: 'net_mass', value: { kind: 'quantity', raw: '18.20', unit: 'mg' } },
    ]] })
    return source
  } finally { page.off('request', observe) }
}

type Experiment = Awaited<ReturnType<typeof register>>

async function bindEvidence(page: Page, source: Experiment) {
  const posted = (path: string) => page.waitForResponse(r =>
    r.request().method() === 'POST' && r.url().endsWith('/api/v1/' + path))
  await navigate(page, '录入')
  await page.locator('[data-capture-action="file"]').click()
  await page.getByTestId('capture-files-input').setInputFiles({ name: filename, mimeType: 'text/plain', buffer: bytes })
  await page.getByText(filename, { exact: true }).first().waitFor()
  await button(page, '保存草稿').click()
  await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  await button(page, '关联已有记录').click()
  const dialog = page.getByRole('dialog', { name: '关联已有记录' })
  await dialog.getByRole('checkbox', { name: new RegExp(body) }).check()
  await button(dialog, '核对已选记录').click()
  const [uploaded, linked] = await Promise.all([
    posted('sources'), posted('record-commands'), button(dialog, '确认关联并同步').click(),
  ])
  assert.equal(uploaded.status(), 201)
  assert.equal(linked.status(), 200)
  const attachment: unknown = await uploaded.json()
  assert(Check(sourceReceipt, attachment) && attachment.version === 1 && attachment.files.length === 1)
  const ref = { sourceId: attachment.sourceId, version: attachment.version }
  assert.deepEqual(linked.request().postDataJSON(), {
    action: 'reference', targets: [{ id: source.pointer.recordId, baseVersion: source.pointer.version }], sourceRefs: [ref],
  })
  const { items } = await linked.json()
  assert(Array.isArray(items) && items.length === 1)
  const revision: unknown = items[0]
  assert(Check(recordReceipt, revision) && revision.recordId === source.row.recordId && revision.version === 2 &&
    revision.revisionId !== source.row.revisionId && revision.runId === source.row.runId)
  await page.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()

  await navigate(page, '样品台账')
  await button(page, '新建样品').click()
  const editor = region(page, '样品编辑')
  await editor.getByLabel('样品名称').fill(specimen)
  await editor.getByLabel('样品状态').fill('待分装')
  const [created] = await Promise.all([posted('sample-events'), button(page, '保存样品').click()])
  assert.equal(created.status(), 201)
  const event: unknown = await created.json()
  assert(isSampleEvent(event) && event.command.action === 'create')
  const state = event.outputs[0]!
  assert(state.label === specimen && state.state === '待分装' && state.version === 1)
  await expect(region(page, '当前样品')).toContainText(state.eventId)
  await navigate(page, '运行与测量')
  await region(page, '运行列表').getByRole('button').filter({ hasText: body }).click()
  const form = region(page, '运行样品')
  await form.getByLabel('选择样品').selectOption(state.sampleId)
  await form.getByLabel('使用方式').selectOption('input')
  const [bound] = await Promise.all([posted('run-samples'), button(form, '确认绑定样品').click()])
  assert.equal(bound.status(), 201)
  const use: unknown = await bound.json()
  assert(Check(sampleUse, use) && use.role === 'input')
  assert.deepEqual(use.sample, { sampleId: state.sampleId, version: 1 })
  assert.deepEqual(use.run, revision)
  await expect(form).toContainText(use.eventId)
  const { recordId, version, revisionId } = revision
  return { pointer: { recordId, version, revisionId }, ref, file: attachment.files[0]!, use, state }
}

async function readExperiment(desk: Locator, original: TemplateVersion, source: Experiment,
  linked: Awaited<ReturnType<typeof bindEvidence>>) {
  const page = desk.page()
  const path = '/api/v1/records/' + source.row.recordId
  const [old, history, fields] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/record-templates/' + original.templateId + '?version=1')),
    page.waitForResponse(r => r.url().endsWith(path + '/revisions')),
    page.waitForResponse(r => r.url().endsWith(path + '/fields?version=2')),
    region(desk, '历史记录').getByRole('button').filter({ hasText: body }).click(),
  ])
  assert.deepEqual(await old.json(), original)
  const revisions: unknown = await history.json()
  assert(Check(recordHistory, revisions) && revisions.items.length === 2)
  assert.deepEqual(revisions.items[0]!.snapshot, source.row)
  const latest = revisions.items[1]!
  assert.equal(latest.action, 'reference')
  assert.deepEqual(latest.snapshot, { ...source.row, ...linked.pointer, sourceRefs: [linked.ref],
    modifiedAt: latest.snapshot.modifiedAt })
  assert.deepEqual(await fields.json(), { ...source.detail, ...linked.pointer })
  await expect(region(desk, '计划详情').getByLabel('记录版本')).toHaveValue('2')
  await expect(region(desk, '计划详情')).toContainText('来源 1 份')
}

export async function experimentPlanChecks(first: Page, peer: Page, other: Page) {
  assert.equal(new Set([first.context(), peer.context(), other.context()]).size, 3)
  const original = await install(first)
  const source = await register(await open(first, 0), original)
  const linked = await bindEvidence(first, source)
  await revise(first, original)

  const second = await open(peer, 1)
  await expect(region(second, '可用模板')).toContainText(renamed)
  const detail = region(second, '计划详情')
  await readExperiment(second, original, source, linked)
  for (const text of ['已完成实验', sample + ' · 模板第 1 版', '制备方案设定的目标质量浓度', '纯溶剂空白基准',
    '1.250 mg/mL', '稀释定容', day, label, '18.20 mg']) await expect(detail).toContainText(text)
  await expect(detail.getByLabel('复制制备完成时间')).toHaveCount(0)
  await expect(detail.getByLabel('复制分装明细表')).toHaveCount(0)
  await expect(button(detail, '复制为新计划')).toBeDisabled()
  await detail.getByLabel('复制目标浓度或配比').selectOption({ label: '带入计划值' })
  const copy = await save(second, '复制为新计划', 2)
  await expect(second.getByRole('status')).toHaveText('新计划已保存并核对，未增加执行次数。')
  const index = original.pins.findIndex(p => p.key === 'target_concentration')
  const quantity = source.detail.bindings!.fields[index]!
  assert.deepEqual(copy.command, { copyPlan: { ...linked.pointer,
    fields: [{ fieldVersionId: quantity.fieldVersionId, includeProposed: true }] } })
  assert.deepEqual(quantity.entry, { fieldVersionId: quantity.fieldVersionId, role: 'planned', status: 'confirmed',
    disputed: false, evidence: [], reference: '纯溶剂空白基准', value: { kind: 'quantity', raw: '1.250', unit: 'mg/mL' } })
  assert.deepEqual(copy.detail.bindings, { fields: [quantity] })
  assert.deepEqual(copy.detail.definitions, [source.detail.definitions[index]])
  assert.notEqual(copy.row.recordId, source.row.recordId)
  assert.equal(copy.row.kind, 'plan')
  assert.equal(copy.row.execution, 'planned')
  assert.equal(copy.row.runId, undefined)
  assert.equal(copy.row.body, '')
  assert.deepEqual(copy.row.relatedIds, [source.row.recordId])
  assert.deepEqual(copy.row.occurred, { localDate: null, precision: 'unknown' })
  assert.deepEqual(copy.row.sourceRefs, [])
  assert.deepEqual(copy.row.events, [])
  assert.deepEqual(copy.row.sections, {})
  await expect(detail).toContainText('尚未执行 · 来源 0 份')
  await expect(detail).toContainText('已确认 · 1.250 mg/mL')
  await expect(detail).toContainText('制备方案设定的目标质量浓度')
  for (const text of [renamed, '1.250 mg/L', '稀释定容', body, day, label, '18.20 mg', specimen, filename,
    linked.state.sampleId, linked.use.eventId, linked.ref.sourceId, linked.file.fileId]) {
    await expect(detail).not.toContainText(text)
  }
  // Unexecuted plans have no run editor. Check the plan's own sample collection, independent of its parent link.
  const uses = await peer.evaluate(async recordId => {
    const reply = await fetch('/api/v1/records/' + recordId + '/samples', { cache: 'no-store' })
    if (reply.status !== 200) throw new Error('Cannot check plan sample uses')
    return reply.json()
  }, copy.row.recordId)
  assert.deepEqual(uses, { items: [], next: null })
  await readExperiment(second, original, source, linked)
  await navigate(peer, '运行与测量')
  const runs = region(peer, '运行列表')
  await expect(runs).toContainText('实验库执行次数 1')
  await expect(runs.getByRole('button')).toHaveCount(1)
  const [saved] = await Promise.all([
    peer.waitForResponse(r => r.url().endsWith('/records/' + source.row.recordId + '/samples')),
    runs.getByRole('button').filter({ hasText: body }).click(),
  ])
  assert.deepEqual(await saved.json(), { items: [{ use: linked.use, state: linked.state }], next: null })
  const snapshot = region(peer, '运行样品').getByRole('article')
  await expect(snapshot).toContainText('输入 · ' + specimen + ' · 第 1 版 · 待分装')
  await expect(snapshot).toContainText('记录第 2 版 · 绑定 ' + linked.use.eventId)
  await navigate(peer, '来源库')
  const [read] = await Promise.all([
    peer.waitForResponse(r => r.url().endsWith('/sources/' + linked.ref.sourceId + '?version=1')),
    region(peer, '来源库').getByRole('button', { name: /ac13-weighing\.txt.*1 份原件/ }).click(),
  ])
  const attachment: unknown = await read.json()
  assert(isPinnedSource(attachment, linked.ref) && attachment.source.kind === 'managed')
  assert.deepEqual(attachment.files, [{ ...linked.file, state: 'verified' }])
  const digest = createHash('sha256').update(bytes).digest('hex')
  assert.equal(attachment.source.files[0]!.sha256, digest)
  await expect(peer.getByRole('dialog', { name: '来源详情' })).toContainText(digest)
  const isolated = await open(other, 0)
  await expect(region(isolated, '历史记录')).toContainText('暂无历史记录。')
  await expect(region(isolated, '可用模板')).toContainText('暂无可用模板')
  console.log('PASS AC13 pinned experiment with sample and attachment, selective copy after template revision, one run')
}
