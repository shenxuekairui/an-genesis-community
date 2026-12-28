// Runs in model-web.ts after both relation checks. Reuse the AC24 inputs.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { expect, type Locator, type Page, type Request } from '@playwright/test'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { Preferences } from '../../contracts/identity.ts'
import type { ModelPreview, PreviewRequest, RenderedInputs } from '../../contracts/model-preview.ts'
import type { ModelSuggestions } from '../../contracts/model-suggestions.ts'
import type { BindingDetail } from '../../contracts/record-bindings.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { ReviewFields } from '../../contracts/review-fields.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import { ALL_SIX_TIME_PERMUTATIONS, buildTextLineScope } from '../scenarios/c/normalize/fixtures.ts'
import { checkRejection } from './model-web-adoption.ts'
import type { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Revision = { action: string, undoes: string | null, reason: string | null, snapshot: RecordDetail }
const frozen = ALL_SIX_TIME_PERMUTATIONS[0]!
const { lines } = frozen
const body = '合成计时实验逐项核对'
const reason = '已按选区核对读数时点和本次总时长，保留下次计划待核对'
const button = (root: Locator | Page, name: string) => root.getByRole('button', { name, exact: true })
const select = (root: Locator, name: string) => root.getByRole('combobox', { name, exact: true })
const region = (root: Locator | Page, name: string) => root.getByRole('region', { name, exact: true })

export function batchAnswer(input: RenderedInputs) {
  if (isDeepStrictEqual(input, frozen.renderedInputs)) return frozen.responses.wellLabeledShuffledJson
}

// Seed only the original text and the existing experiment with empty slots.
// The active browser chooses all three ranges, the target, and the two bindings.
async function seed(f: Fixture, modelId: string) {
  async function create<T>(path: string, payload: object) {
    const reply = await f.app.inject({ method: 'POST', url: '/api/v1/' + path, payload, headers: {
      origin: f.origin, cookie: f.alpha.cookie, 'x-csrf-token': f.alpha.csrf, 'idempotency-key': randomUUID(),
    } })
    assert.equal(reply.statusCode, 201, path)
    return reply.json<T>()
  }
  const { sourceId } = await create<SourceReceipt>('sources', { kind: 'text', text: frozen.fullText })
  const { version } = await create<SourceReceipt>('sources/' + sourceId + '/versions',
    { baseVersion: 1, change: { kind: 'note', note: '核对文字版本' } })
  assert.equal(version, 2)
  const { scope } = buildTextLineScope({ lines, sourceId, version, modelId })
  const definitions: FieldVersion[] = []
  for (const label of ['读数时点', '实际时长', '计划时长']) {
    definitions.push(await create<FieldVersion>('field-definitions', { definition: {
      label, meaning: label, subject: 'B 组', method: '计时', role: label === '计划时长' ? 'planned' : 'actual',
      input: { kind: 'quantity', unit: '分钟' },
    } }))
  }
  const fields = definitions.map(({ fieldVersionId }) => ({ fieldVersionId }))
  const record = await create<RecordReceipt>('records', {
    record: { kind: 'experiment', body, execution: 'ended', confirmExecution: true, sourceRefs: scope.sourceRefs },
    bindings: { fields: fields.toReversed() },
  })
  assert(record.runId && record.version === 1)
  scope.targetVersions = [{ recordId: record.recordId, version: record.version }]
  return { record, fields, scope }
}

async function read<T>(page: Page, path: string): Promise<T> {
  return page.evaluate(async path => {
    const response = await fetch('/api/v1/' + path, { cache: 'no-store' })
    if (response.status !== 200) throw new Error('Cannot read batch revision')
    return response.json()
  }, path)
}

function responseFor(page: Page, method: string, path: string) {
  return page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname === '/api/v1/' + path)
}

async function click(page: Page, action: Locator, method: string, path: string, status = 200) {
  const [response] = await Promise.all([responseFor(page, method, path), action.click()])
  assert.equal(response.status(), status, method + ' ' + path)
  return response
}

