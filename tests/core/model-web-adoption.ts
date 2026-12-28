import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { expect, type Locator, type Page, type Request } from '@playwright/test'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { ModelPreview, PreviewRequest, RenderedInputs, SelectedSource } from '../../contracts/model-preview.ts'
import type { ModelSuggestions } from '../../contracts/model-suggestions.ts'
import type { BindingDetail } from '../../contracts/record-bindings.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import { isRejectionReceipt, type RejectionReceipt } from '../../contracts/review-rejections.ts'
import type { sourceFixture } from './source-fixture.ts'

export const observation = '试样呈淡蓝色'
const context = '只核对选中的观察原文'
const body = '仅供本机保存的观察条目'
const reason = '目视核对所选片段与原始观察一致'
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })

async function exchange(page: Page, action: Locator, method: string, path: string, status = 200) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname === '/api/v1/' + path),
    action.click(),
  ])
  assert.equal(response.status(), status, method + ' ' + path)
  return response
}

// Read the public record API from the same signed-in browser. A successful
// adoption response or a local change in the review panel alone is insufficient.
async function read<T>(page: Page, path: string): Promise<T> {
  return page.evaluate(async path => {
    const reply = await fetch('/api/v1/' + path, { cache: 'no-store' })
    if (reply.status !== 200) throw new Error('Cannot read record revision: ' + reply.status)
    return reply.json()
  }, path)
}

