// node tests/core/model-web.ts [--attributed-relation|--photo-drafts]. The first path keeps its empty model registry.
import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { chromium, expect, type Browser, type Locator, type Page } from '@playwright/test'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { Preferences } from '../../contracts/identity.ts'
import type { ModelPreview, RenderedInputs } from '../../contracts/model-preview.ts'
import type { ModelSuggestions } from '../../contracts/model-suggestions.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { bootstrap } from '../../infra/local/database.ts'
import { localTls } from '../../infra/local/tls.ts'
import { attachWeb } from '../../infra/local/web.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { checkDeskWidths } from './desk-widths.ts'
import { checkAdoption, observation } from './model-web-adoption.ts'
import { checkRelation, relationAnswer } from './review-relation-web.ts'
import { batchAnswer, checkBatch, checkCorrection, checkPlanResume } from './review-batch-web.ts'
import { checkCrop, syntheticPage } from './model-crop-web.ts'
import { checkPhotoDrafts, photoDraftAnswer } from './photo-drafts-web.ts'
import { checkReport } from './report-web.ts'
import { fillPrivate } from './private-field.ts'
import { sourceFixture } from './source-fixture.ts'

const attributedRelation = process.argv[2] === '--attributed-relation'
const photoDrafts = process.argv[2] === '--photo-drafts'
if (process.argv.length !== (attributedRelation || photoDrafts ? 3 : 2)) {
  throw new Error('Usage: node tests/core/model-web.ts [--attributed-relation|--photo-drafts]')
}
const modelId = 'synthetic.test'
const sourceText = '颜色记录🧪试样呈淡蓝色'
const transcript = '合成转写结果为淡蓝色'
const value = '合成观察候选为淡蓝色'
const reason = '试样颜色记录'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function exchange(page: Page, method: 'PATCH' | 'POST', path: string, status: number, action: Locator) {
  const [reply] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/' + path && r.request().method() === method),
    action.click(),
  ])
  assert.equal(reply.status(), status, method + ' ' + path)
  return reply
}

async function unavailable(action: Locator) {
  await expect.poll(async () => await action.isVisible() && await action.isEnabled()).toBe(false)
}

