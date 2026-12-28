import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { expect, type Locator, type Page } from '@playwright/test'
import { isTraceSnapshot } from '../../contracts/trace.ts'
import { sourceReceipt, type SourceReceipt } from '../../contracts/core.ts'
import { recordReceipt } from '../../contracts/records.ts'
import { isSampleEvent } from '../../contracts/samples.ts'
import { sampleUse } from '../../contracts/run-samples.ts'
import { isMeasurement } from '../../contracts/measurements.ts'
import { isAnalysisEvent } from '../../contracts/analyses.ts'
import { ref, singleParent } from '../scenarios/b/subject-facts.ts'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const go = (page: Page, name: string) => button(page.getByRole('navigation', { name: '实验手记' }), name).click()
const starter = '样品制备与分装'
const title1 = '合成制备 P06'
const title2 = '合成复测 T18'
const sample = '合成 L18'
const product = '合成 T18'

// No fixture-side writes. Inspect only responses to signed-in page actions.
async function post(target: Locator, path: string) {
  const [reply] = await Promise.all([
    target.page().waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/' + path)),
    target.click(),
  ])
  assert.equal(reply.status(), 201, path)
  return await reply.json() as unknown
}

async function register(page: Page, title: string) {
  await region(page, '可用模板').getByRole('button').filter({ hasText: starter }).click()
  const detail = region(page, '计划详情')
  await button(detail, '登记已完成实验').click()
  await detail.getByLabel('实验摘要').fill(title)
  await button(detail, '核对实验登记').click()
  await detail.getByRole('checkbox', { name: /本次实验已完成且尚未登记/ }).check()
  const record = await post(button(detail, '确认登记并新增 1 次运行'), 'records')
  assert(Check(recordReceipt, record) && record.runId)
  await expect(region(page, '实验计划')).toContainText('已完成实验登记并核对')
  return record
}

async function attach(page: Page, target = title2, name = 'fid.txt', text = 'synthetic station 18, value -0.0450') {
  await go(page, '录入')
  await page.locator('[data-capture-action="file"]').click()
  await page.getByTestId('capture-files-input').setInputFiles({
    name, mimeType: 'text/plain', buffer: Buffer.from(text),
  })
  await page.getByText(name, { exact: true }).first().waitFor()
  await button(page, '保存草稿').click()
  await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  await button(page, '关联已有记录').click()
  const dialog = page.getByRole('dialog', { name: '关联已有记录' })
  await dialog.getByRole('checkbox', { name: new RegExp(target) }).check()
  await button(dialog, '核对已选记录').click()
  const source = await post(button(dialog, '确认关联并同步'), 'sources')
  assert(Check(sourceReceipt, source) && source.files.length === 1)
  await page.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
  return source
}

async function open(page: Page, title: string) {
  await go(page, '运行与测量')
  const list = region(page, '运行列表')
  await expect(list).toContainText('实验库执行次数 2')
  await list.getByRole('button').filter({ hasText: title }).click()
  await expect(region(page, '运行详情')).toContainText(title)
}

async function bind(page: Page, sampleId: string, role: 'input' | 'output') {
  const form = region(page, '运行样品')
  await form.getByLabel('选择样品').selectOption(sampleId)
  await form.getByLabel('使用方式').selectOption(role)
  const result = await post(button(form, '确认绑定样品'), 'run-samples')
  assert(Check(sampleUse, result) && result.role === role && result.sample.sampleId === sampleId)
  await expect(form).toContainText(result.eventId)
  return result
}

async function measure(page: Page, eventId: string, label: string, value: string, original?: SourceReceipt) {
  const form = page.getByRole('form', { name: '登记测量' })
  await form.getByLabel('测量名称').fill(label)
  await form.getByLabel('测量样品').selectOption(eventId)
  await form.getByLabel('读数名称').fill('电位')
  await form.getByLabel('原始数值').fill(value)
  await form.getByLabel('单位').fill('V')
  await form.getByLabel('时间点').fill('30 min')
  const source = original ? form.getByRole('group', {
    name: '来源 ' + original.sourceId + ' · 第 ' + original.version + ' 版', exact: true,
  }) : form
  await source.getByLabel(eventId === 'none' ? '站点' : '原件', { exact: true }).check()
  const result = await post(button(form, '保存测量'), 'measurements')
  assert(isMeasurement(result))
  await expect(region(page, '测量历史')).toContainText(result.measurementId)
  assert.deepEqual(result.readings, [{ label: '电位', raw: value, status: 'quantified', unit: 'V', timepoint: '30 min' }])
  return result
}

