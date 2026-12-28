// node tests/core/workflow-method-handoff-web.ts — isolated test cluster, mounted Web, headless Edge.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { expect, type Locator, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { handoffChoices, handoffPreview, handoffResult, type HandoffResult } from '../../contracts/handoff-export.ts'
import { id } from '../../contracts/identity.ts'
import { isProcessSnapshot } from '../../contracts/process.ts'
import { isWorkflowDetail, workflowReceipt, type WorkflowDetail } from '../../contracts/workflows.ts'
import { inspectHandoffZip } from '../inspect/handoff/index.ts'
import { checkBlind } from './blind-check.ts'
import { digest, withHandoffDesk, type Scenario } from './handoff-web-fixture.ts'
import { expectedHandoff, planOnly, templateText, title, v1, v2 } from './workflow-method-handoff-expected.ts'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (root: Page | Locator, name: string) => root.getByRole('region', { name, exact: true })
const saved = (desk: Locator, title: string) => desk.getByRole('complementary', { name: '已保存的工作流' })
  .getByRole('button').filter({ hasText: new RegExp(title + '$') })

function response(page: Page, path: string, method = 'POST') {
  const url = new URL('/api/v1/' + path, page.url()).href
  return page.waitForResponse(r => r.request().method() === method && r.url() === url)
}

// Observe the actual write and the UI's separate detail and timeline reads.
// The timeline fixes the commit timestamp independently of any handoff reply.
async function workflow(control: Locator, write?: { path: string, patch?: boolean }) {
  const page = control.page()
  const [detail, timeline, receipt] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'GET' &&
      /\/api\/v1\/workflows\/[a-f0-9-]+\?version=\d+$/.test(r.url())),
    page.waitForResponse(r => r.request().method() === 'GET' &&
      /\/api\/v1\/workflows\/[a-f0-9-]+\/process\?version=\d+$/.test(r.url())),
    write && response(page, 'workflows/' + write.path, write.patch ? 'PATCH' : 'POST'),
    control.click(),
  ])
  assert.equal(detail.status(), 200)
  assert.equal(timeline.status(), 200)
  const flow: unknown = await detail.json()
  const snapshot: unknown = await timeline.json()
  assert(isWorkflowDetail(flow) && isProcessSnapshot(snapshot) && snapshot.scope === 'workflow')
  const path = '/api/v1/workflows/' + flow.workflowId
  assert.equal(new URL(detail.url()).pathname + new URL(detail.url()).search, path + '?version=' + flow.version)
  assert.equal(new URL(timeline.url()).pathname + new URL(timeline.url()).search, path + '/process?version=' + flow.version)
  assert.equal(snapshot.version, flow.version)
  assert.equal(snapshot.code, flow.code)
  assert.equal(snapshot.distinctRunCount, 0)
  let acknowledged: unknown
  if (receipt) {
    assert.equal(receipt.status(), write?.patch ? 200 : 201)
    acknowledged = await receipt.json()
    assert.deepEqual(acknowledged, { workflowId: flow.workflowId, version: flow.version })
  }
  return { flow, snapshot, sent: receipt?.request().postDataJSON(), receipt: acknowledged }
}

async function saveMethod(desk: Locator, source: WorkflowDetail, method: typeof v1) {
  await button(desk, method.version === 1 ? '提取方法' : '修订方法模板').click()
  await desk.getByTestId('method-title-input').fill(method.title)
  for (const [i, step] of method.steps.entries()) {
    await desk.getByTestId('method-action-input-step-' + (i + 1)).fill(step.action)
  }
  await desk.getByTestId('method-handwritten-confirm').check()
  await desk.getByTestId('method-preview-md-btn').click()
  const text = desk.getByTestId('method-markdown-output')
  await expect(text).toContainText('版本：v' + method.version)
  if (method.version === 1) assert.equal(await text.textContent(), templateText)
  const [download, { flow, sent }] = await Promise.all([
    desk.page().waitForEvent('download'),
    workflow(desk.getByTestId('method-export-btn'), { path: source.workflowId + '/methods' }),
  ])
  try {
    assert.deepEqual(sent, { version: source.version, snapshot: method, approved: true, experiments: [] })
    assert.deepEqual(flow.method, { kind: 'template', snapshot: method })
    assert.equal(flow.version, method.version)
    assert.equal(download.suggestedFilename(), 'template-v' + method.version + '.md')
    const markdown = await readFile(await download.path(), 'utf8')
    if (method.version === 1) assert.equal(markdown, templateText)
    else for (const step of method.steps) assert(markdown.includes(step.action))
  } finally { await download.delete() }
  await expect(button(desk, '修订方法模板')).toBeEnabled()
  return flow
}