async function review(page: Page, initial: RecordDetail, scope: PreviewRequest, calls: readonly RenderedInputs[],
  prior: readonly RenderedInputs[]) {
  await button(page.getByRole('navigation', { name: '实验手记' }), 'AI 整理').click()
  const desk = region(page, 'AI 整理工作区')
  const enabled = desk.getByRole('checkbox', { name: '启用 AI 整理', exact: true })
  const save = button(desk, '保存模型设置')
  await expect(enabled).not.toBeChecked()
  await enabled.check()
  await select(desk, '文字模型').selectOption(scope.modelId)
  const settings: Preferences = await (await click(page, save, 'PATCH', 'preferences')).json()
  assert(settings.aiEnabled && settings.textModelId === scope.modelId)
  const refresh = button(desk, '刷新来源')
  await expect(refresh).toBeEnabled()
  const clear = button(desk, '清空选区')
  if (await clear.isVisible()) await clear.click()
  await refresh.click()
  await expect(refresh).toBeEnabled()
  const source = scope.sourceRefs[0]!
  await select(desk, '已保存的来源').selectOption(source.sourceId + '/' + source.version)
  const text = desk.getByLabel('来源原文', { exact: true })
  await expect(text).toHaveValue(frozen.fullText)
  for (const [i, { locator }] of scope.sourceRefs.entries()) {
    assert(locator.kind === 'text')
    await text.click()
    const selected = await text.evaluate((node: HTMLTextAreaElement, range) => {
      node.setSelectionRange(range.start, range.end)
      return node.value.slice(node.selectionStart, node.selectionEnd)
    }, locator)
    assert.equal(selected, lines[i])
    await expect(desk.getByText('第 ' + (locator.start + 1) + ' 至 ' + locator.end + ' 个字符', { exact: true })).toBeVisible()
    await button(desk, '添加文字片段').click()
    await expect(button(desk, '移除第 ' + (i + 1) + ' 项')).toBeVisible()
  }
  await desk.getByLabel('本次上下文', { exact: true }).fill(scope.context)
  return { ...await reviewTarget(page, desk, initial, scope, calls, prior), enabled, save }
}

async function reviewTarget(page: Page, desk: Locator, initial: RecordDetail, scope: PreviewRequest,
  calls: readonly RenderedInputs[], prior: readonly RenderedInputs[]) {
  await desk.getByRole('button', { name: /^(选择核对记录（可选）|更换核对记录)$/ }).click()
  const picker = page.getByRole('dialog', { name: '选择核对记录' })
  await picker.getByRole('checkbox', { name: new RegExp(body) }).check()
  await button(picker, '核对已选记录').click()
  await expect(picker.getByText(initial.recordId, { exact: true })).toBeVisible()
  await expect(picker.getByText('实验 · 版本 ' + initial.version, { exact: true })).toBeVisible()
  await button(picker, '用这版核对').click()
  const linked = await click(page, button(desk, '核对并关联证据'), 'GET', 'records/' + initial.recordId)
  assert.deepEqual(await linked.json(), initial)
  await expect(desk.getByText('所选证据均已关联，未新增版本。', { exact: true })).toBeVisible()
  const expected = frozen.renderedInputs
  const prepared = await click(page, button(desk, '预览发送内容'), 'POST', 'ai/previews')
  assert.deepEqual(prepared.request().postDataJSON(), scope)
  const ticket: ModelPreview = await prepared.json()
  assert.deepEqual(ticket.renderedInputs, expected)
  const preview = region(desk, '发送预览')
  await expect(preview).toContainText('目标记录第 ' + initial.version + ' 版仅供本系统核对')
  for (const line of lines) await expect(preview.getByText(line, { exact: true })).toBeVisible()
  assert.deepEqual(calls, prior)
  const [reviewed, submit] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' &&
      /^\/api\/v1\/ai\/jobs\/[^/]+\/review$/.test(new URL(r.url()).pathname)),
    click(page, button(preview, '确认发送给模型'), 'POST', 'ai/jobs', 202),
  ])
  assert.deepEqual(submit.request().postDataJSON(), { previewId: ticket.previewId, scopeDigest: ticket.scopeDigest })
  const { jobId } = await submit.json()
  const jobPath = 'ai/jobs/' + jobId
  assert.equal(new URL(reviewed.url()).pathname, '/api/v1/' + jobPath + '/review')
  assert.equal(reviewed.status(), 200)
  assert.deepEqual(reviewed.request().postDataJSON(), scope)
  const result: ModelSuggestions = await reviewed.json()
  assert.equal(result.suggestions.length, 3)
  assert.deepEqual(calls, [...prior, expected])
  const card = desk.getByRole('article').filter({ hasText: '任务编号 ' + jobId })
  await button(card, '对照原文逐项复核').click()
  const evidence = region(card, '原文与转写')
  for (const [i, candidate] of result.suggestions.entries()) {
    assert(!candidate.uncertain && candidate.role === frozen.expectedRolesByInputIndex[i])
    assert.equal(candidate.value, lines[i])
    const ref = scope.sourceRefs[i]!
    assert.deepEqual(candidate.sourceRefs, [ref])
    assert(ref.locator.kind === 'text')
    await select(card, '选择建议').selectOption(candidate.id)
    await expect(evidence.getByRole('figure').getByText(lines[i]!, { exact: true })).toBeVisible()
    await expect(evidence).toContainText('第 ' + ref.version + ' 版 · 原文第 ' +
      (ref.locator.start + 1) + ' 至 ' + ref.locator.end + ' 字')
  }
  await select(card, '选择建议').selectOption(result.suggestions[0]!.id)
  return { card, jobPath, result, expected, ticket }
}