async function analyse(page: Page, measurementId: string) {
  await button(page, '分析版本').click()
  const pane = region(page, '分析与再分析')
  await button(pane, '新建分析').click()
  await pane.getByRole('checkbox', { name: /纳入测量 .*初测/ }).check()
  await pane.getByLabel('分析名称').fill('合成基线校正')
  await pane.getByLabel('分析正文').fill('未扣除空白')
  const first = await post(button(pane, '保存分析'), 'analysis-events')
  assert(isAnalysisEvent(first) && first.action === 'revise' && first.version === 1)
  assert.deepEqual(first.inputs, { runs: [], measurementIds: [measurementId] })
  await button(pane, '追加修订').click()
  await pane.getByLabel('分析正文').fill('扣除合成空白')
  const second = await post(button(pane, '保存新版本'), 'analysis-events')
  assert(isAnalysisEvent(second) && second.action === 'revise' && second.version === 2)
  assert.equal(second.analysisId, first.analysisId)
  assert.deepEqual(second.inputs, first.inputs)
  await button(pane, '选择采用版本').click()
  await pane.getByLabel('采用版本').selectOption('1')
  await pane.getByLabel('采用理由').fill('保留合成对照')
  const selected = await post(button(pane, '确认采用'), 'analysis-events')
  assert(isAnalysisEvent(selected) && selected.action === 'select' && selected.sequence === 3)
  assert.equal(selected.analysisId, first.analysisId)
  assert.equal(selected.version, 1)
  await expect(pane).toContainText('最新第 2 版 · 采用第 1 版')
  return selected.analysisId
}

async function installStarter(first: Page) {
  await go(first, '记录模板')
  await button(region(first, '内置模板'), '查看内置模板「' + starter + '」').click()
  await button(first.getByRole('dialog'), '安装副本').click()
  await expect(region(first, '记录模板')).toContainText('已安装「' + starter + '」')
  await go(first, '实验计划')
}