async function downloadMethod(desk: Locator, template: WorkflowDetail) {
  const page = desk.page()
  const [reply, file] = await Promise.all([
    response(page, 'workflows/' + template.workflowId + '/template?version=1', 'GET'),
    page.waitForEvent('download'), button(region(desk, '方法与复用'), '下载方法模板包').click(),
  ])
  try {
    assert.equal(reply.status(), 200)
    assert.deepEqual(await reply.json(), { markdown: templateText })
    assert.equal(file.suggestedFilename(), 'template-v1.zip')
    return await readFile(await file.path())
  } finally { await file.delete() }
}

// Both plans have the same title. Bind the displayed count to the selected
// workflow code and revision, independently of the timeline and library total.
function planRow(desk: Locator, flow: WorkflowDetail) {
  const label = flow.code + ' · 第 ' + flow.version + ' 版'
  return saved(desk, title).filter({ has: desk.page().getByText(label, { exact: true }) })
}

async function displayedRuns(desk: Locator, flow: WorkflowDetail) {
  await expect(planRow(desk, flow)).toHaveAttribute('aria-pressed', 'true')
  const count = desk.getByTestId('workflow-run-count-value')
  await expect(count).toBeVisible()
  await expect(count).toHaveText('0')
  const text = (await count.innerText()).trim()
  assert.equal(text, '0')
  return Number(text)
}

async function startPlan(desk: Locator, template: WorkflowDetail) {
  await expect(region(desk, '方法与复用').locator('pre')).toHaveText(templateText)
  const groups = Number(await desk.getByRole('spinbutton', { name: '新计划组数', exact: true }).inputValue())
  assert.equal(groups, 1)
  const { flow, sent, snapshot, receipt } = await workflow(button(desk, '按此版本新建计划'), {
    path: template.workflowId + '/plans',
  })
  assert(Check(workflowReceipt, receipt))
  assert.deepEqual(sent, { version: 1, groups: 1 })
  assert.equal(flow.version, 1)
  assert.equal(flow.title, title)
  assert.notEqual(flow.workflowId, template.workflowId)
  assert.deepEqual(flow.method, { kind: 'plan', code: template.code, groups: 1, snapshot: v1 })
  assert.deepEqual(flow.steps.map(({ id, ...step }) => step), [
    { order: 1, action: '准备滤纸', state: 'planned', recordRefs: [] },
    { order: 2, action: '检查滤液', state: 'planned', recordRefs: [] },
  ])
  assert.deepEqual(flow.graph, [{ dependsOn: [] }, { dependsOn: [] }])
  assert.deepEqual(snapshot.records, [])
  await expect(region(desk, '方法与复用')).toContainText('固定方法 ' + template.code + ' · 第 1 版 · 1 组')
  return { flow, groups, receipt, runs: await displayedRuns(desk, flow) }
}

async function download(panel: Locator, result: HandoffResult) {
  const page = panel.page()
  const [reply, file] = await Promise.all([
    response(page, 'handoffs/' + result.snapshotId + '/download', 'GET'),
    page.waitForEvent('download'), button(panel, '下载 ZIP').click(),
  ])
  try {
    assert.equal(reply.status(), 200)
    assert.equal(reply.headers()['content-type']?.split(';')[0], 'application/zip')
    assert.equal(file.suggestedFilename(), 'an-genesis-' + result.snapshotId + '.zip')
    const bytes = await readFile(await file.path())
    assert.equal(bytes.length, result.bytes)
    assert.equal(digest(bytes), result.sha256)
    if (!reply.request().isNavigationRequest()) assert(bytes.equals(await reply.body()))
    return bytes
  } finally { await file.delete() }
}