function observe(page: Page, recordId: string) {
  const path = 'records/' + recordId
  const head = () => read<RecordDetail>(page, path)
  const bindings = (version?: number) => read<BindingDetail>(page, path + '/fields' + (version ? '?version=' + version : ''))
  const history = () => read<{ items: Revision[] }>(page, path + '/revisions')
  const writes: string[] = [], dispatches: string[] = []
  function track(request: Request) {
    if (request.method() === 'GET') return
    const path = new URL(request.url()).pathname
    if (/^\/api\/v1\/(ai\/(previews|jobs)|jobs\/[^/]+\/retry)$/.test(path)) dispatches.push(path)
    if (/^\/api\/v1\/(records|record-commands|revisions|workflows|sources)(\/|$)/.test(path) ||
        /\/(adopt|adopt-batch|correct|relation|reject|undo)$/.test(path)) writes.push(path)
  }
  return { head, bindings, history, writes, dispatches, track }
}

async function confirmUndo(page: Page, action: Locator, saved: RecordReceipt, writeKey: string) {
  const revision = 'revisions/' + saved.revisionId
  const [impact, undone] = await Promise.all([
    responseFor(page, 'GET', revision + '/impact'),
    click(page, action, 'POST', revision + '/undo'),
  ])
  assert.equal(impact.status(), 200)
  const summary = await impact.json()
  assert.equal(summary.blocked, null)
  assert.equal(summary.compensationRequired, false)
  assert.deepEqual(summary.targets, [{ id: saved.recordId, baseVersion: saved.version }])
  assert.equal(undone.request().postDataJSON().baseVersion, saved.version)
  assert.equal(undone.request().postDataJSON().preview, summary.preview)
  const undoKey = undone.request().headers()['idempotency-key']
  assert(undoKey && undoKey !== writeKey)
  const { items }: { items: RecordReceipt[] } = await undone.json()
  assert.equal(items.length, 1)
  return { restored: items[0]!, revision }
}

async function selectActuals(page: Page, task: Awaited<ReturnType<typeof review>>, scope: PreviewRequest,
  record: RecordReceipt, fields: Awaited<ReturnType<typeof seed>>['fields']) {
  const { card, jobPath, result } = task
  const options = await click(page, button(card, '核对批量采纳'), 'POST', jobPath + '/fields')
  assert.deepEqual(options.request().postDataJSON(), scope)
  const matrix: ReviewFields = await options.json()
  assert.deepEqual(matrix.target, record)
  assert.equal(matrix.pairs.length, 9)
  const pairs = result.suggestions.map((item, i) => ({ suggestionId: item.id, ...fields[i]! }))
  // The plan is a valid individual match. It must not become a batch choice.
  for (const pair of pairs) assert(matrix.pairs.some(p => p.suggestionId === pair.suggestionId &&
    p.fieldVersionId === pair.fieldVersionId && p.state === 'new'))
  const choices = pairs.slice(0, 2)
  const panel = region(card, '批量采纳')
  const choose = (n: number) => panel.getByRole('checkbox', { name: '选择建议 ' + n, exact: true })
  const destination = (n: number) => select(panel, '建议 ' + n + ' 的目标字段')
  const reasonBox = panel.getByRole('textbox', { name: '批量采纳理由', exact: true })
  const preview = button(panel, '预览批量采纳')
  await expect(panel.getByRole('checkbox')).toHaveCount(2)
  await expect(choose(3)).toHaveCount(0)
  await expect(preview).toBeDisabled()
  for (const [i, choice] of choices.entries()) {
    const n = i + 1
    await expect(choose(n)).not.toBeChecked()
    await expect(destination(n)).toHaveCount(0)
    await choose(n).check()
    await expect(destination(n)).toHaveValue('')
    await destination(n).selectOption(choice.fieldVersionId)
    await expect(destination(n)).toHaveValue(choice.fieldVersionId)
  }
  await expect(preview).toBeDisabled()
  return { panel, choices, reasonBox, preview, destination }
}