export async function runMeasurementChecks(first: Page, peer: Page, other: Page) {
  await installStarter(first)
  const preparation = await register(first, title1)
  const repeat = await register(first, title2)
  assert.notEqual(repeat.runId, preparation.runId)
  const source = await attach(first)

  await go(first, '样品台账')
  await button(first, '新建样品').click()
  const editor = region(first, '样品编辑')
  await editor.getByLabel('样品名称').fill(sample)
  await editor.getByLabel('样品状态').fill('制备完成')
  const created = await post(button(first, '保存样品'), 'sample-events')
  assert(isSampleEvent(created))
  const initial = created.outputs[0]!
  await expect(region(first, '当前样品')).toContainText(initial.eventId)
  await button(first, '新建样品').click()
  await editor.getByLabel('样品名称').fill(product)
  await editor.getByLabel('样品状态').fill('待转交')
  const prepared = await post(button(first, '保存样品'), 'sample-events')
  assert(isSampleEvent(prepared))
  await expect(region(first, '当前样品')).toContainText(prepared.outputs[0]!.eventId)
  await open(first, title1)
  const earlier = await bind(first, initial.sampleId, 'input')
  assert.equal(earlier.sample.version, 1)
  const output = await bind(first, prepared.outputs[0]!.sampleId, 'output')
  assert.equal(output.run.runId, preparation.runId)
  assert.equal(output.sample.version, 1)

  await open(peer, title2)
  await go(first, '样品台账')
  await button(first, '查看 ' + sample + ' · ' + initial.sampleId).click()
  await button(first, '变更样品状态').click()
  await editor.getByLabel('样品状态').fill('低温保存')
  await editor.getByLabel('变更原因').fill('合成冷藏')
  const changed = await post(button(first, '保存变更'), 'sample-events')
  assert(isSampleEvent(changed) && changed.outputs[0]!.version === 2)
  const stale = region(peer, '运行样品')
  await stale.getByLabel('选择样品').selectOption(initial.sampleId)
  await button(stale, '确认绑定样品').click()
  await expect(region(peer, '运行与测量')).toContainText('服务拒绝了本次保存')
  await expect(stale).toContainText('状态为「制备完成」')
  await button(stale, '放弃绑定').click()
  await button(peer, '刷新运行列表').click()
  await open(peer, title2)
  const input = await bind(peer, initial.sampleId, 'input')
  assert.equal(input.run.runId, repeat.runId)
  assert.equal(input.run.version, 2)
  assert.equal(input.sample.version, 2)
  await button(peer, '测量登记').click()
  const measured = await measure(peer, input.eventId, '初测', '-0.0450')
  const retest = await measure(peer, input.eventId, '重测', '0.0000')
  assert.notEqual(retest.measurementId, measured.measurementId)
  for (const row of [measured, retest]) {
    assert.deepEqual(row.sample, { ...input.sample, useEventId: input.eventId })
    assert.deepEqual(row.record, input.run)
    assert.deepEqual(row.assets, [{ sourceId: source.sourceId, version: source.version, role: 'original' }])
  }
  const station = await measure(peer, 'none', '站点记录', '+0.0030')
  assert.equal(station.sample, undefined)
  assert.deepEqual(station.assets, [{ sourceId: source.sourceId, version: source.version, role: 'station' }])
  const analysisId = await analyse(peer, measured.measurementId)
  await open(first, title1)
  await expect(region(first, '运行样品')).toContainText('输入 · ' + sample + ' · 第 1 版 · 制备完成')
  await expect(region(first, '运行样品')).toContainText('产出 · ' + product + ' · 第 1 版 · 待转交')
  await open(first, title2)
  await expect(region(first, '运行样品')).toContainText('输入 · ' + sample + ' · 第 2 版 · 低温保存')
  await button(first, '测量登记').click()
  const history = region(first, '测量历史')
  for (const expected of [source.sourceId, measured.measurementId, retest.measurementId, station.measurementId,
    '-0.0450', '0.0000', '+0.0030', '30 min']) await expect(history).toContainText(expected)
  await button(first, '分析版本').click()
  const analysis = region(first, '分析与再分析')
  for (const expected of ['最新第 2 版 · 采用第 1 版', '未扣除空白', '扣除合成空白', '保留合成对照']) {
    await expect(analysis).toContainText(expected)
  }
  await go(first, '来源库')
  await region(first, '来源库').getByRole('button', { name: /fid\.txt.*1 份原件/ }).click()
  const detail = first.getByRole('dialog', { name: '来源详情' })
  await button(detail, '查看来源追溯').click()
  const file = { kind: 'file' as const, version: 1, id: source.files[0]!.fileId }
  const [reply] = await Promise.all([
    first.waitForResponse(r => r.url().endsWith('/trace/file/' + file.id + '?version=1')),
    button(detail, '文件 1').click(),
  ])
  const graph: unknown = await reply.json()
  assert(isTraceSnapshot(graph, file) && !graph.truncated)
  for (const id of [measured.measurementId, retest.measurementId, station.measurementId, initial.sampleId, input.run.runId]) {
    assert(graph.nodes.some(item => item.id === id))
  }
  assert(graph.nodes.some(item => item.kind === 'sample' && item.id === initial.sampleId &&
    item.version === 2 && item.state === '低温保存'))
  const revisions = graph.nodes.filter(item => item.kind === 'analysis')
  assert.deepEqual(revisions.map(item => item.version).sort(), [1, 2])
  assert(revisions.every(item => item.id === analysisId))
  await expect(detail.getByTestId('trace-node-inspector')).toContainText('file/' + file.id + '/1')
  // A local preview in the source dialog cannot adopt the newest revision.
  let writes = 0
  const watch = (r: import('@playwright/test').Request) => {
    if (r.method() === 'POST' && r.url().endsWith('/analysis-events')) writes++
  }
  first.on('request', watch)
  const choice = (version: number) => detail.getByTestId('trace-analysis-version-' + analysisId + '-v' + version)
  for (const version of [1, 2]) await expect(choice(version)).toHaveAttribute('aria-pressed', 'false')
  for (const version of [1, 2]) {
    await choice(version).click()
    await expect(choice(version)).toHaveAttribute('aria-pressed', 'true')
    await expect(choice(3 - version)).toHaveAttribute('aria-pressed', 'false')
  }
  await expect(detail.getByTestId('trace-paths-section')).toContainText('低温保存')
  for (const measurement of [measured, retest]) {
    const card = detail.getByTestId('trace-measurement-' + measurement.measurementId + '-v1')
    await expect(card).toContainText('测定样品：' + sample + ' v2（低温保存）')
    await expect(card).not.toContainText('制备完成')
  }
  const site = detail.getByTestId('trace-measurement-' + station.measurementId + '-v1')
  await expect(site).toContainText('站点记录')
  await expect(site).toContainText('未关联样品状态')
  await expect(site).not.toContainText('测定样品：')
  for (const [use, state] of [[earlier, '制备完成'], [input, '低温保存']] as const) {
    const { sampleId, version } = use.sample
    const row = detail.getByRole('article', { name: '运行输入 ' + use.run.runId, exact: true })
    await expect(row).toContainText(sample + ' · 第 ' + version + ' 版 · ' + state)
    const [loaded] = await Promise.all([
      first.waitForResponse(r => r.url().endsWith('/trace/sample/' + sampleId + '?version=' + version)),
      button(row, '查看输入时的样品版本').click(),
    ])
    assert(isTraceSnapshot(await loaded.json(), { kind: 'sample', id: sampleId, version }))
    await expect(detail.getByTestId('trace-node-inspector')).toContainText('sample/' + sampleId + '/' + version)
    await expect(detail.getByTestId('trace-node-inspector')).toContainText(state)
    await button(detail, '返回原追溯起点').click()
    await expect(detail.getByTestId('trace-node-inspector')).toContainText('file/' + file.id + '/1')
    await expect(choice(2)).toHaveAttribute('aria-pressed', 'false')
  }
  await button(detail, '关闭对话框').click()
  const [reread] = await Promise.all([
    first.waitForResponse(r => r.url().endsWith('/analyses/' + analysisId)),
    open(first, title2),
  ])
  const stored = await reread.json()
  assert.equal(stored.sequence, 3)
  assert.equal(stored.selectedVersion, 1)
  assert.equal(stored.latestVersion, 2)
  await button(first, '分析版本').click()
  await expect(analysis).toContainText('最新第 2 版 · 采用第 1 版')
  await expect(analysis).toContainText('保留合成对照')
  first.off('request', watch)
  assert.equal(writes, 0)
  await go(other, '运行与测量')
  await expect(region(other, '运行列表')).toContainText('实验库执行次数 0')
  await expect(region(other, '运行列表').getByRole('button')).toHaveCount(0)
  console.log('运行与测量通过 · 两次运行分别绑定母样 v1/v2，真实附件、重测、无样品站点、再分析与跨会话复读')
}