async function handoff(desk: Locator, plan: WorkflowDetail, asOf: string, forbidden: string[]) {
  const page = desk.page()
  const panel = region(desk, '完整交接包')
  const review = region(panel, '交接包预览')
  const target = { workflowId: plan.workflowId, version: 2 }
  const selection = { ...target, methodVersion: 1 }
  const stamp = { code: plan.code, version: 2, asOf }
  const expected = expectedHandoff(plan.code, asOf)
  const [choices] = await Promise.all([response(page, 'handoffs/choices'), button(desk, '完整交接包').click()])
  assert.equal(choices.status(), 200)
  assert.deepEqual(choices.request().postDataJSON(), target)
  const menu: unknown = await choices.json()
  assert(Check(handoffChoices, menu))
  assert.deepEqual(menu.workflow, stamp)
  assert.equal(menu.methodVersion, 1)
  assert.deepEqual(menu.records, [])
  assert.deepEqual(menu.sources, [])
  const method = region(panel, '交接范围').getByRole('checkbox', { name: /^附带空白方法模板 · 第 1 版/ })
  await expect(method).toBeVisible()
  await expect(method).not.toBeChecked()

  async function preview(include: boolean) {
    const [reply] = await Promise.all([response(page, 'handoffs/preview'), button(panel, '预览交接包').click()])
    assert.equal(reply.status(), 200)
    assert.deepEqual(reply.request().postDataJSON(), {
      selection: include ? selection : target, selected: [], includeDocuments: true,
    })
    const operation = reply.headers()['x-handoff-operation']
    assert(Check(id, operation))
    const view: unknown = await reply.json()
    assert(Check(handoffPreview, view))
    assert.deepEqual(view.preview.workflow, stamp)
    assert.deepEqual(view.preview.stepOrders, [1, 2])
    assert.deepEqual(view.preview.items, [])
    assert.deepEqual(view.counts, { records: 0, steps: 2, discussions: 0, distinctRuns: 0, events: 0,
      sources: 0, measurements: 0, analysisVersions: 0 })
    assert.equal(view.methodVersion, include ? 1 : null)
    if (include) assert.deepEqual(view.documents, expected.documents)
    const documents = region(review, '预览包内原文')
    const summary = documents.locator('summary').filter({ hasText: 'template.md' })
    await expect(summary).toContainText(include ? '空白方法模板 · 第 1 版' : '未提供方法模板的说明')
    await summary.click()
    const original = documents.getByRole('group', { name: 'template.md 原文', exact: true })
    await expect(original).toBeVisible()
    const markdown = include ? templateText : '# 方法模板\n\n本次未提供方法模板。\n'
    assert.equal(view.documents?.['template.md'], markdown)
    assert.equal(await original.textContent(), markdown)
    return { operation, view }
  }

  const withheld = await preview(false)
  await button(review, '返回修改范围').click()
  await method.check()
  const { operation, view } = await preview(true)
  assert.notEqual(operation, withheld.operation)
  assert.notEqual(view.snapshotId, withheld.view.snapshotId)
  const [reply] = await Promise.all([response(page, 'handoffs'), button(review, '确认生成交接包').click()])
  assert.equal(reply.status(), 201)
  assert.equal(reply.request().headers()['idempotency-key'], operation)
  assert.deepEqual(reply.request().postDataJSON(), {
    selection, selected: [], preview: view.preview.token, confirmed: true, allowMissing: false,
  })
  const result: unknown = await reply.json()
  assert(Check(handoffResult, result))
  assert.equal(result.snapshotId, view.snapshotId)
  assert.equal(result.generatedAt, view.generatedAt)
  assert.equal(result.missing, 0)
  await expect(panel.getByRole('status').filter({ hasText: '交接包已生成' })).toBeVisible()
  const zip = await download(panel, result)
  // G33 compares workflow.json.method to v1 separately from the plan steps,
  // checks its private markers, pins the five texts and verifies the manifest.
  const audit = inspectHandoffZip(zip, {
    ...expected, forbidden, templateForbidden: [planOnly, plan.code, title],
    snapshotId: result.snapshotId, generatedAt: result.generatedAt,
  })
  assert(audit.ok && audit.fullyVerified, JSON.stringify(audit.issues))
}

