// Called by model-web.ts in its signed-in synthetic browser. The host
// records each adapter call before trying relationAnswer.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { expect, type Locator, type Page, type Request } from '@playwright/test'
import type { SourceReceipt, TextParent } from '../../contracts/core.ts'
import type { Preferences } from '../../contracts/identity.ts'
import type { ModelPreview, RenderedInputs, SelectedSource } from '../../contracts/model-preview.ts'
import type { ModelSuggestions } from '../../contracts/model-suggestions.ts'
import type { ProcessSnapshot } from '../../contracts/process.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { RelationAdoption } from '../../contracts/review-relation.ts'
import { isPinnedSource } from '../../contracts/source-catalog.ts'
import type { CreateWorkflow, WorkflowDetail, WorkflowList, WorkflowReceipt } from '../../contracts/workflows.ts'
import { buildRichRoleAndRelationshipScenario } from '../scenarios/c/normalize/fixtures.ts'
import type { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type RelationCase = 'existing' | 'absent' | 'attributed'
const scenario = buildRichRoleAndRelationshipScenario()
const item = scenario.items.find(row => row.value === '依赖步骤 1 退火结果')!
const prefix = scenario.items[item.inputIndex - 1]!.value + '\n'
const sourceText = prefix + item.value + '\n' + scenario.items[item.inputIndex + 1]!.value
const start = Array.from(prefix).length, end = start + Array.from(item.value).length
const reason = '所选原文的退火结果来自当前流程第二步'
const context = scenario.scope.context
const button = (root: Locator | Page, name: string) => root.getByRole('button', { name, exact: true })
const select = (root: Locator, name: string) => root.getByRole('combobox', { name, exact: true })

export function relationAnswer(input: RenderedInputs) {
  const [part] = input.items
  if (input.items.length !== 1 || part?.kind !== 'text' || part.text !== item.value) return
  return JSON.stringify({ transcript: item.value, suggestions: [
    { inputIndices: [0], role: item.expectedRole, value: item.value, reason: item.reason, uncertain: false },
  ] })
}

// Only the pre-existing material, note and workflow are seeded. All decisions
// below are made through controls in the product's authenticated Web session.
async function seed(f: Fixture, mode: RelationCase) {
  async function write<T>(path: string, payload: object, method: 'POST' | 'PATCH' = 'POST') {
    const reply = await f.app.inject({
      method, url: '/api/v1/' + path, payload, headers: {
        origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf, 'idempotency-key': randomUUID(),
      },
    })
    assert.equal(reply.statusCode, method === 'POST' ? 201 : 200, path)
    return reply.json<T>()
  }
  // Keep the text and the adapter's confident answer identical to the
  // existing-graph case. Only the source's declared parent changes.
  const material = { kind: 'text', text: sourceText } as const
  const parent = mode === 'attributed' ? await write<SourceReceipt>('sources', material) : undefined
  const derivedFrom: TextParent | undefined = parent && { sourceId: parent.sourceId, version: parent.version,
    locator: { kind: 'text', start: 0, end: Array.from(sourceText).length } }
  const { sourceId } = await write<SourceReceipt>('sources', { ...material, ...(derivedFrom && { derivedFrom }) })
  const source = await write<SourceReceipt>('sources/' + sourceId + '/versions',
    { baseVersion: 1, change: { kind: 'note', note: '核对选区' } })
  assert.equal(source.version, 2)
  const ref: SelectedSource = { sourceId, version: 2, locator: { kind: 'text', start, end } }
  const body = mode === 'absent' ? '合成无依赖图复核记录' : '合成退火结果复核记录'
  const { recordId } = await write<RecordReceipt>('records', { kind: 'note', body })
  const record = await write<RecordReceipt>('records/' + recordId,
    { baseVersion: 1, changes: { sourceRefs: [ref] } }, 'PATCH')
  assert.equal(record.version, 2)
  const target = { recordId, version: record.version }
  const alternate = randomUUID(), prerequisite = randomUUID(), child = randomUUID()
  const flow: CreateWorkflow = {
    title: '合成退火流程', question: '核对退火产物', gaps: [], todos: ['归档'],
    steps: [
      { id: alternate, order: 1, state: 'done', action: '预处理', recordRefs: [] },
      { id: prerequisite, order: 2, state: 'done', action: '退火', recordRefs: [] },
      { id: child, order: 3, state: 'planned', action: '复核产物', reason: '原判断', recordRefs: [target] },
    ],
    ...(mode !== 'absent' && {
      graph: [{ dependsOn: [] }, { dependsOn: [1], outputs: ['退火产物'] }, { dependsOn: [], inputs: ['退火产物'] }],
    }),
  }
  const workflow = await write<WorkflowReceipt>('workflows', flow)
  assert.equal(workflow.version, 1)
  return { workflow, flow, alternate, prerequisite, child, ref, record, target, body, derivedFrom }
}

async function read<T>(page: Page, path: string): Promise<T> {
  return page.evaluate(async path => {
    const response = await fetch('/api/v1/' + path, { cache: 'no-store' })
    if (response.status !== 200) throw new Error('Cannot verify saved version')
    return response.json()
  }, path)
}

function responseFor(page: Page, method: string, path: string) {
  return page.waitForResponse(response => {
    const url = new URL(response.url())
    return response.request().method() === method && url.pathname + url.search === '/api/v1/' + path
  })
}

async function click(page: Page, action: Locator, method: string, path: string, status = 200) {
  const [response] = await Promise.all([responseFor(page, method, path), action.click()])
  assert.equal(response.status(), status, method + ' ' + path)
  return response
}

async function review(page: Page, modelId: string, initial: RecordDetail, ref: SelectedSource,
  calls: readonly RenderedInputs[], prior: readonly RenderedInputs[], attributed: boolean) {
  await button(page.getByRole('navigation', { name: '实验手记' }), 'AI 整理').click()
  const desk = page.getByRole('region', { name: 'AI 整理工作区', exact: true })
  const enabled = desk.getByRole('checkbox', { name: '启用 AI 整理', exact: true })
  const save = button(desk, '保存模型设置')
  await expect(enabled).not.toBeChecked()
  await enabled.check()
  await select(desk, '文字模型').selectOption(modelId)
  const settings: Preferences = await (await click(page, save, 'PATCH', 'preferences')).json()
  assert(settings.aiEnabled && settings.textModelId === modelId)
  const refresh = button(desk, '刷新来源')
  await expect(refresh).toBeEnabled()
  const clear = button(desk, '清空选区')
  if (await clear.isVisible()) await clear.click()
  await refresh.click()
  await expect(refresh).toBeEnabled()
  await select(desk, '已保存的来源').selectOption(ref.sourceId + '/' + ref.version)
  const text = desk.getByLabel('来源原文', { exact: true })
  await expect(text).toHaveValue(sourceText)
  await text.click()
  const selected = await text.evaluate((node: HTMLTextAreaElement, range) => {
    node.setSelectionRange(range.from, range.to)
    return node.value.slice(node.selectionStart, node.selectionEnd)
  }, { from: prefix.length, to: prefix.length + item.value.length })
  assert.equal(selected, item.value)
  await expect(desk.getByText('第 ' + (start + 1) + ' 至 ' + end + ' 个字符', { exact: true })).toBeVisible()
  await button(desk, '添加文字片段').click()
  await desk.getByLabel('本次上下文', { exact: true }).fill(context)
  await desk.getByRole('button', { name: /^(选择核对记录（可选）|更换核对记录)$/ }).click()
  const picker = page.getByRole('dialog', { name: '选择核对记录' })
  await picker.getByRole('checkbox', { name: new RegExp(initial.body) }).check()
  await button(picker, '核对已选记录').click()
  await expect(picker.getByText(initial.recordId, { exact: true })).toBeVisible()
  await expect(picker.getByText('手记 · 版本 2', { exact: true })).toBeVisible()
  await button(picker, '用这版核对').click()
  const linked = await click(page, button(desk, '核对并关联证据'), 'GET', 'records/' + initial.recordId)
  assert.deepEqual(await linked.json(), initial)
  await expect(desk.getByText('所选证据均已关联，未新增版本。', { exact: true })).toBeVisible()
  const scope = { modelId, sourceRefs: [ref], context, targetVersions: [{ recordId: initial.recordId, version: 2 }] }
  const expected = { context, items: [{ kind: 'text', text: item.value }] }
  const prepared = await click(page, button(desk, '预览发送内容'), 'POST', 'ai/previews')
  assert.deepEqual(prepared.request().postDataJSON(), scope)
  const ticket: ModelPreview = await prepared.json()
  assert.deepEqual(ticket.renderedInputs, expected)
  assert.deepEqual(calls, prior)
  const [reviewed, submit] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' &&
      /^\/api\/v1\/ai\/jobs\/[^/]+\/review$/.test(new URL(r.url()).pathname)),
    click(page, button(desk, '确认发送给模型'), 'POST', 'ai/jobs', 202),
  ])
  assert.deepEqual(submit.request().postDataJSON(), { previewId: ticket.previewId, scopeDigest: ticket.scopeDigest })
  const { jobId } = await submit.json()
  const path = 'ai/jobs/' + jobId
  assert.equal(new URL(reviewed.url()).pathname, '/api/v1/' + path + '/review')
  assert.equal(reviewed.status(), 200)
  assert.deepEqual(reviewed.request().postDataJSON(), scope)
  const result: ModelSuggestions = await reviewed.json()
  assert.equal(result.suggestions.length, 1)
  const [candidate] = result.suggestions
  assert(candidate && candidate.role === 'relationship')
  assert.equal(candidate.uncertain, attributed)
  if (attributed) {
    assert(!Object.hasOwn(candidate, 'value'))
    assert.match(candidate.reason, /仅供引用/)
  } else assert.equal(candidate.value, item.value)
  assert.deepEqual(candidate.sourceRefs, [ref])
  assert.deepEqual(calls, [...prior, expected])
  const card = desk.getByRole('article').filter({ hasText: '任务编号 ' + jobId })
  if (attributed) {
    await expect(card.getByText('关系 · 需核对', { exact: true })).toBeVisible()
    await expect(card.getByText(candidate.reason, { exact: true })).toBeVisible()
  }
  await button(card, '对照原文逐项复核').click()
  const evidence = card.getByRole('region', { name: '原文与转写' })
  await expect(evidence.getByRole('figure').getByText(item.value, { exact: true })).toBeVisible()
  await expect(evidence).toContainText('第 2 版 · 原文第 ' + (start + 1) + ' 至 ' + end + ' 字')
  if (attributed) {
    const current = card.getByRole('region', { name: '当前建议', exact: true })
    await expect(current.getByRole('heading', { name: '步骤关系建议 · 需人工核对' })).toBeVisible()
    await expect(current).toContainText('识别不明确，未填入候选值')
    await expect(current).toContainText(candidate.reason)
    await expect(current).toContainText('尚未建立工作流关联')
    await expect(button(current, '拟采纳本项')).toBeDisabled()
  }
  return { card, scope, suggestionId: candidate.id, path, expected, enabled, save }
}