async function check(page: Page, fixture: Awaited<ReturnType<typeof sourceFixture>>, calls: RenderedInputs[]) {
  const select = (name: string) => page.getByRole('combobox', { name, exact: true })
  const enabled = page.getByRole('checkbox', { name: '启用 AI 整理', exact: true })
  const save = button(page, '保存模型设置')
  const preview = button(page, '预览发送内容')
  const confirm = button(page, '确认发送给模型')
  const context = page.getByLabel('本次上下文', { exact: true })
  const chosen = select('已保存的来源')
  const inputs = (context: string) => ({ context, items: [{ kind: 'text', text: sourceText }] })

  await page.getByRole('navigation', { name: '实验手记' }).getByRole('button', { name: 'AI 整理', exact: true }).click()
  await expect(enabled).toBeVisible()
  await expect(enabled).not.toBeChecked()
  await enabled.check()
  await select('文字模型').selectOption(modelId)
  await select('图片模型').selectOption(modelId)
  const saved: Preferences = await (await exchange(page, 'PATCH', 'preferences', 200, save)).json()
  assert.equal(saved.aiEnabled, true)
  assert.equal(saved.textModelId, modelId)
  assert.equal(saved.visionModelId, modelId)

  // Start with an empty list, then create material in a separate synthetic
  // session. Refresh must not require signing out or losing any local work.
  await expect(button(page, '刷新来源')).toBeEnabled()
  const create = async <T>(path: string, payload: object) => {
    const reply = await fixture.app.inject({ method: 'POST', url: '/api/v1/' + path,
      headers: { origin: fixture.origin, cookie: fixture.alpha.cookie,
        'x-csrf-token': fixture.alpha.csrf, 'idempotency-key': randomUUID() }, payload })
    assert.equal(reply.statusCode, 201, path)
    return reply.json<T>()
  }
  const source = await create<SourceReceipt>('sources', { kind: 'text', text: sourceText })
  const image = await syntheticPage(fixture)
  const field = await create<FieldVersion>('field-definitions', { definition: {
    label: '试样颜色', subject: '合成试样', method: '目视', meaning: '观察时的颜色',
    role: 'observation', input: { kind: 'text' },
  } })
  const targetText = '仅供本机核对的实验条目'
  const target = await create<RecordReceipt>('records', {
    record: { kind: 'note', body: targetText }, bindings: { fields: [{ fieldVersionId: field.fieldVersionId }] },
  })
  await button(page, '刷新来源').click()
  const ref = { sourceId: source.sourceId, version: source.version,
    locator: { kind: 'text', start: 0, end: Array.from(sourceText).length } }
  async function selectFullText() {
    await chosen.selectOption(source.sourceId + '/' + source.version)
    await expect(page.getByLabel('来源原文', { exact: true })).toHaveValue(sourceText)
    await button(page, '添加全文').click()
    await expect(button(page, '移除第 1 项')).toBeVisible()
  }
  async function openPreview(note: string, pinned = false) {
    const response = await exchange(page, 'POST', 'ai/previews', 200, preview)
    assert.deepEqual(response.request().postDataJSON(), { modelId, context: note,
      targetVersions: pinned ? [{ recordId: target.recordId, version: target.version }] : [], sourceRefs: [ref] })
    const result: ModelPreview = await response.json()
    assert.equal(result.modelId, modelId)
    assert.deepEqual(result.renderedInputs, inputs(note))
    await expect(confirm).toBeVisible()
    await expect(confirm).toBeEnabled()
    assert.equal(calls.length, 0)
    return { previewId: result.previewId, scopeDigest: result.scopeDigest }
  }

  await checkCrop(page, image)
  assert.equal(calls.length, 0)
  for (const remove of ['移除第 1 项', '清空选区']) {
    await selectFullText()
    await button(page, remove).click()
    await expect(button(page, '移除第 1 项')).toHaveCount(0)
    await unavailable(preview)
  }
  await selectFullText()
  const first = '合成上下文初稿'
  await context.fill(first)
  const cancelled = await openPreview(first)
  await button(page, '取消预览').click()
  await unavailable(confirm)
  const stale = await openPreview(first)
  assert.notEqual(stale.previewId, cancelled.previewId)
  const approved = '仅核对这次试样的颜色'
  await context.fill(approved)
  await unavailable(confirm)
  await openPreview(approved)
  await button(page, '选择核对记录（可选）').click()
  const picker = page.getByRole('dialog', { name: '选择核对记录' })
  await picker.getByRole('checkbox', { name: new RegExp(targetText) }).check()
  await button(page, '核对已选记录').click()
  await button(page, '用这版核对').click()
  await unavailable(confirm)
  await button(page, '刷新来源').click()
  await expect(button(page, '刷新来源')).toBeEnabled()
  await expect(button(page, '取消目标')).toBeVisible()
  const proof = await openPreview(approved, true)
  assert.notEqual(proof.previewId, stale.previewId)
  assert.notEqual(proof.scopeDigest, stale.scopeDigest)

  const [dispatch, returned] = await Promise.all([
    exchange(page, 'POST', 'ai/jobs', 202, confirm),
    page.waitForResponse(r => r.request().method() === 'POST' && /^\/api\/v1\/ai\/jobs\/[^/]+\/review$/.test(new URL(r.url()).pathname)),
  ])
  assert.deepEqual(dispatch.request().postDataJSON(), proof)
  const job = await dispatch.json()
  assert.equal(job.modelId, modelId)
  assert.equal(new URL(returned.url()).pathname, '/api/v1/ai/jobs/' + job.jobId + '/review')
  assert.equal(returned.status(), 200)
  const result: ModelSuggestions = await returned.json()
  assert.equal(result.transcript, transcript)
  assert.equal(result.suggestions.length, 1)
  // The adapter deliberately paraphrases. The review must keep its citation
  // but cannot claim the value was literally present in the selected passage.
  assert.equal(result.suggestions[0]!.uncertain, true)
  assert.equal(Object.hasOwn(result.suggestions[0]!, 'value'), false)
  assert.deepEqual(result.suggestions[0]!.sourceRefs, [ref])
  await expect(page.getByText(transcript, { exact: true }).filter({ visible: true })).toBeVisible()
  await expect(page.getByText(value)).toHaveCount(0)
  await expect(page.getByText(/需核对/).filter({ visible: true }).first()).toBeVisible()
  await button(page, '对照原文逐项复核').click()
  await button(page, '核对目标字段').click()
  const match = page.getByRole('region', { name: '核对目标字段' })
  await match.getByLabel('比对字段').selectOption(field.fieldVersionId)
  await expect(match.getByRole('status')).toContainText('手工核对')
  const review = page.getByRole('region', { name: '逐项复核' })
  await checkDeskWidths(page, review, 'G22')
  await expect(review.getByText(sourceText, { exact: true })).toBeVisible()
  await expect(review.getByText(/识别不明确/)).toBeVisible()
  await review.getByRole('button', { name: '稍后处理', exact: true }).click()
  await expect(review.getByText('本次草稿 · 稍后处理')).toBeVisible()
  await review.getByRole('button', { name: '撤销上一步' }).click()
  await expect(review.getByText('本次草稿 · 稍后处理')).toHaveCount(0)
  await button(page, '返回建议摘要').click()
  assert.deepEqual(calls, [inputs(approved)])

  await enabled.uncheck()
  const disabled: Preferences = await (await exchange(page, 'PATCH', 'preferences', 200, save)).json()
  assert.equal(disabled.version, saved.version + 1)
  assert.equal(disabled.aiEnabled, false)
  await expect(enabled).not.toBeChecked()
  await unavailable(preview)
  await unavailable(confirm)
  const persisted = await page.evaluate(async () => {
    const result = await fetch('/api/v1/preferences', { cache: 'no-store' })
    if (!result.ok) throw new Error('Cannot read model settings')
    return result.json()
  })
  assert.deepEqual(persisted, disabled)
  assert.deepEqual(calls, [inputs(approved)])
  return { source, fieldVersionId: field.fieldVersionId, sourceText, modelId }
}

