import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { expect, type Locator, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { isWorkflowDetail } from '../../contracts/workflows.ts'
import { isExecutePlansReceipt, isExecutePlansRequest } from '../../contracts/execute-plans.ts'
import { isAnalysisEvent } from '../../contracts/analyses.ts'
import { recordReceipt } from '../../contracts/records.ts'
import { checkMethodPackage } from './method-package-check.ts'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (root: Page | Locator, name: string) => root.getByRole('region', { name, exact: true })
const field = (root: Locator, label: string) => root.getByLabel(label, { exact: true })
const go = (page: Page, name: string) => button(page.getByRole('navigation', { name: '实验手记' }), name).click()
const saved = (desk: Locator) => desk.getByRole('complementary', { name: '已保存的工作流' }).getByRole('button')
const runCount = (desk: Locator) => desk.getByTestId('workflow-run-count-value')
const step = (n: number) => '第 ' + n + ' 步'
const depends = (desk: Locator, n: number, on: number) => field(desk, step(n) + '依赖' + step(on))
const openRelations = (desk: Locator, n: number) =>
  region(desk, step(n)).locator('summary').filter({ hasText: '前置与角色' }).click()

// These checks use only signed-in screen actions. Observe the UI's own receipts and subsequent GETs.
async function write(trigger: Locator, path: string, method = 'POST', status = 201) {
  const [reply] = await Promise.all([
    trigger.page().waitForResponse(r => r.request().method() === method && r.url().endsWith('/api/v1/' + path)),
    trigger.click(),
  ])
  assert.equal(reply.status(), status, path)
  return reply
}

async function save(trigger: Locator, path: string, method = 'POST') {
  const [receipt, read] = await Promise.all([
    write(trigger, path, method, method === 'PATCH' ? 200 : 201),
    trigger.page().waitForResponse(r => r.request().method() === 'GET' &&
      /\/api\/v1\/workflows\/[a-f0-9-]+\?version=\d+$/.test(r.url())),
  ])
  const flow: unknown = await read.json()
  assert(isWorkflowDetail(flow))
  assert.deepEqual(await receipt.json(), { workflowId: flow.workflowId, version: flow.version })
  return flow
}

async function open(page: Page) {
  await button(page, '工作流').click()
  const desk = region(page, '工作流')
  await expect(button(desk, '刷新列表')).toBeEnabled()
  return desk
}

async function attempt(desk: Locator, n: number, action: string, aborted = false) {
  await field(desk, step(n) + '行动').fill(action)
  await field(desk, step(n) + '状态').selectOption(aborted ? 'aborted' : 'done')
  if (aborted) await field(desk, step(n) + '原因').fill('合成计算未收敛')
}

async function extract(desk: Locator, title: string, path: string) {
  const page = desk.page()
  await desk.getByTestId('method-title-input').fill(title)
  await desk.getByTestId('method-action-input-step-1').fill('准备输入')
  await expect(desk.getByTestId('method-retained-list')).toBeVisible()
  await expect(desk.getByTestId('method-cleared-list')).toBeVisible()
  const confirm = desk.getByTestId('method-handwritten-confirm')
  if (await confirm.isVisible()) await confirm.check()
  await desk.getByTestId('method-preview-md-btn').click()
  const preview = await desk.getByTestId('method-markdown-output').textContent()
  assert(preview && preview.includes('未执行') && preview.includes('准备输入'))
  assert.doesNotMatch(preview, /E-018|L-18|实测值|38\.5|私人|合成计算|未收敛|重做自|WF-\d+|[a-f0-9-]{36}/i)
  const [download, flow] = await Promise.all([
    page.waitForEvent('download'), save(desk.getByTestId('method-export-btn'), path + '/methods'),
  ])
  assert.equal(flow.method?.kind, 'template')
  assert.equal(download.suggestedFilename(), 'template-v' + flow.version + '.md')
  assert.equal(await readFile(await download.path(), 'utf8'), preview)
  await expect(button(desk, '修订方法模板')).toBeEnabled()
  return { flow, preview }
}

async function downloadPackage(desk: Locator, { flow, preview }: Awaited<ReturnType<typeof extract>>, version = 1) {
  assert(flow.method?.kind === 'template' && flow.version === version)
  const [download] = await Promise.all([
    desk.page().waitForEvent('download'), button(desk, '下载方法模板包').click(),
  ])
  assert.equal(download.suggestedFilename(), 'template-v' + version + '.zip')
  checkMethodPackage(await readFile(await download.path()), flow.method.snapshot, preview, version)
}

async function checkExtractionPreview(desk: Locator) {
  const action = desk.getByTestId('method-action-input-step-1')
  const preview = desk.getByTestId('method-preview-md-btn')
  const warning = desk.getByTestId('method-decoy-alert')
  const page = desk.page()
  let downloads = 0
  const downloaded = () => { downloads++ }
  page.on('download', downloaded)
  try {
    await preview.click()
    await expect(desk.getByTestId('method-markdown-output')).toBeVisible()
    for (const path of ['/mnt/instrument/raw/fid', 'NMR_L18/1/fid', 'NMR_L18/1/acqus']) {
      await action.fill('读取' + path)
      await expect(warning).toContainText('已拦截：检测到私有标识、本机路径或历史编号诱饵')
      await expect(warning).not.toContainText(path)
      await expect(desk.getByTestId('method-markdown-output')).toHaveCount(0)
      for (const id of ['method-preview-md-btn', 'method-export-btn', 'method-create-plan-btn']) {
        await expect(desk.getByTestId(id)).toBeDisabled()
      }
      await action.fill('参比 Ag/AgCl，浓度 mg/L')
      await expect(warning).toHaveCount(0)
    }
    await action.fill('准备输入')
    await expect(warning).toHaveCount(0)
    await expect(preview).toBeEnabled()
    await desk.getByTestId('method-plan-group-count').fill('3')
    await expect(desk).toContainText('共 15 步，各组独立复制依赖，组间无依赖。')
    assert.equal(downloads, 0)
  } finally {
    page.off('download', downloaded)
  }
}

export async function workflowMethodChecks(first: Page, peer: Page, other: Page) {
  const desk = await open(first)
  const title = '合成计算 E-018 L-18'
  await field(desk, '研究问题').fill(title)
  for (let n = 1; n <= 4; n++) {
    await button(desk, '新增步骤').click()
    await attempt(desk, n, '私人步骤 ' + n, n === 4)
    await openRelations(desk, n)
  }
  await field(region(desk, step(1)), '产出角色').fill('实测值 38.5 mV')
  await field(region(desk, step(1)), '输入角色').fill('私人角色甲')
  for (const [n, on] of [[2, 1], [3, 1], [4, 2], [4, 3]] as const) await depends(desk, n, on).check()
  await depends(desk, 1, 4).click()
  await expect(depends(desk, 1, 4)).not.toBeChecked()
  await expect(region(desk, step(1)).getByRole('alert')).toContainText('这条关系会形成循环')
  await expect(button(desk, '移除第 1 步')).toBeDisabled()
  await button(desk, '重做第 4 步').click()
  await expect(field(desk, '第 4 步行动')).toBeDisabled()
  await attempt(desk, 5, '私人重试')
  const original = await save(button(desk, '保存工作流'), 'workflows')
  assert.deepEqual(original.graph?.map(r => r.dependsOn), [[], [1], [1], [2, 3], []])
  assert.equal(original.graph?.[4]?.retryOf, 4)
  const summary = desk.getByTestId('workflow-dag-summary')
  for (const name of ['汇合步骤', '已中止步骤', '返工重试']) await expect(summary).toContainText(name + '：1 步')
  await expect(runCount(desk)).toHaveText('0')

  // Opposite edges are individually valid on v1. A stale v1 may not merge into v2.
  const second = await open(peer)
  await saved(second).filter({ hasText: title }).click()
  await expect(second.getByTestId('workflow-dag-summary')).toContainText('返工重试：1 步')
  for (const [root, n, on] of [[desk, 2, 3], [second, 3, 2]] as const) {
    await button(root, '修订工作流').click()
    await openRelations(root, n)
    await depends(root, n, on).check()
  }
  const path = 'workflows/' + original.workflowId
  const next = await save(button(desk, '保存修订'), path, 'PATCH')
  assert.equal(next.version, 2)
  assert.deepEqual(next.steps[3], original.steps[3])
  assert.deepEqual(next.graph?.[4], original.graph?.[4])
  assert.deepEqual(next.graph?.[2]?.dependsOn, [1])
  await write(button(second, '保存修订'), path, 'PATCH', 409)
  await expect(second.getByRole('alert')).toContainText('已有更新版本')
  await expect(depends(second, 3, 2)).toBeChecked()

  await button(desk, '提取方法').click()
  await checkExtractionPreview(desk)
  const name = '纯计算复核法'
  const v1 = await extract(desk, name, path)
  assert.equal(v1.flow.version, 1)
  assert(v1.flow.graph?.every(r => !r.retryOf && !r.inputs?.length && !r.outputs?.length))
  const templatePath = 'workflows/' + v1.flow.workflowId
  await field(desk, '新计划组数').fill('2')
  await expect(desk).toContainText('共 10 步，各组独立复制依赖，组间无依赖。')
  const plan = await save(button(desk, '按此版本新建计划'), templatePath + '/plans')
  assert.equal(plan.steps.length, 10)
  assert(plan.steps.every(s => s.state === 'planned' && !s.recordRefs.length))
  assert.deepEqual(plan.graph?.[8]?.dependsOn, [7, 8])
  assert.deepEqual(plan.graph?.map(row => row.dependsOn), [
    [], [1, 3], [1], [2, 3], [], [], [6, 8], [6], [7, 8], [],
  ])
  assert.deepEqual(plan.method?.snapshot, v1.flow.method?.snapshot)
  assert.doesNotMatch(JSON.stringify(plan), /38\.5|私人|E-018|L-18|未收敛/)
  const fixed = '固定方法 ' + v1.flow.code + ' · 第 1 版 · 2 组'
  await expect(desk).toContainText(fixed)
  await expect(runCount(desk)).toHaveText('0')

  await saved(desk).filter({ hasText: new RegExp(name + '$') }).click()
  await button(desk, '修订方法模板').click()
  const v2 = await extract(desk, name + '修订', templatePath)
  assert.equal(v2.flow.version, 2)
  assert.equal(v2.flow.workflowId, v1.flow.workflowId)
  await button(desk, '上一版').click()
  await expect(button(desk, '下一版')).toBeEnabled()
  const [old] = await Promise.all([first.waitForEvent('download'), button(desk, '下载仅方法模板').click()])
  assert.equal(await readFile(await old.path(), 'utf8'), v1.preview)
  await downloadPackage(desk, v1)
  await saved(desk).filter({ hasText: name + ' · 新计划' }).click()
  await expect(desk).toContainText(fixed)
  await expect(runCount(desk)).toHaveText('0')
  await expect(await open(other)).toContainText('还没有保存的工作流。')
}

async function reviseAnalysis(page: Page, title: string, runId: string) {
  await go(page, '运行与测量')
  const list = region(page, '运行列表')
  await expect(list).toContainText('实验库执行次数 2')
  await list.getByRole('button').filter({ hasText: title }).click()
  await expect(region(page, '运行详情')).toContainText(title)
  await button(page, '分析版本').click()
  const pane = region(page, '分析与再分析')
  await button(pane, '新建分析').click()
  await pane.getByRole('checkbox', { name: '纳入当前运行' }).check()
  await pane.getByLabel('分析名称').fill('合成收敛复核')
  await pane.getByLabel('分析正文').fill('合成解的首次分析')
  const initial: unknown = await (await write(button(pane, '保存分析'), 'analysis-events')).json()
  assert(isAnalysisEvent(initial) && initial.action === 'revise' && initial.version === 1)
  assert.deepEqual(initial.inputs.runs.map(r => r.runId), [runId])
  await button(pane, '追加修订').click()
  await pane.getByLabel('分析正文').fill('合成解的再次分析')
  const revised: unknown = await (await write(button(pane, '保存新版本'), 'analysis-events')).json()
  assert(isAnalysisEvent(revised) && revised.action === 'revise' && revised.version === 2)
  assert.equal(revised.analysisId, initial.analysisId)
  assert.deepEqual(revised.inputs, initial.inputs)
  await expect(pane).toContainText('最新第 2 版')
  await expect(list).toContainText('实验库执行次数 2')
}

export async function workflowComputationChecks(first: Page, peer: Page, other: Page) {
  const starter = '计算模拟与数值求解'
  const a = '合成求解尝试甲', b = '合成求解尝试乙'
  await go(first, '记录模板')
  await button(region(first, '内置模板'), '查看内置模板「' + starter + '」').click()
  await button(first.getByRole('dialog'), '安装副本').click()
  await expect(region(first, '记录模板')).toContainText('已安装「' + starter + '」')
  await go(first, '实验计划')
  const choose = region(first, '可用模板').getByRole('button').filter({ hasText: starter })
  await choose.click()
  const detail = region(first, '计划详情')
  const history = region(first, '历史记录')
  await field(detail, '计划名称').fill(a)
  await field(detail, '求解器类型').selectOption({ label: '牛顿迭代法' })
  await button(detail, '创建计划').click()
  await expect(region(first, '实验计划')).toContainText('新计划已保存并核对，未增加执行次数。')
  await history.getByRole('checkbox', { name: /选择计划/ }).check()
  const execute = region(first, '计划转执行')
  await button(execute, '复核所选计划').click()
  await execute.getByRole('combobox', { name: '执行状态' }).selectOption('running')
  await execute.getByRole('checkbox', { name: '确认所选计划已实际执行' }).check()
  const response = await write(button(execute, '提交计划执行'), 'batches/execute-plans')
  const request: unknown = response.request().postDataJSON()
  const receipt: unknown = await response.json()
  assert(isExecutePlansRequest(request) && request.state === 'running')
  assert(isExecutePlansReceipt(receipt, request) && receipt.addedRuns === 1)
  const running = receipt.rows[0]!
  await expect(region(first, '执行回执')).toContainText('已转执行')
  await expect(history).toContainText('实验库执行次数 1')
  await button(first, '实验库').click()
  const catalog = first.getByTestId('catalog-workspace')
  await catalog.getByTestId('library-record-scroll').locator('[data-record-id]').filter({ hasText: a })
    .getByRole('button', { name: /^打开详情：/ }).click()
  const state = field(catalog, '执行状态')
  await expect(state).toHaveValue('running')
  await state.selectOption('aborted')
  const stopped: unknown = await (await write(button(catalog, '保存修改'), 'records/' + running.recordId, 'PATCH', 200)).json()
  assert(Check(recordReceipt, stopped) && stopped.runId === running.runId && stopped.version === running.version + 1)
  await expect(catalog).toContainText('与当前版本一致')
  await expect(state).toHaveValue('aborted')

  await go(first, '实验计划')
  await choose.click()
  await button(detail, '登记已完成实验').click()
  await field(detail, '实验摘要').fill(b)
  await field(detail, '求解器类型').selectOption({ label: '共轭梯度法' })
  await button(detail, '核对实验登记').click()
  await detail.getByRole('checkbox', { name: /本次实验已完成且尚未登记/ }).check()
  const completed: unknown = await (await write(button(detail, '确认登记并新增 1 次运行'), 'records')).json()
  assert(Check(recordReceipt, completed) && completed.runId && completed.runId !== running.runId)
  await expect(history).toContainText('实验库执行次数 2')
  await reviseAnalysis(first, b, completed.runId)
  const desk = await open(first)
  const title = '数值求解与独立重试'
  await field(desk, '研究问题').fill(title)
  await button(desk, '新增步骤').click()
  await attempt(desk, 1, a, true)
  await field(desk, step(1) + '添加依据').selectOption(stopped.recordId)
  await button(desk, '重做第 1 步').click()
  await attempt(desk, 2, b)
  await field(desk, step(2) + '添加依据').selectOption(completed.recordId)
  const flow = await save(button(desk, '保存工作流'), 'workflows')
  assert.deepEqual(flow.steps.map(s => s.state), ['aborted', 'done'])
  assert.deepEqual(flow.steps.map(s => s.recordRefs), [stopped, completed].map(({ recordId, version }) => [{ recordId, version }]))
  assert.equal(flow.graph?.[1]?.retryOf, 1)
  await expect(runCount(desk)).toHaveText('2')
  await button(desk, '提取方法').click()
  await button(desk, '选择实验模板').click()
  await region(desk, '方法与复用').locator('summary').filter({ hasText: '通用角色' }).click()
  const selector = desk.getByLabel('固定实验模板').first()
  const id = await selector.locator('option').filter({ hasText: starter }).getAttribute('value')
  assert(id)
  await selector.selectOption(id)
  await desk.getByTestId('method-reconfirm-changes-btn').click()
  const method = await extract(desk, '计算条件复核法', 'workflows/' + flow.workflowId)
  assert.deepEqual(method.flow.method?.experiments, [{ templateId: id, version: 1 }])
  assert(method.preview.includes(starter) && method.preview.includes('求解器类型'))
  assert.doesNotMatch(method.preview, /合成求解尝试|牛顿迭代法|共轭梯度法|合成解/)
  await downloadPackage(desk, method)

  // Record what actually happened using the two existing run receipts.
  // The workflow revision must neither invent a run nor follow a later method.
  const methodPath = 'workflows/' + method.flow.workflowId
  const plan = await save(button(desk, '按此版本新建计划'), methodPath + '/plans')
  assert(plan.method?.kind === 'plan' && plan.method.groups === 1)
  assert.deepEqual(plan.method.snapshot, method.flow.method?.snapshot)
  assert.deepEqual(plan.method.experiments, method.flow.method?.experiments)
  await expect(runCount(desk)).toHaveText('0')
  await button(desk, '修订工作流').click()
  await attempt(desk, 1, a, true)
  await field(desk, step(1) + '添加依据').selectOption(stopped.recordId)
  await attempt(desk, 2, b)
  await field(desk, step(2) + '添加依据').selectOption(completed.recordId)
  const executed = await save(button(desk, '保存修订'), 'workflows/' + plan.workflowId, 'PATCH')
  assert.equal(executed.version, 2)
  assert.deepEqual(executed.method, plan.method)
  assert.deepEqual(executed.steps.map(s => s.state), ['aborted', 'done'])
  assert.deepEqual(executed.steps.map(s => s.recordRefs), flow.steps.map(s => s.recordRefs))
  await expect(runCount(desk)).toHaveText('2')
  await saved(desk).filter({ hasText: /计算条件复核法$/ }).click()
  await button(desk, '修订方法模板').click()
  const revised = await extract(desk, '计算条件复核法修订', methodPath)
  assert.equal(revised.flow.workflowId, method.flow.workflowId)
  assert.equal(revised.flow.version, 2)
  assert.deepEqual(revised.flow.method?.experiments, method.flow.method?.experiments)
  await downloadPackage(desk, revised, 2)
  const fresh = await save(button(desk, '按此版本新建计划'), methodPath + '/plans')
  assert.notEqual(fresh.workflowId, executed.workflowId)
  assert(fresh.method?.kind === 'plan' && fresh.method.groups === 1)
  assert.equal(fresh.method.snapshot.version, 2)
  assert.deepEqual(fresh.method.snapshot, revised.flow.method?.snapshot)
  assert.deepEqual(fresh.method.experiments, revised.flow.method?.experiments)
  assert.equal(fresh.steps.length, executed.steps.length)
  assert(fresh.steps.every(s => s.state === 'planned' && !s.recordRefs.length))
  await expect(desk).toContainText('固定方法 ' + revised.flow.code + ' · 第 2 版 · 1 组')
  await expect(runCount(desk)).toHaveText('0')

  const second = await open(peer)
  const [reread] = await Promise.all([
    peer.waitForResponse(r => r.request().method() === 'GET' &&
      r.url().endsWith('/api/v1/workflows/' + plan.workflowId + '?version=2')),
    saved(second).filter({ hasText: plan.title }).click(),
  ])
  assert.deepEqual(await reread.json(), executed)
  await expect(second).toContainText('固定方法 ' + method.flow.code + ' · 第 1 版 · 1 组')
  const fixed = region(second, '方法与复用')
  await fixed.locator('summary').filter({ hasText: '查看固定的方法' }).click()
  assert.equal(await fixed.locator('pre').textContent(), method.preview)
  // The source template is now at v2. Exporting the executed plan must
  // reproduce only its v1 empty method and the fixed experiment definitions.
  await downloadPackage(second, method)
  await expect(runCount(second)).toHaveText('2')
  await saved(second).filter({ hasText: title }).click()
  await expect(fixed).not.toContainText('固定方法')
  await expect(button(second, '下载方法模板包')).toHaveCount(0)
  await expect(runCount(second)).toHaveText('2')
  await expect(second.getByTestId('workflow-dag-summary')).toContainText('已中止步骤：1 步')
  await go(peer, '运行与测量')
  await expect(region(peer, '运行列表')).toContainText('实验库执行次数 2')
  await go(other, '运行与测量')
  await expect(region(other, '运行列表')).toContainText('实验库执行次数 0')
}