export async function checkRelation(page: Page, fixture: Fixture, calls: readonly RenderedInputs[], modelId: string,
  mode: RelationCase = 'existing') {
  const prior = structuredClone(calls)
  const { workflow, flow, alternate, prerequisite, child, ref, record, target, body, derivedFrom } = await seed(fixture, mode)
  if (mode === 'attributed') {
    assert(derivedFrom && derivedFrom.sourceId !== ref.sourceId && derivedFrom.version === 1)
    const pinned = await read<unknown>(page, 'sources/' + ref.sourceId + '?version=' + ref.version)
    assert(isPinnedSource(pinned, { sourceId: ref.sourceId, version: 2 }))
    assert.deepEqual(pinned.source, { kind: 'text', text: sourceText, derivedFrom })
  }
  const { workflowId } = workflow
  const workflowPath = 'workflows/' + workflowId
  const recordPath = 'records/' + target.recordId
  const version = (n?: number) => read<WorkflowDetail>(page, workflowPath + (n ? '?version=' + n : ''))
  const initial = await version(1)
  assert.deepEqual(initial, { ...workflow, code: initial.code, ...flow })
  const original = await read<RecordDetail>(page, recordPath)
  assert.equal(original.revisionId, record.revisionId)
  assert.equal(original.body, body)
  assert.equal(original.version, target.version)
  assert.deepEqual(original.sourceRefs, [ref])
  const history = await read<{ items: { snapshot: RecordDetail }[] }>(page, recordPath + '/revisions')
  assert.equal(history.items.length, 2)
  assert.deepEqual(history.items[1]!.snapshot, original)
  const writes: string[] = []
  const dispatches: string[] = []
  function track(request: Request) {
    const path = new URL(request.url()).pathname
    if (request.method() === 'GET' || !path.startsWith('/api/v1/')) return
    if (/^\/api\/v1\/(ai\/(previews|jobs)|jobs\/[^/]+\/retry)$/.test(path)) dispatches.push(path)
    if (/^\/api\/v1\/(records|record-commands|revisions|workflows|sources)(\/|$)/.test(path) ||
        /\/(adopt|relation|undo)$/.test(path)) writes.push(path)
  }
  async function unchanged(head: WorkflowDetail, operations: string[]) {
    assert.deepEqual(await version(), head)
    assert.deepEqual(await read(page, recordPath), original)
    assert.deepEqual(await read(page, recordPath + '/revisions'), history)
    assert.deepEqual(writes, operations)
    assert.deepEqual(dispatches, ['/api/v1/ai/previews', '/api/v1/ai/jobs'])
  }
  page.on('request', track)
  try {
    const { card, scope, suggestionId, path, expected, enabled, save } =
      await review(page, modelId, original, ref, calls, prior, mode === 'attributed')
    const panel = card.getByRole('region', { name: '核对步骤关系', exact: true })
    if (mode === 'attributed') {
      await expect(panel).toHaveCount(0)
      for (const action of ['选择工作流', '预览前置关系', '确认写入工作流']) {
        await expect(button(page, action)).toHaveCount(0)
      }
      await unchanged(initial, [])
      await enabled.uncheck()
      const off: Preferences = await (await click(page, save, 'PATCH', 'preferences')).json()
      assert.equal(off.aiEnabled, false)
      await unchanged(initial, [])
      assert.deepEqual(await version(1), initial)
      assert.deepEqual(calls, [...prior, expected])
      return
    }
    const list = await click(page, button(panel, '选择工作流'), 'GET', 'workflows')
    const catalog: WorkflowList = await list.json()
    assert.deepEqual(catalog.items.find(row => row.workflowId === workflowId),
      { ...workflow, title: initial.title, code: initial.code })
    // The selector may load the head, but it must match the exact catalog
    // version. Both post-write reads below must request a specific version.
    const [detail] = await Promise.all([
      page.waitForResponse(r => {
        const url = new URL(r.url())
        return r.request().method() === 'GET' && url.pathname === '/api/v1/' + workflowPath &&
          (url.search === '' || url.search === '?version=1')
      }),
      select(panel, '工作流').selectOption(workflowId),
    ])
    assert.equal(detail.status(), 200)
    assert.deepEqual(await detail.json(), initial)
    const confirmation = page.getByRole('region', { name: '确认前置关系', exact: true })
    async function propose(parent: string, note: string) {
      const step = select(panel, '目标步骤'), previous = select(panel, '前置步骤')
      await step.selectOption(child)
      await previous.selectOption(parent)
      await panel.getByLabel('关系理由', { exact: true }).fill(note)
      await expect(step).toHaveValue(child)
      await expect(previous).toHaveValue(parent)
      await button(panel, '预览前置关系').click()
      await expect(confirmation).toBeVisible()
      await expect(button(confirmation, '确认写入工作流')).toBeEnabled()
      assert.deepEqual(writes, [])
    }
    await propose(alternate, '仅预览第一步，暂不建立关系')
    await button(confirmation, '取消写入').click()
    await expect(confirmation).toBeHidden()
    await unchanged(initial, [])
    await propose(prerequisite, reason)

    const relation = path + '/relation'
    const saved = { workflowId, version: 2 }
    const approved: RelationAdoption = {
      scope, decision: { workflow, target, stepId: child, prerequisiteId: prerequisite, suggestionId,
        reason, confirmDependency: true },
    }
    const linked: WorkflowDetail = {
      ...initial, ...saved,
      steps: [initial.steps[0]!, initial.steps[1]!, { ...initial.steps[2]!, reason: '原判断\n前置关系核对意见　' + reason }],
      graph: flow.steps.map((_, i) => ({ ...flow.graph?.[i],
        dependsOn: i === 2 ? [2] : flow.graph?.[i]?.dependsOn ?? [] })),
    }
    // Arm both observers before the click. Do not issue our own read until
    // the application has followed its receipt with a pinned GET.
    async function commit(action: Locator, route: string, payload: object, result: WorkflowDetail) {
      const [pinned, written] = await Promise.all([
        responseFor(page, 'GET', workflowPath + '?version=' + result.version),
        click(page, action, 'POST', route),
      ])
      assert.deepEqual(written.request().postDataJSON(), payload)
      assert.deepEqual(await written.json(), { workflowId, version: result.version })
      const key = written.request().headers()['idempotency-key']
      assert(key && /^[0-9a-f-]{36}$/.test(key))
      assert.equal(pinned.status(), 200)
      assert(pinned.request().timing().startTime >= written.request().timing().startTime)
      assert.deepEqual(await pinned.json(), result)
      return key
    }
    const writeKey = await commit(button(confirmation, '确认写入工作流'), relation, approved, linked)
    await expect(card.getByText('已建立前置关系 · ' + initial.code + ' 第 2 版', { exact: true })).toBeVisible()
    const route = '/api/v1/' + relation
    await unchanged(linked, [route])
    assert.deepEqual(await version(1), initial)
    const snapshot = await read<Extract<ProcessSnapshot, { scope: 'workflow' }>>(page, workflowPath + '/process?version=2')
    assert(snapshot.steps[2]!.action.includes('前置步骤 2'))
    const pinned = snapshot.records.find(row => row.code === snapshot.steps[2]!.records[0])
    assert(pinned && pinned.version === target.version && pinned.body === body)
    assert.deepEqual(pinned.evidence, [{ code: 'S-01', version: ref.version, status: 'text',
      location: '码点 [' + start + ', ' + end + ')', excerpt: item.value }])

    const undo = button(card, '撤销前置关系')
    await undo.click()
    await button(card, '取消撤销').click()
    await expect(undo).toBeVisible()
    await unchanged(linked, [route])
    await undo.click()
    await expect(button(card, '确认撤销前置关系')).toBeVisible()
    assert.deepEqual(writes, [route])
    const restored: WorkflowDetail = { ...initial, version: 3,
      graph: initial.graph ?? initial.steps.map(() => ({ dependsOn: [] })) }
    const undoKey = await commit(button(card, '确认撤销前置关系'), relation + '/undo', { saved, suggestionId }, restored)
    assert.notEqual(undoKey, writeKey)
    await expect(card.getByText('已撤销前置关系 · ' + initial.code + ' 第 3 版', { exact: true })).toBeVisible()
    assert.deepEqual(await version(1), initial)
    assert.deepEqual(await version(2), linked)
    assert.deepEqual(await version(3), restored)
    await enabled.uncheck()
    const off: Preferences = await (await click(page, save, 'PATCH', 'preferences')).json()
    assert.equal(off.aiEnabled, false)
    await unchanged(restored, [route, route + '/undo'])
    assert.deepEqual(calls, [...prior, expected])
  } finally { page.off('request', track) }
}