async function createSpecimen(page: Page, label: string, state: string) {
  await button(page, '新建样品').click()
  const editor = region(page, '样品编辑')
  await editor.getByLabel('样品名称').fill(label)
  await editor.getByLabel('样品状态').fill(state)
  const event = await post(button(editor, '保存样品'), 'sample-events')
  assert(isSampleEvent(event) && event.command.action === 'create')
  const row = event.outputs[0]!
  assert.equal(row.label, label)
  assert.equal(row.state, state)
  assert.equal(row.version, 1)
  await expect(region(page, '当前样品')).toContainText(row.eventId)
  return row
}

// Two independent captures have identical names. Select by the visible digest,
// then compare the trace against the IDs issued for that particular original.
async function traceFid(page: Page, source: SourceReceipt, contents: string) {
  const sha = createHash('sha256').update(contents).digest('hex')
  const file = ref('file', source.files[0]!.fileId)
  const candidates = region(page, '来源库').getByRole('group', { name: /^第 1 行.*fid/ })
  const radio = candidates.getByRole('radio', { name: new RegExp(sha) })
  await radio.check()
  await button(candidates, '确认并打开来源').click()
  const detail = page.getByRole('dialog', { name: '来源详情' })
  await expect(detail).toContainText('已定位文件 1')
  await expect(detail).toContainText(sha)
  const [reply] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'GET' &&
      r.url().endsWith('/api/v1/trace/file/' + file.id + '?version=1')),
    button(detail, '查看来源追溯').click(),
  ])
  assert.equal(reply.status(), 200)
  const graph: unknown = await reply.json()
  assert(isTraceSnapshot(graph, file) && !graph.truncated)
  await expect(detail.getByTestId('trace-node-inspector')).toContainText('file/' + file.id + '/1')
  return { detail, graph, file }
}