export async function checkBatch(page: Page, fixture: Fixture, calls: readonly RenderedInputs[], modelId: string) {
  const prior = structuredClone(calls)
  const { record, fields, scope } = await seed(fixture, modelId)
  const { recordId, runId } = record
  const { head, bindings, history, writes, dispatches, track } = observe(page, recordId)
  const initial = await head(), empty = await bindings()
  assert.equal(initial.revisionId, record.revisionId)
  assert.equal(initial.body, body)
  assert.equal(initial.runId, runId)
  assert.deepEqual(initial.sourceRefs, scope.sourceRefs)
  assert.equal(empty.revisionId, record.revisionId)
  assert.deepEqual(empty.bindings, { fields: fields.toReversed() })
  assert.deepEqual(empty.definitions.map(field => [field.definition.meaning, field.definition.role]),
    [['计划时长', 'planned'], ['实际时长', 'actual'], ['读数时点', 'actual']])
  page.on('request', track)
  try {
    const task = await review(page, initial, scope, calls, prior)
    const { card, jobPath, result, enabled, save, expected } = task
    const decisions = await checkRejection(page, card, scope, result, jobPath, writes)
    assert.deepEqual(await head(), initial)
    assert.deepEqual(await bindings(), empty)
    assert.equal((await history()).items.length, 1)
    assert.deepEqual(calls, [...prior, expected])
    assert.deepEqual(dispatches, ['/api/v1/ai/previews', '/api/v1/ai/jobs'])
    const { panel, choices, reasonBox, preview, destination } = await selectActuals(page, task, scope, record, fields)
    const confirm = region(panel, '确认批量采纳')
    async function inspect(note: string) {
      await reasonBox.fill(note)
      await preview.click()
      await expect(confirm).toContainText(recordId)
      await expect(confirm).toContainText(note)
      for (const [i, choice] of choices.entries()) {
        await expect(confirm.getByText(lines[i]!, { exact: true })).toBeVisible()
        await expect(confirm).toContainText(choice.fieldVersionId)
      }
      await expect(confirm).not.toContainText(lines[2])
      await expect(confirm).not.toContainText(fields[2]!.fieldVersionId)
      assert.deepEqual(writes, decisions)
    }
    await inspect('先核对时点与总时长')
    await button(confirm, '返回修改').click()
    await expect(confirm).toBeHidden()
    await expect(reasonBox).toHaveValue('先核对时点与总时长')
    await expect(card.getByText(/共 3 项，未决 3 项/)).toBeVisible()
    await expect(destination(1)).toHaveValue(fields[0]!.fieldVersionId)
    await expect(destination(2)).toHaveValue(fields[1]!.fieldVersionId)
    assert.deepEqual(await head(), initial)
    assert.deepEqual(await bindings(), empty)
    assert.equal((await history()).items.length, 1)
    await inspect(reason)
    const route = jobPath + '/adopt-batch'
    const adopted = await click(page, button(confirm, '确认批量采纳'), 'POST', route)
    assert.deepEqual(adopted.request().postDataJSON(), { scope, decision: { choices, reason, confirmed: true } })
    const writeKey = adopted.request().headers()['idempotency-key']
    assert(writeKey && /^[0-9a-f-]{36}$/.test(writeKey))
    const saved: RecordReceipt = await adopted.json()
    assert.deepEqual(saved, { recordId, runId, version: 2, revisionId: saved.revisionId })
    assert.notEqual(saved.revisionId, initial.revisionId)
    await expect(panel.getByRole('status')).toHaveText('已批量采纳 2 项 · 第 2 版')
    await expect(card.getByText(/共 3 项，未决 1 项/)).toBeVisible()
    const updated = await head(), current = await bindings()
    assert.deepEqual(updated, { ...initial, ...saved, modifiedAt: updated.modifiedAt })
    const filled = ['10', '25'].map((raw, i) => ({ ...fields[i]!, entry: {
      ...fields[i]!, role: 'actual', runId, status: 'confirmed', disputed: false,
      value: { kind: 'quantity', raw, unit: '分钟' }, evidence: [scope.sourceRefs[i]!],
    } }))
    assert.deepEqual(current, { ...empty, version: 2, revisionId: saved.revisionId,
      bindings: { fields: [fields[2], filled[1], filled[0]] } })
    assert.deepEqual(await bindings(1), empty)
    const undo = button(panel, '撤销本次批量采纳')
    await undo.click()
    await button(panel, '取消批量撤销').click()
    await expect(undo).toBeVisible()
    assert.deepEqual(await bindings(), current)
    assert.deepEqual(writes, [...decisions, '/api/v1/' + route])
    await undo.click()
    const { revision, restored } = await confirmUndo(page, button(panel, '确认撤销批量采纳'), saved, writeKey)
    assert.deepEqual(restored, { recordId, runId, version: 3, revisionId: restored.revisionId })
    assert(![saved.revisionId, record.revisionId].includes(restored.revisionId))
    await expect(panel.getByRole('status')).toHaveText('已撤销本次批量采纳 · 第 3 版')
    await expect(card.getByText(/共 3 项，未决 3 项/)).toBeVisible()
    const latest = await head()
    assert.deepEqual(latest, { ...initial, ...restored, modifiedAt: latest.modifiedAt })
    assert.deepEqual(await bindings(), { ...empty, version: 3, revisionId: restored.revisionId })
    assert.deepEqual(await bindings(1), empty)
    assert.deepEqual(await bindings(2), current)
    const revisions = (await history()).items
    assert.deepEqual(revisions.map(row => row.action), ['create', 'edit', 'undo'])
    assert.deepEqual(revisions.map(row => row.snapshot), [initial, updated, latest])
    assert.equal(revisions[1]!.reason, reason)
    assert.equal(revisions[2]!.undoes, saved.revisionId)
    await enabled.uncheck()
    const off: Preferences = await (await click(page, save, 'PATCH', 'preferences')).json()
    assert.equal(off.aiEnabled, false)
    assert.deepEqual(calls, [...prior, expected])
    assert.deepEqual(dispatches, ['/api/v1/ai/previews', '/api/v1/ai/jobs'])
    assert.deepEqual(writes, [...decisions, '/api/v1/' + route, '/api/v1/' + revision + '/undo'])
    return { latest, fields, scope, revisions, empty, current }
  } finally { page.off('request', track) }
}