// The AC24 job already has three suggestions. Reject and reopen the first
// one before it participates in the original two-item adoption.
export async function checkRejection(page: Page, card: Locator, scope: PreviewRequest, result: ModelSuggestions,
  jobPath: string, writes: readonly string[]) {
  const [first, second] = result.suggestions
  const ref = scope.sourceRefs[0]!
  assert(first && second && first.role === 'timepoint' && first.value === '第 10 分钟读数')
  assert(ref.locator.kind === 'text' && ref.version === 2)
  assert.deepEqual(first.sourceRefs, [ref])
  // The user chose a record for this job. The adapter did not name a
  // destination for this suggestion, so the receipt must not invent one.
  assert.equal(scope.targetVersions.length, 1)
  assert.equal(scope.targetVersions[0]!.version, 1)
  assert.equal(first.targetRef, undefined)
  const picker = card.getByRole('combobox', { name: '选择建议', exact: true })
  const position = '第 2 版 · 原文第 ' + (ref.locator.start + 1) + ' 至 ' + ref.locator.end + ' 字'
  const area = card.getByRole('region', { name: '单项拒绝', exact: true })
  const prompt = area.getByRole('region', { name: '确认拒绝建议', exact: true })
  const input = prompt.getByLabel('拒绝理由', { exact: true })
  const pending = (count: number) => card.getByText('共 3 项，未决 ' + count + ' 项')
  const reject = button(area, '拒绝此建议')
  const note = '暂不采纳时点，先核对计时起点'
  const reconsider = '已核对计时起点，恢复逐项核对'
  await expect(picker).toHaveValue(first.id)
  await expect(pending(3)).toBeVisible()
  await reject.click()
  await expect(button(prompt, '确认拒绝')).toBeDisabled()
  await input.fill('仅检查预览，取消后不应保留')
  await button(prompt, '取消拒绝').click()
  await expect(prompt).toBeHidden()
  await expect(pending(3)).toBeVisible()
  await reject.click()
  await expect(input).toHaveValue('')
  await expect(prompt.getByRole('figure')).toContainText(first.value)
  await expect(prompt).toContainText('材料 1 · ' + position)
  await expect(prompt).toContainText('未指定目标记录')
  await input.fill(note)
  assert.deepEqual(writes, [])
  const path = jobPath + '/reject'
  const response = await exchange(page, button(prompt, '确认拒绝'), 'POST', path)
  assert.deepEqual(response.request().postDataJSON(), {
    scope, decision: { suggestionId: first.id, reason: note, confirmed: true },
  })
  const operation = response.request().headers()['idempotency-key']
  assert(operation && /^[0-9a-f-]{36}$/.test(operation))
  const saved: unknown = await response.json()
  assert(isRejectionReceipt(saved))
  const { rejectionId, recordedAt } = saved
  assert.deepEqual(saved, {
    rejectionId, recordedAt, origin: { jobId: jobPath.slice('ai/jobs/'.length), suggestionId: first.id },
    reason: note, basis: { sourceRefs: [ref], targetRef: null }, reversal: null,
  })
  const receipt = card.getByRole('region', { name: '拒绝回执', exact: true })
  await expect(receipt.getByRole('status')).toHaveText('已拒绝此建议')
  await expect(pending(2)).toBeVisible()
  await picker.selectOption(second.id)
  await expect(picker).toHaveValue(second.id)
  await expect(receipt).toBeHidden()
  await expect(reject).toBeVisible()
  await picker.selectOption(first.id)
  await expect(receipt).toContainText(rejectionId)
  await expect(receipt).toContainText(note)
  await expect(receipt).toContainText(recordedAt)
  await expect(pending(2)).toBeVisible()

  async function checkHistory(decision: RejectionReceipt) {
    const list = page.getByRole('region', { name: '拒绝历史', exact: true })
    const history = await exchange(page, button(list, '查看拒绝历史'), 'POST', 'review/rejections/history')
    assert.deepEqual(history.request().postDataJSON(), {})
    assert.deepEqual(await history.json(), { items: [decision], next: null })
    const row = list.getByRole('article', { name: '拒绝记录 1', exact: true })
    const state = decision.reversal ? '已撤销拒绝' : '已拒绝'
    await expect(row.getByRole('heading', { name: state, exact: true })).toBeVisible()
    await expect(row).toContainText('拒绝理由　' + note)
    await expect(row).toContainText(position)
    await expect(row).toContainText(ref.sourceId)
    await expect(row).toContainText('建议未指定目标记录')
    await expect(button(row, '撤销拒绝')).toHaveCount(0)
    if (decision.reversal) await expect(row).toContainText('撤销理由　' + reconsider)
    else await expect(row).toContainText('请回到本页的原任务卡撤销拒绝')
    await button(list, '收起拒绝历史').click()
    await expect(row).toBeHidden()
  }
  await checkHistory(saved)
  await button(area, '撤销拒绝').click()
  const undo = area.getByRole('region', { name: '确认撤销拒绝', exact: true })
  await expect(button(undo, '确认撤销拒绝')).toBeDisabled()
  await undo.getByLabel('撤销理由', { exact: true }).fill(reconsider)
  assert.deepEqual(writes, ['/api/v1/' + path])
  const undoPath = 'review/rejections/' + rejectionId + '/undo'
  const reversed = await exchange(page, button(undo, '确认撤销拒绝'), 'POST', undoPath)
  assert.deepEqual(reversed.request().postDataJSON(), { reason: reconsider, confirmed: true })
  const undoKey = reversed.request().headers()['idempotency-key']
  assert(undoKey && /^[0-9a-f-]{36}$/.test(undoKey) && undoKey !== operation)
  const reopened: unknown = await reversed.json()
  assert(isRejectionReceipt(reopened) && reopened.reversal)
  assert.deepEqual(reopened, { ...saved, reversal: { reason: reconsider, recordedAt: reopened.reversal.recordedAt } })
  await expect(receipt.getByRole('status')).toHaveText('已撤销拒绝')
  await expect(receipt).toContainText(reconsider)
  await expect(pending(3)).toBeVisible()
  await expect(reject).toBeVisible()

  await checkHistory(reopened)
  const expected = ['/api/v1/' + path, '/api/v1/' + undoPath]
  assert.deepEqual(writes, expected)
  return expected
}