export async function fidPathChecks(first: Page, peer: Page, other: Page) {
  const prepTitle = 'P-06 合成制备'
  const groupTitle = 'E-018 B 组 合成电解'
  await installStarter(first)
  const prep = await register(first, prepTitle)
  const batch = await register(first, groupTitle)
  assert(prep.runId && batch.runId && prep.runId !== batch.runId)
  const originals = ['synthetic initial L-18 -0.0450', 'synthetic repeat L-18 0.0000'] as const
  const initial = await attach(first, groupTitle, 'fid', originals[0])
  const repeat = await attach(peer, groupTitle, 'fid', originals[1])
  assert.notEqual(initial.sourceId, repeat.sourceId)
  assert.notEqual(initial.files[0]!.fileId, repeat.files[0]!.fileId)

  await go(first, '样品台账')
  const electrode = await createSpecimen(first, 'T-18', '制备完成')
  const liquid = await createSpecimen(first, 'L-18', 'B 组取样')
  assert.notEqual(electrode.sampleId, liquid.sampleId)
  await open(first, prepTitle)
  const made = await bind(first, electrode.sampleId, 'output')
  assert.deepEqual(made.run, prep)
  assert.equal(made.sample.version, electrode.version)
  await open(first, groupTitle)
  const used = await bind(first, electrode.sampleId, 'input')
  assert.deepEqual(used.sample, made.sample)
  assert.equal(used.run.runId, batch.runId)
  assert.equal(used.run.recordId, batch.recordId)
  const taken = await bind(first, liquid.sampleId, 'output')
  assert.deepEqual(taken.run, used.run)
  assert.equal(taken.sample.version, liquid.version)

  await open(peer, groupTitle)
  const samples = region(peer, '运行样品')
  await expect(samples).toContainText('输入 · T-18 · 第 1 版 · 制备完成')
  await expect(samples).toContainText('产出 · L-18 · 第 1 版 · B 组取样')
  await button(peer, '测量登记').click()
  const measured = await measure(peer, taken.eventId, '初测', '-0.0450', initial)
  const retest = await measure(peer, taken.eventId, '重测', '0.0000', repeat)
  assert.notEqual(measured.measurementId, retest.measurementId)
  const pairs = [[measured, initial, originals[0]], [retest, repeat, originals[1]]] as const
  for (const [measurement, source] of pairs) {
    assert.deepEqual(measurement.record, taken.run)
    assert.deepEqual(measurement.sample, { ...taken.sample, useEventId: taken.eventId })
    assert.deepEqual(measurement.assets, [{ sourceId: source.sourceId, version: source.version, role: 'original' }])
  }
  const analysis = await analyse(peer, measured.measurementId)

  await go(first, '来源库')
  const shelf = region(first, '来源库')
  await shelf.locator('summary').filter({ hasText: '粘贴路径核对原件' }).click()
  await shelf.getByLabel('待核对路径').fill('fid')
  await button(shelf, '核对路径').click()
  await expect(shelf.getByRole('radio')).toHaveCount(2)
  await expect(button(shelf, '确认并打开来源')).toBeDisabled()
  const p = ref('run', prep.runId), e = ref('run', batch.runId)
  const t = ref('sample', electrode.sampleId, electrode.version)
  const l = ref('sample', liquid.sampleId, liquid.version)
  for (const [measurement, source, contents] of pairs) {
    const { graph, detail, file } = await traceFid(first, source, contents)
    const origin = ref('source', source.sourceId, source.version)
    const m = ref('measurement', measurement.measurementId)
    singleParent(graph, origin, file, '原件')
    singleParent(graph, m, origin, '原始数据')
    singleParent(graph, l, m, '受测样品')
    singleParent(graph, e, l, '产出')
    singleParent(graph, t, e, '输入')
    singleParent(graph, p, t, '产出')
    // The graph also contains shorter routes via the record and run. All
    // seven exact identities must be on one displayed path in reverse order.
    const path = detail.getByTestId('trace-paths-section').locator('[data-trace-path-index]')
      .filter({ has: first.locator('[data-trace-key="measurement/' + m.id + '/1"]') })
      .filter({ has: first.locator('[data-trace-key="sample/' + l.id + '/1"]') })
    await expect(path).toHaveCount(1)
    const steps = path.locator('[data-trace-key]')
    await expect(steps).toHaveCount(7)
    for (const [i, item] of [file, origin, m, l, e, t, p].entries()) {
      await expect(steps.nth(i)).toHaveAttribute('data-trace-key', [item.kind, item.id, item.version].join('/'))
    }
    for (const text of ['fid', measurement.label, 'L-18', 'B 组取样', 'E-018', 'T-18', '制备完成', 'P-06']) {
      await expect(path).toContainText(text)
    }
    await expect(detail.getByTestId('trace-measurement-' + m.id + '-v1')).toContainText('测定样品：L-18 v1（B 组取样）')
    if (measurement === measured) {
      for (const version of [1, 2]) {
        singleParent(graph, m, ref('analysis', analysis, version), '分析输入')
        await expect(detail.getByTestId('trace-analysis-version-' + analysis + '-v' + version)).toBeVisible()
      }
    }
    await button(detail, '关闭对话框').click()
  }
  await open(first, groupTitle)
  await button(first, '分析版本').click()
  await expect(region(first, '分析与再分析')).toContainText('最新第 2 版 · 采用第 1 版')
  await go(other, '来源库')
  await expect(region(other, '来源库')).toContainText('本页暂无来源。')
  await go(other, '运行与测量')
  await expect(region(other, '运行列表')).toContainText('实验库执行次数 0')
  console.log('AC14 双会话反查通过 · 两份同名 fid 分别经初测与重测定位 L-18、E-018、T-18 和 P-06，分析两版隔离')
}