async function run() {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  socket.close()
  await once(socket, 'close')
  assert(address && typeof address !== 'string')
  const port = address.port
  const origin = 'https://localhost:' + port
  const tls = localTls('test')
  const key = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
  const pin = createHash('sha256').update(key).digest('base64')
  const calls: RenderedInputs[] = []
  const deployments = createDeployments([{
    model: { modelId, name: '合成图文模型', service: '本地合成服务', text: true, vision: true },
    revision: 'synthetic-1',
    adapter: async input => {
      calls.push(structuredClone(input))
      if (photoDrafts) return photoDraftAnswer()
      const answer = relationAnswer(input) ?? batchAnswer(input)
      if (answer !== undefined) return answer
      const [part] = input.items
      if (part?.kind === 'text' && part.text === observation) return JSON.stringify({
        transcript: part.text, suggestions: [
          { inputIndices: [0], role: 'observation', value: part.text, reason: '原文', uncertain: false },
        ],
      })
      return JSON.stringify({ transcript, suggestions: [
        { inputIndices: [0], role: 'observation', value, reason, uncertain: false },
      ] })
    },
  }])
  const fixture = await sourceFixture()
  const { pool, limits, storage, admin, alpha } = fixture
  const api = secureApi({ pool, limits, storage, origin, deployments }, tls)
  let browser: Browser | undefined
  try {
    await attachWeb(api, randomUUID())
    await api.listen({ host: '127.0.0.1', port })
    browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-certificate-errors-spki-list=' + pin] })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    context.setDefaultTimeout(10000)
    const page = await context.newPage()
    const errors: string[] = []
    let dispatches = 0
    page.on('pageerror', error => errors.push(error.name))
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (request.method() === 'POST' && (path === '/api/v1/ai/jobs' || /^\/api\/v1\/jobs\/[^/]+\/retry$/.test(path))) dispatches++
    })
    page.on('response', response => {
      const path = new URL(response.url()).pathname
      if (response.status() < 400 || (path === '/api/v1/session' && response.status() === 401)) return
      errors.push(response.status() + ' ' + path.replace(/[0-9a-f-]{36}/g, ':id'))
    })
    await page.goto(origin)
    await fillPrivate(page.getByLabel('账号', { exact: true }), admin.login)
    await fillPrivate(page.getByLabel('密码', { exact: true }), admin.password)
    const login = await (await exchange(page, 'POST', 'sessions', 200, button(page, '登录'))).json()
    assert.equal(login.spaceId, alpha.spaceId)
    assert.equal(login.aiEnabled, false)
    await page.getByText('已准备离线页面', { exact: true }).waitFor()

    if (photoDrafts) {
      await checkPhotoDrafts(page, fixture, calls, modelId)
      assert.equal(dispatches, 1)
      assert.equal(calls.length, 1)
      assert.deepEqual(errors, [])
      console.log('PASS photo draft web — one synthetic image job, manual editing, two distinct draft receipts, source and account checks')
      return
    }
    if (attributedRelation) {
      await checkRelation(page, fixture, calls, modelId, 'attributed')
      assert.equal(dispatches, 1)
      assert.equal(calls.length, 1)
      assert.deepEqual(errors, [])
      console.log('PASS C02 synthetic Web — attributed relationship remains reference-only, K5 and K3 unchanged')
      return
    }

    const material = await check(page, fixture, calls)
    await checkReport(page, fixture)
    assert.equal(dispatches, 1)
    assert.deepEqual(errors, [])
    console.log('PASS G21 synthetic Web — removal, cancellation, context change, one confirmed selection, C04 review, C02 field comparison, G22 defer, undo and disable')
    await checkAdoption(page, fixture, calls, material)
    assert.equal(dispatches, 2)
    assert.deepEqual(errors, [])
    console.log('PASS C02 synthetic Web — exact selection, manual adoption, confirmed evidence, undo and preserved revision')
    await checkRelation(page, fixture, calls, modelId)
    assert.equal(dispatches, 3)
    await checkRelation(page, fixture, calls, modelId, 'absent')
    assert.equal(dispatches, 4)
    assert.deepEqual(errors, [])
    console.log('PASS C02 synthetic Web — two K5 graphs, cancel and confirm, reverse as a new revision, original K3 pins intact')
    const timed = await checkBatch(page, fixture, calls, modelId)
    assert.equal(dispatches, 5)
    assert.deepEqual(errors, [])
    console.log('PASS C02 synthetic Web — cancel, reject, switch suggestions, reopen and verify rejection history')
    console.log('PASS AC24 synthetic Web — selected time and duration, plan untouched, grouped undo and all three revisions')
    await checkCorrection(page, timed, calls)
    assert.equal(dispatches, 6)
    assert.deepEqual(errors, [])
    console.log('PASS C02 synthetic Web — manual correction, precise evidence, undo and five revisions')
    await checkPlanResume(page, timed, calls)
    assert.equal(dispatches, 8)
    assert.deepEqual(errors, ['409 /api/v1/ai/jobs/:id/fields'])
    console.log('PASS AC24 synthetic Web — stale review blocked, latest version reselected, plan separately confirmed')
  } finally {
    try { await browser?.close() } finally {
      try {
        await api.close()
        await fixture.owner.query('DELETE FROM review_rejection_undos WHERE space_id = $1', [alpha.spaceId])
        await fixture.owner.query('DELETE FROM review_rejections WHERE space_id = $1', [alpha.spaceId])
        await fixture.owner.query('DELETE FROM model_jobs WHERE space_id = $1 AND model_id = $2', [alpha.spaceId, modelId])
        await fixture.owner.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=$1 AND field_bindings IS NOT NULL', [alpha.spaceId])
        await fixture.owner.query('DELETE FROM field_versions WHERE space_id=$1', [alpha.spaceId])
        await fixture.owner.query('DELETE FROM runs WHERE space_id=$1', [alpha.spaceId])
      } finally { await fixture.close() }
    }
  }
}

const db = cluster('test', true)
if (!db.control('start')) throw new Error('Test cluster already in use')
try {
  await bootstrap(db)
  await run()
} finally { db.control('stop') }