// Select the same three ranges again, this time explicitly targeting the
// post-undo revision. No second run or additional model fixture is needed.
export async function checkCorrection(page: Page, timed: Awaited<ReturnType<typeof checkBatch>>,
  calls: readonly RenderedInputs[]) {
  const prior = structuredClone(calls)
  const { latest, fields } = timed
  const { recordId, runId, version, revisionId } = latest
  assert.equal(version, 3)
  const scope: PreviewRequest = { ...timed.scope, targetVersions: [{ recordId, version }] }
  const { head, bindings, history, writes, dispatches, track } = observe(page, recordId)
  const before = await bindings()
  assert.deepEqual(before, { ...timed.empty, version, revisionId })
  const ref = scope.sourceRefs[1]!
  assert(ref.locator.kind === 'text')
  const { start, end } = ref.locator
  const path = 'sources/' + ref.sourceId
  const original = await read<SourceDetail>(page, path + '?version=' + ref.version)
  assert(original.source.kind === 'text' && original.version === 2)
  assert.equal(original.source.text, frozen.fullText)
  assert.equal(Array.from(original.source.text).slice(start, end).join(''), '本次共 25 分钟')
  page.on('request', track)
  try {
    const { card, jobPath, result, enabled, save, expected } = await review(page, latest, scope, calls, prior)
    const suggestionId = result.suggestions[1]!.id
    const { fieldVersionId } = fields[1]!
    const suggestions = select(card, '选择建议')
    const panel = region(card, '核对目标字段')
    async function selectDuration() {
      await suggestions.selectOption(suggestionId)
      await expect(suggestions).toHaveValue(suggestionId)
      const options = await click(page, button(panel, '核对目标字段'), 'POST', jobPath + '/fields')
      assert.deepEqual(options.request().postDataJSON(), scope)
      const matrix: ReviewFields = await options.json()
      assert.deepEqual(matrix.target, { recordId, runId, version, revisionId })
      assert(matrix.pairs.some(p => p.suggestionId === suggestionId &&
        p.fieldVersionId === fieldVersionId && p.state === 'new'))
      await select(panel, '比对字段').selectOption(fieldVersionId)
    }
    await selectDuration()
    const raw = '24.0050'
    const note = '计时记录经人工复核，更正本次总时长，原文保留'
    const confirm = region(panel, '确认人工更正')
    async function verifyValues(area: Locator) {
      await expect(area).toBeVisible()
      await expect(area).toContainText('实际时长 · 实际操作 · 第 3 版')
      await expect(area).toContainText('材料 2 · 第 2 版 · 原文第 ' + (start + 1) + ' 至 ' + end + ' 字')
      await expect(area).toContainText('原文　' + lines[1])
      await expect(area).toContainText('建议值　' + lines[1])
      await expect(area).toContainText('人工更正值　' + raw + ' 分钟')
      await expect(area).toContainText('更正理由　' + note)
    }
    async function prepare(switchPending: boolean) {
      await button(panel, '人工更正').click()
      const editor = region(panel, '人工更正字段')
      const value = editor.getByRole('textbox', { name: '更正值', exact: true })
      const reason = editor.getByRole('textbox', { name: '更正理由', exact: true })
      const preview = button(editor, '预览更正')
      await expect(value).toHaveValue('')
      await expect(reason).toHaveValue('')
      await value.fill(raw)
      await expect(preview).toBeDisabled()
      await reason.fill(note)
      if (switchPending) {
        await button(card, '下一个未决项').click()
        await expect(suggestions).toHaveValue(result.suggestions[2]!.id)
        await expect(editor).toBeHidden()
        await selectDuration()
        await button(panel, '人工更正').click()
        await expect(value).toHaveValue(raw)
        await expect(reason).toHaveValue(note)
        await expect(confirm).toBeHidden()
        await expect(preview).toBeEnabled()
        await expect(card.getByText(/共 3 项，未决 3 项/)).toBeVisible()
        assert.deepEqual(await head(), latest)
        assert.deepEqual(writes, [])
      }
      await preview.click()
      await verifyValues(confirm)
      assert.deepEqual(writes, [])
    }
    await prepare(true)
    await button(confirm, '取消更正').click()
    await expect(confirm).toBeHidden()
    await expect(card.getByText(/共 3 项，未决 3 项/)).toBeVisible()
    assert.deepEqual(await head(), latest)
    assert.deepEqual(await bindings(), before)
    assert.deepEqual((await history()).items, timed.revisions)
    await prepare(false)
    const route = jobPath + '/correct'
    const change = await click(page, button(confirm, '确认写入更正'), 'POST', route)
    assert.deepEqual(change.request().postDataJSON(), {
      scope, decision: { action: 'correct', suggestionId, fieldVersionId, raw, reason: note, confirmed: true },
    })
    const writeKey = change.request().headers()['idempotency-key']
    assert(writeKey && /^[0-9a-f-]{36}$/.test(writeKey))
    const saved: RecordReceipt = await change.json()
    assert.deepEqual(saved, { recordId, runId, version: 4, revisionId: saved.revisionId })
    assert.notEqual(saved.revisionId, revisionId)
    const receipt = region(panel, '写入回执')
    await expect(receipt.getByRole('status')).toHaveText('已人工更正 · 第 4 版')
    await verifyValues(receipt)
    await receipt.getByText('核对版本和来源编号', { exact: true }).click()
    await expect(receipt.getByText('原修订 ' + revisionId, { exact: true })).toBeVisible()
    await expect(receipt.getByText('字段版本 ' + fieldVersionId, { exact: true })).toBeVisible()
    await expect(receipt.getByText('建议 ' + suggestionId, { exact: true })).toBeVisible()
    await expect(receipt.getByText('来源 ' + ref.sourceId + ' · 第 2 版 · 原文第 ' +
      (start + 1) + ' 至 ' + end + ' 字', { exact: true })).toBeVisible()
    await expect(receipt).toContainText(saved.revisionId)
    await expect(card.getByText(/共 3 项，未决 2 项/)).toBeVisible()
    const corrected = await head(), stored = await bindings()
    assert.deepEqual(corrected, { ...latest, ...saved, modifiedAt: corrected.modifiedAt })
    assert.deepEqual(stored, { ...before, version: 4, revisionId: saved.revisionId,
      bindings: { fields: [fields[2], { fieldVersionId, entry: {
        fieldVersionId, role: 'actual', runId, status: 'confirmed', disputed: false,
        value: { kind: 'quantity', raw, unit: '分钟' }, evidence: [ref],
      } }, fields[0]] } })
    assert.deepEqual(await read(page, path), original)
    const undo = button(receipt, '撤销本次写入')
    await undo.click()
    await button(receipt, '取消撤销').click()
    assert.deepEqual(await bindings(), stored)
    assert.deepEqual(writes, ['/api/v1/' + route])
    await undo.click()
    const { revision, restored } = await confirmUndo(page, button(receipt, '确认撤销写入'), saved, writeKey)
    assert.deepEqual(restored, { recordId, runId, version: 5, revisionId: restored.revisionId })
    assert(![saved.revisionId, revisionId].includes(restored.revisionId))
    await expect(receipt.getByRole('status')).toHaveText('已撤销本次写入 · 第 5 版')
    await expect(receipt).toContainText(restored.revisionId)
    await expect(card.getByText(/共 3 项，未决 3 项/)).toBeVisible()
    const after = await head()
    assert.deepEqual(after, { ...latest, ...restored, modifiedAt: after.modifiedAt })
    assert.deepEqual(await bindings(), { ...before, version: 5, revisionId: restored.revisionId })
    for (const snapshot of [timed.empty, timed.current, before, stored]) {
      assert.deepEqual(await bindings(snapshot.version), snapshot)
    }
    const revisions = (await history()).items
    assert.deepEqual(revisions.slice(0, 3), timed.revisions)
    assert.deepEqual(revisions.slice(3).map(row => row.action), ['edit', 'undo'])
    assert.deepEqual(revisions.slice(3).map(row => row.snapshot), [corrected, after])
    assert.equal(revisions[3]!.reason, '人工更正：' + note)
    assert.equal(revisions[4]!.undoes, saved.revisionId)
    assert.deepEqual(await read(page, path), original)
    await enabled.uncheck()
    const off: Preferences = await (await click(page, save, 'PATCH', 'preferences')).json()
    assert.equal(off.aiEnabled, false)
    assert.deepEqual(calls, [...prior, expected])
    assert.deepEqual(dispatches, ['/api/v1/ai/previews', '/api/v1/ai/jobs'])
    assert.deepEqual(writes, ['/api/v1/' + route, '/api/v1/' + revision + '/undo'])
  } finally { page.off('request', track) }
}