await withHandoffDesk(async (page, data: Scenario, _peer, track) => {
  const writes: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (!['POST', 'PATCH'].includes(request.method())) return
    if (path.startsWith('/api/v1/workflows')) {
      const key = request.headers()['idempotency-key']
      if (key) track(key)
      writes.push(request.method() + ' ' + path)
    } else if (path === '/api/v1/handoffs' || path.startsWith('/api/v1/records') || path.startsWith('/api/v1/batches')) {
      writes.push(request.method() + ' ' + path)
    }
  })
  await button(page, '工作流').click()
  const desk = region(page, '工作流')
  const { flow: source, snapshot } = await workflow(saved(desk, data.title))
  assert.equal(source.workflowId, data.target.workflowId)
  assert.equal(source.version, data.target.version)
  assert(snapshot.records.some(r => r.kind === 'discussion') && snapshot.records.some(r => r.body === data.body))
  assert(snapshot.records.some(r => r.evidence.some(e => e.status === 'external')))
  const first = await saveMethod(desk, source, v1)
  assert.notEqual(first.workflowId, source.workflowId)
  const { flow: plan } = await startPlan(desk, first)

  // Change only this plan. Confirming pending tasks does not confirm execution.
  await button(desk, '修订工作流').click()
  await desk.getByLabel('第 1 步行动', { exact: true }).fill(planOnly)
  await desk.getByRole('checkbox', { name: '我已确认行动项' }).check()
  const edited = await workflow(button(desk, '保存修订'), { path: plan.workflowId, patch: true })
  assert.equal(edited.flow.workflowId, plan.workflowId)
  assert.equal(edited.flow.version, 2)
  assert.deepEqual(edited.flow.method, plan.method)
  assert.deepEqual(edited.flow.steps, [{ ...plan.steps[0], action: planOnly }, plan.steps[1]])

  const reopened = await workflow(saved(desk, v1.title))
  assert.deepEqual(reopened.flow, first)
  const latest = await saveMethod(desk, first, v2)
  assert.equal(latest.workflowId, first.workflowId)
  const pinned = await workflow(saved(desk, title))
  assert.deepEqual(pinned.flow, edited.flow)
  assert.equal(pinned.snapshot.asOf, edited.snapshot.asOf)
  await expect(region(desk, '方法与复用')).toContainText('固定方法 ' + first.code + ' · 第 1 版')
  const forbidden = [
    ...data.forbidden, data.action, data.body, data.chosen.toString(), ...data.hashes,
    first.workflowId, plan.workflowId, ...plan.steps.map(s => s.id), ...first.steps.map(s => s.id),
    v2.title, ...v2.steps.map(s => s.action), ...latest.steps.map(s => s.id),
  ]
  await handoff(desk, pinned.flow, pinned.snapshot.asOf, forbidden)

  // Use the signed-in historical template, never a ZIP import or the latest head.
  const head = await workflow(saved(desk, v2.title))
  assert.deepEqual(head.flow, latest)
  const historical = await workflow(button(desk, '上一版'))
  assert.deepEqual(historical.flow, first)
  await expect(button(desk, '下一版')).toBeEnabled()
  const expected = { method: v1, templateMarkdown: templateText, forbidden: [...forbidden, planOnly, plan.code] }
  await checkBlind('method', await downloadMethod(desk, historical.flow), expected)
  const { flow: fresh, receipt, groups, runs: firstRuns } = await startPlan(desk, historical.flow)
  assert.notEqual(fresh.workflowId, plan.workflowId)
  assert.notEqual(fresh.code, plan.code)
  assert(fresh.steps.every(step => !plan.steps.some(old => old.id === step.id)))
  await button(desk.getByRole('complementary', { name: '已保存的工作流' }), '新建工作流').click()
  await expect(desk.getByTestId('workflow-run-count-value')).toHaveCount(0)
  const again = await workflow(planRow(desk, fresh))
  assert.deepEqual(again.flow, fresh)
  assert.deepEqual(again.snapshot.records, [])
  const reopenedRuns = await displayedRuns(desk, again.flow)
  await checkBlind('plan', {
    template: historical.flow, groups, receipt, first: fresh, firstRuns, reopened: again.flow, reopenedRuns,
  }, expected)
  await button(page.getByRole('navigation', { name: '实验手记' }), '运行与测量').click()
  await expect(region(page, '运行列表')).toContainText('实验库执行次数 0')
  assert.deepEqual(writes, [
    'POST /api/v1/workflows/' + source.workflowId + '/methods',
    'POST /api/v1/workflows/' + first.workflowId + '/plans',
    'PATCH /api/v1/workflows/' + plan.workflowId,
    'POST /api/v1/workflows/' + first.workflowId + '/methods',
    'POST /api/v1/handoffs',
    'POST /api/v1/workflows/' + first.workflowId + '/plans',
  ])
})
console.log('PASS AC29 Web — pinned handoff, historical method ZIP and reopened unexecuted plan verified by offline tools')