export async function checkAdoption(page: Page, fixture: Awaited<ReturnType<typeof sourceFixture>>,
  calls: RenderedInputs[], material: { source: SourceReceipt, fieldVersionId: string, sourceText: string, modelId: string }) {
  const { source, fieldVersionId, sourceText, modelId } = material
  assert(sourceText.endsWith(observation))
  const end = Array.from(sourceText).length
  const start = end - Array.from(observation).length
  const ref: SelectedSource = { sourceId: source.sourceId, version: source.version,
    locator: { kind: 'text', start, end } }
  const original = { fields: [{ fieldVersionId }] }
  // Seed only an empty target. Even the exact evidence link must come from
  // a separate, visible confirmation in the signed-in browser.
  const seed = await fixture.app.inject({ method: 'POST', url: '/api/v1/records',
    headers: { origin: fixture.origin, cookie: fixture.alpha.cookie, 'x-csrf-token': fixture.alpha.csrf,
      'idempotency-key': randomUUID() },
    payload: { record: { kind: 'note', body }, bindings: original },
  })
  assert.equal(seed.statusCode, 201)
  const created = seed.json<RecordReceipt>()
  const { recordId } = created
  assert.equal(created.version, 1)
  const path = 'records/' + recordId
  const fields = (suffix = '') => read<BindingDetail>(page, path + '/fields' + suffix)
  const head = () => read<RecordDetail>(page, path)
  const unlinked = await head()
  const firstFields = await fields()
  assert.equal(unlinked.version, 1)
  assert.equal(unlinked.revisionId, created.revisionId)
  assert.deepEqual(unlinked.sourceRefs, [])
  assert.equal(unlinked.body, body)
  assert.equal(firstFields.revisionId, created.revisionId)
  assert.deepEqual(firstFields.bindings, original)
  assert.equal(calls.length, 1)
  const prior = structuredClone(calls[0]!)
  const references = '/api/v1/record-commands'
  const writes: string[] = []
  const modelPosts: string[] = []
  function count(request: Request) {
    const url = new URL(request.url()).pathname
    if (request.method() === 'PATCH' && url === '/api/v1/' + path) writes.push(url)
    if (request.method() !== 'POST') return
    if (url === references || /\/(adopt|undo)$/.test(url)) writes.push(url)
    if (/^\/api\/v1\/(ai\/(previews|jobs)|jobs\/[^/]+\/retry)$/.test(url)) modelPosts.push(url)
  }
  page.on('request', count)

  await button(page.getByRole('navigation', { name: '实验手记' }), 'AI 整理').click()
  const enabled = page.getByRole('checkbox', { name: '启用 AI 整理', exact: true })
  await expect(enabled).not.toBeChecked()
  await enabled.check()
  await exchange(page, button(page, '保存模型设置'), 'PATCH', 'preferences')
  await button(page, '清空选区').click()
  await page.getByRole('combobox', { name: '已保存的来源', exact: true }).selectOption(source.sourceId + '/' + source.version)
  const text = page.getByLabel('来源原文', { exact: true })
  await expect(text).toHaveValue(sourceText)
  // Select across the actual textarea's UTF-16 / code point boundary after 🧪.
  await text.click()
  const selection = await text.evaluate((node: HTMLTextAreaElement, expected) => {
    node.setSelectionRange(node.value.length - expected.length, node.value.length)
    return node.value.slice(node.selectionStart, node.selectionEnd)
  }, observation)
  assert.equal(selection, observation)
  await expect(page.getByText('第 ' + (start + 1) + ' 至 ' + end + ' 个字符',
    { exact: true })).toBeVisible()
  await button(page, '添加文字片段').click()
  await page.getByLabel('本次上下文', { exact: true }).fill(context)
  async function chooseTarget(version: number) {
    await button(page, '更换核对记录').click()
    const picker = page.getByRole('dialog', { name: '选择核对记录' })
    await picker.getByRole('checkbox', { name: new RegExp(body) }).check()
    await button(picker, '核对已选记录').click()
    await expect(picker.getByText(recordId, { exact: true })).toBeVisible()
    await expect(picker.getByText('手记 · 版本 ' + version, { exact: true })).toBeVisible()
    await button(picker, '用这版核对').click()
    await expect(page.getByText('核对目标 ' + body + ' · 第 ' + version + ' 版', { exact: true })).toBeVisible()
  }

  await chooseTarget(1)
  const checkLink = button(page, '核对并关联证据')
  const link = page.getByRole('region', { name: '关联证据', exact: true })
  const prepare = button(page, '预览发送内容')
  async function checkMissing() {
    const check = await exchange(page, checkLink, 'GET', path)
    assert.deepEqual(await check.json(), unlinked)
    await expect(link.getByText('目标第 1 版缺少 1 处证据', { exact: true })).toBeVisible()
    await expect(link.getByText('来源 ' + source.sourceId, { exact: true })).toBeVisible()
    await expect(link.getByText('材料 1 · 第 ' + source.version + ' 版 · 原文第 ' + (start + 1) + ' 至 ' + end + ' 字',
      { exact: true })).toBeVisible()
    await expect(prepare).toBeDisabled()
    await expect(button(page, '确认发送给模型')).toHaveCount(0)
    assert.deepEqual(await head(), unlinked)
    assert.deepEqual(writes, [])
    assert.deepEqual(modelPosts, [])
    assert.deepEqual(calls, [prior])
  }
  await checkMissing()
  await button(link, '取消关联').click()
  await expect(link).toHaveCount(0)
  await expect(prepare).toBeEnabled()
  assert.deepEqual(await head(), unlinked)
  assert.deepEqual(await fields(), firstFields)
  assert.deepEqual(writes, [])

  await checkMissing()
  const [command, verification] = await Promise.all([
    exchange(page, button(link, '确认关联证据'), 'POST', 'record-commands'),
    page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/' + path),
  ])
  assert.deepEqual(command.request().postDataJSON(), {
    action: 'reference', targets: [{ id: recordId, baseVersion: 1 }], sourceRefs: [ref],
  })
  const { items: linked } = await command.json()
  assert.equal(linked.length, 1)
  const target: RecordReceipt = linked[0]
  assert.equal(target.recordId, recordId)
  assert.equal(target.version, 2)
  assert.notEqual(target.revisionId, created.revisionId)
  assert.equal(verification.status(), 200)
  await expect(page.getByText('已关联 1 处证据，已核对第 2 版。', { exact: true })).toBeVisible()
  await expect(prepare).toBeDisabled()
  const before = await head()
  assert.deepEqual(await verification.json(), before)
  assert.deepEqual(before, { ...unlinked, ...target, sourceRefs: [ref], modifiedAt: before.modifiedAt })
  const linkedFields = await fields()
  assert.equal(linkedFields.revisionId, target.revisionId)
  assert.deepEqual(linkedFields.bindings, original)
  assert.deepEqual(writes, [references])

  // Selecting the new version is a user action. Rechecking an exact link
  // must not create an empty revision, open a preview or dispatch a job.
  await chooseTarget(2)
  const recheck = await exchange(page, checkLink, 'GET', path)
  assert.deepEqual(await recheck.json(), before)
  await expect(page.getByText('所选证据均已关联，未新增版本。', { exact: true })).toBeVisible()
  await expect(button(page, '确认关联证据')).toHaveCount(0)
  await expect(prepare).toBeEnabled()
  assert.deepEqual(await head(), before)
  assert.deepEqual(writes, [references])
  assert.deepEqual(modelPosts, [])
  assert.deepEqual(calls, [prior])
  const scope = { modelId, sourceRefs: [ref], targetVersions: [{ recordId, version: 2 }], context }
  const expected = { context, items: [{ kind: 'text', text: observation }] }
  const preview = await exchange(page, prepare, 'POST', 'ai/previews')
  assert.deepEqual(preview.request().postDataJSON(), scope)
  const ticket: ModelPreview = await preview.json()
  assert.deepEqual(ticket.renderedInputs, expected)
  assert.deepEqual(modelPosts, ['/api/v1/ai/previews'])
  assert.deepEqual(calls, [prior])
  const [submit, reviewed] = await Promise.all([
    exchange(page, button(page, '确认发送给模型'), 'POST', 'ai/jobs', 202),
    page.waitForResponse(r => r.request().method() === 'POST' &&
      /^\/api\/v1\/ai\/jobs\/[^/]+\/review$/.test(new URL(r.url()).pathname)),
  ])
  assert.deepEqual(submit.request().postDataJSON(), { previewId: ticket.previewId, scopeDigest: ticket.scopeDigest })
  const { jobId } = await submit.json()
  const jobPath = 'ai/jobs/' + jobId
  assert.equal(new URL(reviewed.url()).pathname, '/api/v1/' + jobPath + '/review')
  assert.equal(reviewed.status(), 200)
  assert.deepEqual(reviewed.request().postDataJSON(), scope)
  const result: ModelSuggestions = await reviewed.json()
  assert.equal(result.suggestions.length, 1)
  const [candidate] = result.suggestions
  assert(candidate && !candidate.uncertain && candidate.role === 'observation')
  assert.equal(candidate.value, observation)
  assert.deepEqual(candidate.sourceRefs, [ref])
  const suggestionId = candidate.id
  const card = page.getByRole('article').filter({ hasText: '任务编号 ' + jobId })
  await button(card, '对照原文逐项复核').click()
  assert.deepEqual(calls, [prior, expected])
  const options = await exchange(page, button(card, '核对目标字段'), 'POST', jobPath + '/fields')
  assert.deepEqual(options.request().postDataJSON(), scope)
  const matrix = await options.json()
  assert.deepEqual(matrix.target, target)
  assert.equal(matrix.pairs.length, 1)
  assert.deepEqual(matrix.pairs[0], { suggestionId, fieldVersionId, state: 'new' })
  const panel = card.getByRole('region', { name: '核对目标字段' })
  await panel.getByLabel('比对字段').selectOption(fieldVersionId)
  await button(panel, '采纳到记录').click()
  const choice = page.getByRole('region', { name: '确认写入记录' })
  await choice.getByLabel('写入理由').fill(reason)
  assert.deepEqual(await head(), before)
  assert.deepEqual(writes, [references])
  const adoption = await exchange(page, button(choice, '确认采纳'), 'POST', jobPath + '/adopt')
  assert.deepEqual(adoption.request().postDataJSON(), {
    scope, decision: { suggestionId, fieldVersionId, action: 'accept', reason },
  })
  const saved: RecordReceipt = await adoption.json()
  assert.equal(saved.recordId, recordId)
  assert.equal(saved.version, 3)
  assert.notEqual(saved.revisionId, target.revisionId)
  await expect(panel.getByText('已采纳到记录 · 第 3 版', { exact: true })).toBeVisible()
  await expect(card.getByText(/共 1 项，未决 0 项/)).toBeVisible()
  const adopted = await head()
  assert.deepEqual(adopted, { ...before, ...saved, modifiedAt: adopted.modifiedAt })
  const current = await fields()
  assert.equal(current.revisionId, saved.revisionId)
  assert.deepEqual(current.bindings, { fields: [{ fieldVersionId, entry: {
    fieldVersionId, role: 'observation', status: 'confirmed', disputed: false,
    value: { kind: 'text', raw: observation }, evidence: [ref],
  } }] })

  const revision = 'revisions/' + saved.revisionId
  await button(panel, '撤销本次写入').click()
  assert.deepEqual(await head(), adopted)
  assert.deepEqual(writes, [references, '/api/v1/' + jobPath + '/adopt'])
  const [check, undo] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'GET' &&
      new URL(r.url()).pathname === '/api/v1/' + revision + '/impact'),
    exchange(page, button(page, '确认撤销写入'), 'POST', revision + '/undo'),
  ])
  assert.equal(check.status(), 200)
  const impact = await check.json()
  assert.equal(impact.blocked, null)
  assert.equal(impact.compensationRequired, false)
  assert.deepEqual(impact.targets, [{ id: recordId, baseVersion: 3 }])
  assert.equal(check.request().timing().startTime <= undo.request().timing().startTime, true)
  assert.equal(undo.request().postDataJSON().baseVersion, 3)
  assert.equal(undo.request().postDataJSON().preview, impact.preview)
  const { items } = await undo.json()
  assert.equal(items.length, 1)
  const restored: RecordReceipt = items[0]
  assert.equal(restored.recordId, recordId)
  assert.equal(restored.version, 4)
  assert.notEqual(restored.revisionId, saved.revisionId)
  await expect(panel.getByText('已撤销本次写入 · 第 4 版', { exact: true })).toBeVisible()
  await expect(card.getByText(/共 1 项，未决 1 项/)).toBeVisible()
  const latest = await head()
  assert.deepEqual(latest, { ...before, ...restored, modifiedAt: latest.modifiedAt })
  const after = await fields()
  assert.equal(after.revisionId, restored.revisionId)
  assert.deepEqual(after.bindings, original)
  assert.deepEqual(await fields('?version=1'), firstFields)
  assert.deepEqual(await fields('?version=2'), linkedFields)
  assert.deepEqual(await fields('?version=3'), current)
  type Revision = { action: string, undoes: string | null, reason: string | null, snapshot: RecordDetail }
  const history = await read<{ items: Revision[] }>(page, path + '/revisions')
  assert.deepEqual(history.items.map(row => row.action), ['create', 'reference', 'edit', 'undo'])
  assert.deepEqual(history.items.map(row => row.snapshot), [unlinked, before, adopted, latest])
  assert.equal(history.items[2]!.reason, reason)
  assert.equal(history.items[3]!.undoes, saved.revisionId)
  await enabled.uncheck()
  await exchange(page, button(page, '保存模型设置'), 'PATCH', 'preferences')
  assert.deepEqual(calls, [prior, expected])
  assert.deepEqual(modelPosts, ['/api/v1/ai/previews', '/api/v1/ai/jobs'])
  assert.deepEqual(writes, [references, '/api/v1/' + jobPath + '/adopt', '/api/v1/' + revision + '/undo'])
  page.off('request', count)
}