// Continue the same empty post-undo record with the original AC24 material.
// A stale job may point to the picker, but cannot update its own target or send again.
export async function checkPlanResume(page: Page, timed: Awaited<ReturnType<typeof checkBatch>>,
  calls: readonly RenderedInputs[]) {
  const prior = structuredClone(calls)
  const { fields } = timed
  const { recordId, runId } = timed.latest
  assert(runId)
  const { head, bindings, history, writes, dispatches, track } = observe(page, recordId)
  const initial = await head(), before = await bindings(), original = (await history()).items
  assert.equal(initial.version, 5)
  assert.equal(original.length, 5)
  assert.deepEqual(original[4]!.snapshot, initial)
  assert.deepEqual(before, { ...timed.empty, version: 5, revisionId: initial.revisionId })
  const scope: PreviewRequest = { ...timed.scope, targetVersions: [{ recordId, version: 5 }] }
  const desk = region(page, 'AI 整理工作区')
  const dispatch = ['/api/v1/ai/previews', '/api/v1/ai/jobs']
  page.on('request', track)
  try {
    const first = await review(page, initial, scope, calls, prior)
    const { panel, choices, reasonBox, preview } = await selectActuals(page, first, scope,
      { recordId, runId, version: 5, revisionId: initial.revisionId }, fields)
    await reasonBox.fill(reason)
    await preview.click()
    const confirm = region(panel, '确认批量采纳')
    await expect(confirm).toContainText(recordId)
    await expect(confirm).not.toContainText(lines[2])
    assert.deepEqual(writes, [])
    const batchPath = first.jobPath + '/adopt-batch'
    const batch = await click(page, button(confirm, '确认批量采纳'), 'POST', batchPath)
    assert.deepEqual(batch.request().postDataJSON(), { scope, decision: { choices, reason, confirmed: true } })
    const batchKey = batch.request().headers()['idempotency-key']
    assert(batchKey)
    const saved: RecordReceipt = await batch.json()
    assert.deepEqual(saved, { recordId, runId, version: 6, revisionId: saved.revisionId })
    const batchStatus = panel.getByRole('status')
    await expect(batchStatus).toHaveText('已批量采纳 2 项 · 第 6 版')
    await expect(first.card.getByText(/共 3 项，未决 1 项/)).toBeVisible()
    const updated = await head(), actuals = await bindings()
    assert.deepEqual(updated, { ...initial, ...saved, modifiedAt: updated.modifiedAt })
    // Version 2 independently checked 10 and 25, including their roles, run and exact text spans.
    assert.deepEqual(actuals, { ...timed.current, version: 6, revisionId: saved.revisionId })

    await button(first.card, '下一个未决项').click()
    await expect(select(first.card, '选择建议')).toHaveValue(first.result.suggestions[2]!.id)
    const old = region(first.card, '核对目标字段')
    const blocked = await click(page, button(old, '核对目标字段'), 'POST', first.jobPath + '/fields', 409)
    assert.deepEqual(blocked.request().postDataJSON(), scope)
    assert.equal((await blocked.json()).error.code, 'VERSION_CONFLICT')
    await expect(old.getByRole('alert')).toContainText('旧版建议不会覆盖最新记录')
    await expect(button(old, '采纳到记录')).toHaveCount(0)
    await button(old, '返回工作台选择核对记录').click()
    await expect(button(desk, '更换核对记录')).toBeFocused()
    await expect(page.getByRole('dialog', { name: '选择核对记录' })).toHaveCount(0)
    await expect(desk.getByLabel('本次上下文', { exact: true })).toHaveValue(scope.context)
    await expect(desk.getByText('核对目标　' + body + ' · 第 5 版', { exact: true })).toBeVisible()
    await expect(batchStatus).toHaveText('已批量采纳 2 项 · 第 6 版')
    assert.deepEqual(await head(), updated)
    assert.deepEqual(await bindings(), actuals)
    assert.deepEqual(dispatches, dispatch)
    assert.deepEqual(writes, ['/api/v1/' + batchPath])

    const nextScope = { ...scope, targetVersions: [{ recordId, version: 6 }] }
    const next = await reviewTarget(page, desk, updated, nextScope, calls, [...prior, first.expected])
    assert.notEqual(next.ticket.previewId, first.ticket.previewId)
    assert.notEqual(next.ticket.scopeDigest, first.ticket.scopeDigest)
    assert.notEqual(next.jobPath, first.jobPath)
    const suggestionId = next.result.suggestions[2]!.id
    const { fieldVersionId } = fields[2]!
    await select(next.card, '选择建议').selectOption(suggestionId)
    const target = region(next.card, '核对目标字段')
    const options = await click(page, button(target, '核对目标字段'), 'POST', next.jobPath + '/fields')
    assert.deepEqual(options.request().postDataJSON(), nextScope)
    const matrix: ReviewFields = await options.json()
    assert.deepEqual(matrix.target, saved)
    assert.equal(matrix.pairs.length, 9)
    for (const [i, item] of next.result.suggestions.entries()) {
      for (const [j, field] of fields.entries()) {
        const state = i !== j ? 'manual' : i === 2 ? 'new' : 'same'
        assert(matrix.pairs.some(p => p.suggestionId === item.id &&
          p.fieldVersionId === field.fieldVersionId && p.state === state))
      }
    }
    await select(target, '比对字段').selectOption(fieldVersionId)
    await button(target, '采纳到记录').click()
    const choice = region(target, '确认写入记录')
    const ref = scope.sourceRefs[2]!
    assert(ref.locator.kind === 'text')
    await expect(choice).toContainText('计划时长 · 计划 · 第 6 版')
    await expect(choice).toContainText('建议值　下次计划 30 分钟')
    await expect(choice).toContainText('材料 3 · 第 2 版 · 原文第 ' + (ref.locator.start + 1) + ' 至 ' + ref.locator.end + ' 字')
    const note = '下次计划单独核对，未实际执行'
    await expect(button(choice, '确认采纳')).toBeDisabled()
    await choice.getByLabel('写入理由').fill(note)
    assert.deepEqual(await bindings(), actuals)
    assert.deepEqual(writes, ['/api/v1/' + batchPath])
    const path = next.jobPath + '/adopt'
    const adoption = await click(page, button(choice, '确认采纳'), 'POST', path)
    assert.deepEqual(adoption.request().postDataJSON(), {
      scope: nextScope, decision: { suggestionId, fieldVersionId, action: 'accept', reason: note },
    })
    const planKey = adoption.request().headers()['idempotency-key']
    assert(planKey && planKey !== batchKey)
    const final: RecordReceipt = await adoption.json()
    assert.deepEqual(final, { recordId, runId, version: 7, revisionId: final.revisionId })
    assert.equal(new Set([initial.revisionId, saved.revisionId, final.revisionId]).size, 3)
    await expect(region(target, '写入回执').getByRole('status')).toHaveText('已采纳到记录 · 第 7 版')
    await expect(batchStatus).toHaveText('已批量采纳 2 项 · 第 6 版')
    const latest = await head(), complete = await bindings()
    assert.deepEqual(latest, { ...updated, ...final, modifiedAt: latest.modifiedAt })
    const plan = { fieldVersionId, entry: {
      fieldVersionId, role: 'planned', status: 'confirmed', disputed: false,
      value: { kind: 'quantity', raw: '30', unit: '分钟' }, evidence: [ref],
    } }
    assert.deepEqual(complete, { ...actuals, version: 7, revisionId: final.revisionId,
      bindings: { fields: [plan, ...actuals.bindings!.fields.slice(1)] } })
    for (const row of [before, actuals, complete]) assert.deepEqual(await bindings(row.version), row)
    const revisions = (await history()).items
    assert.deepEqual(revisions.slice(0, 5), original)
    assert.deepEqual(revisions.slice(5).map(row => [row.action, row.reason, row.snapshot]),
      [['edit', reason, updated], ['edit', note, latest]])
    await first.enabled.uncheck()
    const off: Preferences = await (await click(page, first.save, 'PATCH', 'preferences')).json()
    assert.equal(off.aiEnabled, false)
    assert.deepEqual(calls, [...prior, first.expected, next.expected])
    assert.deepEqual(dispatches, [...dispatch, ...dispatch])
    assert.deepEqual(writes, ['/api/v1/' + batchPath, '/api/v1/' + path])
  } finally { page.off('request', track) }
}
