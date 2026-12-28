// node tests/core/handoff-web.ts — exclusive local test cluster, mounted Web, headless Edge.
// Add --missing-repreview to lose an original before the second preview, without building a ZIP.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { expect, type Locator, type Page, type Response } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import {
  handoffBuildRequest, handoffChoices, handoffPreview, handoffPreviewRequest, handoffResult, type HandoffResult,
} from '../../contracts/handoff-export.ts'
import { id } from '../../contracts/identity.ts'
import { inspectHandoffZip } from '../inspect/handoff/index.ts'
import { digest, expectedPackage, withHandoffDesk, type Scenario } from './handoff-web-fixture.ts'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (root: Page | Locator, name: string) => root.getByRole('region', { name, exact: true })
const endpoint = '/api/v1/handoffs'
const selected = [{ selectionCode: 'S-04', version: 1, slot: 2 }]
const pair = [{ selectionCode: 'S-04', version: 1, slot: 1 }, ...selected]
const excluded = [{ code: 'S-01', version: 1 }]

function response(page: Page, path: string, method = 'POST') {
  const url = new URL(endpoint + path, page.url()).href
  return page.waitForResponse(reply => reply.request().method() === method && reply.url() === url)
}

async function download(control: Locator, result: HandoffResult) {
  const page = control.page()
  const [reply, file] = await Promise.all([
    response(page, '/' + result.snapshotId + '/download', 'GET'),
    page.waitForEvent('download'), control.click(),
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

async function check(page: Page, data: Scenario, auditMissing?: (rejected: Response) => Promise<void>) {
  const desk = region(page, '工作流')
  const panel = region(desk, '完整交接包')
  const scope = region(panel, '交接范围')
  const review = region(panel, '交接包预览')
  const history = region(desk, '近 24 小时的交接包')
  const discussion = scope.getByRole('checkbox', { name: /^包含讨论 R-/ })
  const excerpt = scope.getByRole('checkbox', { name: /^排除来源 S-01 · 第 1 版/ })
  const confirm = button(review, '确认生成交接包')
  const original = (slot: number) => review.getByRole('checkbox', {
    name: '附带 原件 ' + slot + ' · 原版 S-04 · 第 1 版 · 包内 S-03', exact: true,
  })
  const nav = page.getByRole('navigation', { name: '实验手记' })
  const requests: string[] = []
  page.on('request', req => {
    const path = new URL(req.url()).pathname
    if (path === endpoint || path.startsWith(endpoint + '/')) requests.push(req.method() + ' ' + path)
  })
  const builds = () => requests.filter(req => req === 'POST ' + endpoint).length

  async function open() {
    const saved = desk.getByRole('complementary', { name: '已保存的工作流' })
    const [choices, list] = await Promise.all([
      response(page, '/choices'), response(page, '/history'),
      (async () => {
        await button(page, '工作流').click()
        await expect(button(desk, '刷新列表')).toBeEnabled()
        await saved.getByRole('button', { name: new RegExp(data.title) }).click()
        await expect(button(desk, '修订工作流')).toBeEnabled()
        await button(desk, '完整交接包').click()
      })(),
    ])
    assert.equal(choices.status(), 200)
    assert.equal(list.status(), 200)
    assert.deepEqual(choices.request().postDataJSON(), data.target)
    const menu: unknown = await choices.json()
    assert(Check(handoffChoices, menu))
    assert.deepEqual(menu.workflow, data.stamp)
    assert.deepEqual(menu.discussions, menu.steps[0]!.records)
    assert.equal(menu.discussions.length, 1)
    assert.deepEqual(menu.sources.map(s => s.kind), ['text', 'external', 'external', 'managed'])
    await expect(discussion).toBeVisible()
    await expect(discussion).not.toBeChecked()
    await expect(scope).toContainText('仅含未选讨论，此步不入包')
    await expect(excerpt).not.toBeChecked()
    const entries: unknown = await list.json()
    return entries
  }

  async function preview(mode: 'initial' | 'cropped' | 'selected' | 'pair', missing = false) {
    const originals = mode === 'pair' ? pair : mode === 'selected' ? selected : []
    const control = originals.length ? button(review, '重新预览') : button(panel, '预览交接包')
    const [reply] = await Promise.all([response(page, '/preview'), control.click()])
    assert.equal(reply.status(), 200)
    const operation = reply.headers()['x-handoff-operation']
    assert(Check(id, operation))
    const request: unknown = reply.request().postDataJSON()
    assert(Check(handoffPreviewRequest, request))
    assert.equal(request.includeDocuments, true)
    assert.deepEqual(request.selection, mode === 'initial' ? data.target : { ...data.target, excludeSources: excluded })
    assert.deepEqual(request.selected ?? [], originals)
    const view: unknown = await reply.json()
    assert(Check(handoffPreview, view))
    assert.deepEqual(view.preview.workflow, data.stamp)
    assert.deepEqual(view.preview.stepOrders, [2])
    assert.deepEqual(view.counts, { records: 1, steps: 1, discussions: 0, distinctRuns: 0, events: 0,
      sources: mode === 'initial' ? 4 : 3, measurements: 0, analysisVersions: 0 })
    assert.equal(view.external, 2)
    assert.equal(view.missing, Number(missing))
    assert.equal(view.preview.totals.included, originals.length)
    assert.equal(view.preview.totals.unselected, 3 - originals.length - Number(missing))
    const { documents, ...metadata } = view
    assert(documents && documents['run.md'].includes(data.body))
    const wire = JSON.stringify(metadata)
    for (const value of [...data.forbidden, digest(data.chosen), data.body]) assert(!wire.includes(value))
    const copy = Object.values(documents).join('\n')
    assert.equal(copy.includes('私密摘录'), mode === 'initial')
    // sources.md prints a digest only for a slot actually included in this
    // review, even when the next step will simulate losing that original.
    for (const [i, hash] of data.hashes.entries()) {
      assert.equal(copy.includes(hash), originals.some(ref => ref.slot === i + 1))
    }
    for (const value of data.forbidden) {
      if (!data.hashes.includes(value)) assert(!copy.replaceAll('私密摘录', '').includes(value))
    }
    if (mode === 'selected') assert(isDeepStrictEqual(documents,
      expectedPackage(data, missing ? 'missing' : 'unselected').documents), 'Unexpected preview documents')
    if (mode !== 'initial') assert(!copy.includes('私密'))
    await expect(review.getByRole('status').filter({ hasText: '请重新预览后再确认' })).toHaveCount(0)
    await expect(review.locator('time')).toHaveText(data.stamp.asOf)
    await expect(review).toContainText('保留原版第 2 步')
    await expect(review).toContainText('内容共 ' + view.bytes + ' 字节')
    await expect(review).toContainText('已选 ' + originals.length + ' 件')
    await expect(review.getByText('仅位置引用，未附外部文件', { exact: true })).toHaveCount(2)
    await expect(button(review, '返回修改范围')).toBeEnabled()
    return { view, request, operation }
  }

  async function loseBeforeRepreview(audit: (rejected: Response) => Promise<void>) {
    // Excluding S-01 makes the public package code S-03 different from
    // the original menu code S-04. The first preview includes no originals.
    await excerpt.check()
    const { view, request, operation } = await preview('cropped')
    const documents = region(review, '预览包内原文')
    await documents.locator('summary').filter({ hasText: 'run.md' }).click()
    await expect(documents.getByRole('group', { name: 'run.md 原文' })).toContainText(data.body)
    for (const slot of [1, 2]) {
      await expect(original(slot)).not.toBeChecked()
      await original(slot).check()
      await expect(original(slot)).toBeChecked()
    }
    await expect(original(3)).not.toBeChecked()
    await expect(documents).toHaveCount(0)
    await expect(confirm).toHaveCount(0)
    await expect(review.getByRole('status')).toContainText('当前选中 2 件')
    const refresh = button(review, '重新预览')
    await expect(refresh).toBeEnabled()
    const start = requests.length
    const privateValues = [...data.forbidden, ...data.hashes, data.chosen.toString(), data.body,
      view.snapshotId, view.preview.token, operation]
    const rejected = await data.withMissing(async () => {
      const [reply] = await Promise.all([response(page, '/preview'), refresh.click()])
      assert.equal(reply.status(), 409)
      assert(reply.request().headers()['idempotency-key'] === undefined)
      assert.deepEqual(reply.request().postDataJSON(), { selection: request.selection, selected: pair,
        includeDocuments: true })
      assert.equal(reply.headers()['cache-control'], 'no-store')
      assert(reply.headers()['x-handoff-operation'] === undefined)
      const problem = await reply.json()
      const wire = JSON.stringify(problem)
      for (const value of privateValues) assert(!wire.includes(value), 'Private material in preview rejection')
      assert.equal(problem.error.code, 'STALE_PREVIEW')
      assert.equal(problem.error.retryable, false)
      assert.deepEqual(problem.error.details, { missing: [{ code: 'S-03', version: 1, slot: 1 }] })
      return reply
    })

    const alert = panel.getByRole('alert')
    await expect(alert).toBeVisible()
    await expect(button(panel, '预览交接包')).toBeEnabled()
    await expect(review).toHaveCount(0)
    await expect(panel.locator('pre, a[download]')).toHaveCount(0)
    await expect(panel.locator('button').filter({ hasText: /下载|重试原生成|确认生成交接包/ })).toHaveCount(0)
    const content = await panel.textContent()
    assert(content)
    for (const value of privateValues) assert(!content.includes(value), 'Private or expired material in handoff panel')
    const warning = await alert.innerText()
    assert.deepEqual(requests.slice(start), ['POST ' + endpoint + '/preview'])
    const [list] = await Promise.all([response(page, '/history'), button(history, '刷新历史').click()])
    assert.equal(list.status(), 200)
    assert.deepEqual(list.request().postDataJSON(), data.target)
    assert.deepEqual(await list.json(), { items: [] })
    await expect(history.getByRole('listitem')).toHaveCount(0)
    await expect(review).toHaveCount(0)
    assert.deepEqual(requests.slice(start), ['POST ' + endpoint + '/preview', 'POST ' + endpoint + '/history'])
    assert.equal(builds(), 0)
    await audit(rejected)

    // Only the live error message may identify the lost item. The menu
    // itself lists every source, so matching the entire panel is insufficient.
    assert.match(warning, /重新预览/)
    assert.match(warning, /S-04\b/, 'Missing original selectionCode S-04 in re-preview warning')
    assert.match(warning, /第\s*1\s*版/)
    assert.match(warning, /原件\s*1\b/)
    assert.match(warning, /缺件|缺少|缺失|不可用|读取失败|无法读取|找不到/)
    assert.doesNotMatch(warning, /原件\s*[23]\b/)
    return rejected
  }

  async function loseSelected(first: HandoffResult) {
    await excerpt.check()
    const before = await preview('cropped')
    await original(1).check()
    await original(2).check()
    await expect(confirm).toHaveCount(0)
    const { view, request, operation } = await preview('pair')
    assert.notEqual(view.snapshotId, first.snapshotId)
    assert.notEqual(view.snapshotId, before.view.snapshotId)
    assert(view.preview.token !== before.view.preview.token)
    assert(operation !== before.operation)
    await expect(original(1)).toBeChecked()
    await expect(original(2)).toBeChecked()
    await expect(original(3)).not.toBeChecked()
    await expect(confirm).toBeEnabled()
    const start = requests.length
    // Both originals were verified in this preview. Remove only the first
    // synthetic file until the server has rechecked the approved selection.
    const rejected = await data.withMissing(async () => {
      const [reply] = await Promise.all([response(page, ''), confirm.click()])
      assert.equal(reply.status(), 409)
      assert(reply.request().headers()['idempotency-key'] === operation)
      assert(isDeepStrictEqual(reply.request().postDataJSON(), { selection: request.selection, selected: pair,
        preview: view.preview.token, confirmed: true, allowMissing: false }), 'Unexpected selected-loss command')
      const problem = await reply.json()
      assert.equal(problem.error.code, 'ATTACHMENT_MISSING')
      assert.equal(problem.error.retryable, false)
      assert.deepEqual(problem.error.details, { missing: [{ code: 'S-03', version: 1, slot: 1 }] })
      const wire = JSON.stringify(problem)
      for (const value of [...data.forbidden, digest(data.chosen), data.body, view.preview.token, operation]) {
        assert(!wire.includes(value))
      }
      return reply
    })
    const alert = panel.getByRole('alert')
    await expect(alert).toContainText('原件读取失败')
    await expect(alert).toContainText('S-04 第 1 版 原件 1')
    await expect(alert).not.toContainText('原件 2')
    await expect(alert).toContainText('重新预览')
    await expect(review).toBeHidden()
    await expect(button(panel, '重试原生成')).toHaveCount(0)
    await expect(button(panel, '下载 ZIP')).toHaveCount(0)
    await expect(button(panel, '预览交接包')).toBeEnabled()
    assert.deepEqual(requests.slice(start), ['POST ' + endpoint])

    // The prior ZIP is the only saved result. Restoring the file must not
    // revive the rejected review or implicitly confirm a partial package.
    const [list] = await Promise.all([response(page, '/history'), button(history, '刷新历史').click()])
    assert.equal(list.status(), 200)
    assert.deepEqual(list.request().postDataJSON(), data.target)
    assert.deepEqual(await list.json(), { items: [first] })
    await expect(history.getByRole('listitem')).toHaveCount(1)
    await expect(button(panel, '预览交接包')).toBeEnabled()
    assert.deepEqual(requests.slice(start), ['POST ' + endpoint, 'POST ' + endpoint + '/history'])
    return { rejected, view, operation }
  }

  async function generate(missing: boolean) {
    await expect(discussion).not.toBeChecked()
    await excerpt.check()
    const before = await preview('cropped')
    for (const slot of [1, 2, 3]) {
      await expect(original(slot)).toBeVisible()
      await expect(original(slot)).not.toBeChecked()
    }
    await original(2).check()
    await expect(confirm).toHaveCount(0)
    await expect(review.getByRole('status')).toContainText('请重新预览后再确认')
    const finish = async () => {
      const { view, request, operation } = await preview('selected', missing)
      assert.notEqual(view.snapshotId, before.view.snapshotId)
      assert(view.preview.token !== before.view.preview.token)
      await expect(original(2)).toBeChecked()
      await expect(original(3)).not.toBeChecked()
      await expect(review).toContainText('所选原件将整件附带')
      if (missing) {
        await expect(original(1)).toHaveCount(0)
        await expect(review).toContainText('原件缺失，无法附带')
        await expect(confirm).toBeDisabled()
        const consent = review.getByRole('checkbox', { name: '我确认在缺少 1 件原件的情况下生成交接包' })
        await expect(consent).not.toBeChecked()
        await consent.check()
      }
      await expect(confirm).toBeEnabled()
      const [reply] = await Promise.all([response(page, ''), confirm.click()])
      assert.equal(reply.status(), 201)
      assert(reply.request().headers()['idempotency-key'] === operation)
      const sent: unknown = reply.request().postDataJSON()
      assert(Check(handoffBuildRequest, sent))
      assert(isDeepStrictEqual(sent, { selection: request.selection, selected, preview: view.preview.token,
        confirmed: true, allowMissing: missing }), 'Unexpected handoff confirmation')
      const result: unknown = await reply.json()
      assert(Check(handoffResult, result))
      assert.equal(result.snapshotId, view.snapshotId)
      assert.equal(result.generatedAt, view.generatedAt)
      assert.equal(result.missing, Number(missing))
      await expect(panel.getByRole('status').filter({ hasText: '交接包已生成' })).toBeVisible()
      await expect(button(panel, '再次生成')).toBeEnabled()
      const zip = await download(button(panel, '下载 ZIP'), result)
      const audit = inspectHandoffZip(zip, { ...expectedPackage(data, missing ? 'missing' : 'unselected'),
        snapshotId: view.snapshotId, generatedAt: view.generatedAt })
      assert(audit.fullyVerified && audit.ok, JSON.stringify(audit.issues))
      // Keep the synthetic original absent through both accounts' requests.
      if (missing) await data.checkOtherAccount(result.snapshotId)
      return { result, zip, operation }
    }
    return missing ? data.withMissing(finish) : finish()
  }

  const initial = await open()
  if (auditMissing) {
    assert.deepEqual(initial, { items: [] })
    return loseBeforeRepreview(auditMissing)
  }
  const cancelled = await preview('initial')
  await button(review, '返回修改范围').click()
  await expect(review).toBeHidden()
  await expect(excerpt).toBeEnabled()
  assert.equal(builds(), 0)
  const first = await generate(false)
  assert.notEqual(first.result.snapshotId, cancelled.view.snapshotId)
  await button(panel, '再次生成').click()
  await expect(button(panel, '下载 ZIP')).toBeHidden()
  assert.equal(builds(), 1)

  await button(nav, '录入').click()
  await expect(desk).toBeHidden()
  await expect(panel).toBeHidden()
  const list = JSON.stringify(await open())
  assert(list.includes(first.result.snapshotId) && !list.includes(cancelled.view.snapshotId))
  await expect(history).toBeVisible()
  const again = await download(button(history, '下载历史 ZIP 1'), first.result)
  assert(again.equals(first.zip), 'History must return the identical reviewed ZIP')
  assert.equal(builds(), 1)

  const failed = await loseSelected(first.result)
  assert.equal(builds(), 2)
  // A fresh manual preview starts with no originals. This time the loss is
  // already visible before confirmation and affects only an unselected slot.
  const second = await generate(true)
  assert.notEqual(second.result.snapshotId, first.result.snapshotId)
  assert.notEqual(second.result.snapshotId, failed.view.snapshotId)
  assert(second.operation !== failed.operation)
  // The other account's denials must leave exactly the two approved exports
  // in the owner's refreshed history, including this same missing-file ZIP.
  try {
    const [refreshed] = await Promise.all([response(page, '/history'), button(history, '刷新历史').click()])
    assert.equal(refreshed.status(), 200)
    assert.deepEqual(refreshed.request().postDataJSON(), data.target)
    assert.deepEqual(await refreshed.json(), { items: [second.result, first.result] })
    await expect(button(history, '刷新历史')).toBeEnabled()
    await expect(history.getByRole('listitem')).toHaveCount(2)
  } catch {
    throw new Error('AC30 owner history check failed after the second account was denied')
  }
  assert.equal(builds(), 3)
  const previous = requests.length
  await page.context().setOffline(true)
  try {
    await expect(desk).toContainText('联网并验证账号后才能读取和保存工作流')
    await expect(panel).toBeHidden()
    await expect(history).toBeHidden()
    await expect(button(desk, '下载 ZIP')).toBeHidden()
    assert.equal(requests.length, previous)
  } finally { await page.context().setOffline(false) }
  return failed.rejected
}

if (process.argv.includes('--missing-repreview')) {
  await withHandoffDesk(async (session, data, peer, track) => {
    // The standard replay accepts a rejected build or history read only.
    // Use the same authenticated browser context with a separate, stricter
    // response audit for this preview-only scenario.
    const page = await session.context().newPage()
    const failures: Response[] = []
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.name))
    page.on('download', () => errors.push('unexpected download'))
    page.on('response', reply => { if (reply.status() >= 400) failures.push(reply) })
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (path.startsWith(endpoint + '/') && path.endsWith('/download')) errors.push('unexpected ZIP request')
      if (request.method() !== 'POST') return
      if (/^\/api\/v1\/(ai\/|jobs\/[^/]+\/retry)/.test(path)) errors.push('unexpected model dispatch')
      if (path === endpoint || path === '/api/v1/exports/preview') {
        const key = request.headers()['idempotency-key']
        if (Check(id, key)) track(key)
        errors.push('unexpected export request')
      }
    })
    try {
      await page.goto(session.url())
      await check(page, data, async rejected => {
        assert.equal(failures.length, 1)
        assert(failures[0] === rejected, 'Unexpected rejection outside the selected re-preview')
        assert.deepEqual(errors, [])
        const cached = await peer.owner.query('SELECT 1 FROM handoff_exports WHERE space_id=$1', [peer.alpha.spaceId])
        assert.equal(cached.rowCount, 0)
      })
    } finally { await page.close() }
  })
  console.log('PASS D03 synthetic Web — exact missing original on re-preview, no stale documents or ZIP')
} else {
  await withHandoffDesk((page, data) => check(page, data))
  console.log('PASS D03 synthetic Web — cancelled preview, private scope, exact history ZIP, rejected selected loss, fresh missing consent, cross-account ZIP and history denial, offline isolation')
}
