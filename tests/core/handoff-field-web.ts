// node tests/core/handoff-field-web.ts — exclusive synthetic Web host, headless Edge.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { expect, type Locator, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import {
  handoffBuildRequest, handoffChoices, handoffPreview, handoffPreviewRequest, handoffResult,
  type FieldGrant, type HandoffFieldChoice, type HandoffPreview, type HandoffResult,
} from '../../contracts/handoff-export.ts'
import { handoffDocuments, type HandoffField } from '../../contracts/handoff-input.ts'
import { id } from '../../contracts/identity.ts'
import type { ProcessRecord } from '../../contracts/process.ts'
import { inspectZip } from '../inspect/handoff/archive.ts'
import { withFieldDesk, type FieldScenario } from './handoff-field-web-fixture.ts'
import { digest } from './handoff-web-fixture.ts'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (root: Page | Locator, name: string) => root.getByRole('region', { name, exact: true })
const endpoint = '/api/v1/handoffs'
const pair = [{ code: 'S-01', version: 1, position: 1 }, { code: 'S-02', version: 1, position: 2 }]
const upheld: HandoffField = {
  record: 'R-01', version: 5, role: 'actual', status: 'confirmed', unit: 'V', judgment: 'uphold',
  sources: [...pair, { code: 'S-03', version: 1, position: 5 }],
}
const undone: HandoffField = {
  record: 'R-02', version: 6, role: 'actual', status: 'disputed', unit: 'V', judgment: 'undo-uphold', sources: pair,
}
const quantity = { raw: '−1.40', reference: 'Ag/AgCl' }

function response(page: Page, path: string, method = 'POST') {
  const url = new URL(endpoint + path, page.url()).href
  return page.waitForResponse(r => r.request().method() === method && r.url() === url)
}

async function readDocuments(review: Locator, view: HandoffPreview, withFields: boolean) {
  const names = ['README.md', 'run.md', 'template.md', 'sources.md', 'runs.csv'] as const
  assert(view.documents)
  assert.deepEqual(Object.keys(view.documents).sort(), [...names].sort())
  const originals = region(review, '预览包内原文')
  await expect(originals).toBeVisible()
  await expect(originals.locator('details')).toHaveCount(names.length)
  await expect(originals.locator('details[open]')).toHaveCount(0)
  const opened = new Map<string, string>()
  for (const name of names) {
    const item = originals.locator('details').filter({ has: review.page().locator('summary').filter({ hasText: name }) })
    const toggle = item.locator('summary')
    await toggle.click()
    const content = item.locator('pre')
    await expect(content).toBeVisible()
    // Playwright text matching normalizes whitespace. Preserve the actual
    // displayed text, including Markdown line endings and CSV CRLF.
    const text = await content.textContent()
    assert(text && text === view.documents[name], 'Displayed text differs from preview for ' + name)
    opened.set(name, text)
    if (name === 'run.md') {
      assert(text.includes('### 步骤 1 · 维持原值') && text.includes('### 步骤 2 · 撤销核准'))
      assert.equal(text.includes('## 字段与判断'), withFields)
    }
    if (name === 'sources.md') {
      assert(text.includes('摘录　−1.40 V') && text.includes('摘录　−1.50 V'))
      assert(text.includes('摘录　核对原始日志，B 组维持 −1.40 V'))
      assert.equal(text.includes('## 字段与判断'), withFields)
    }
    await toggle.click()
    await expect(content).toBeHidden()
  }
  return opened
}

function verifyArchive(bytes: Buffer, expected: HandoffField[] | undefined, asOf: string,
  locations: FieldScenario['locations'], opened: ReadonlyMap<string, string>) {
  const checked = inspectZip(bytes, files => {
    assert.deepEqual(files.map(([path]) => path).sort(), [...handoffDocuments].sort())
    for (const [name, text] of opened) {
      const entry = files.find(([path]) => path === name)
      assert(entry && Buffer.from(text, 'utf8').equals(entry[1]), 'ZIP differs from displayed text for ' + name)
    }
    const entry = files.find(([path]) => path === 'workflow.json')!
    const json = new TextDecoder('utf-8', { fatal: true }).decode(entry[1])
    const doc = JSON.parse(json)
    assert.equal(doc.format, 'eln-handoff')
    assert.equal(doc.asOf, asOf)
    const { fields, ...rest } = doc
    assert.deepEqual(fields, expected)
    assert.equal(doc.execution.distinctRunCount, 1)
    assert.deepEqual(doc.runs.map((run: { records: string[] }) => run.records), [['R-01', 'R-02']])
    const records: ProcessRecord[] = doc.execution.records
    assert.deepEqual(records.map(r => [r.code, r.version]), [['R-01', 5], ['R-02', 6]])
    // Approved excerpts already contain numbers. The whole S5 link at #4
    // cannot stand in for the manual review's precise citation at #5.
    for (const row of records) {
      assert(row.evidence.every(ref => ref.status === 'text'))
      assert.deepEqual(row.evidence.map(ref => ref.location), locations)
      assert.deepEqual(row.evidence.map(r => [r.code, r.version, r.excerpt]), [
        ['S-01', 1, '−1.40 V'], ['S-02', 1, '−1.50 V'], ['S-02', 1, '下次计划调整搅拌条件'],
        ['S-03', 1, undefined], ['S-03', 1, '核对原始日志，B 组维持 −1.40 V'],
      ])
    }
    assert.doesNotMatch(json, /纸本与日志核对|S4 与 S2 纸本电位不符|核对 S5 日志后维持纸本电位|撤销本次人工核准|[a-f\d]{8}-[a-f\d]{4}-/i)
    assert.doesNotMatch(JSON.stringify(rest), /Ag\/AgCl|"quantity"|"fieldVersionId"/)
    return { ok: true, rest }
  })
  assert('rest' in checked, 'Invalid handoff ZIP')
  return checked.rest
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

async function check(page: Page, { title, target, locations }: FieldScenario) {
  const desk = region(page, '工作流')
  const panel = region(desk, '完整交接包')
  const scope = region(panel, '交接范围')
  const group = scope.getByRole('group', { name: '字段与量值', exact: true })
  const review = region(panel, '交接包预览')
  const shared = region(review, '包内字段与量值')
  const builds: string[] = []
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === endpoint) {
      builds.push(request.headers()['idempotency-key'] ?? '')
    }
  })
  await button(page, '工作流').click()
  await button(desk, '刷新列表').click()
  await desk.getByRole('complementary', { name: '已保存的工作流' })
    .getByRole('button', { name: new RegExp(title) }).click()
  await expect(button(desk, '修订工作流')).toBeEnabled()
  const [reply] = await Promise.all([response(page, '/choices'), button(desk, '完整交接包').click()])
  assert.equal(reply.status(), 200)
  assert.deepEqual(reply.request().postDataJSON(), target)
  const menu: unknown = await reply.json()
  assert(Check(handoffChoices, menu))
  const stamp = menu.workflow
  assert.equal(stamp.version, target.version)
  assert.deepEqual(menu.records.map(r => [r.code, r.version]), [['R-01', 5], ['R-02', 6]])
  assert(menu.fields, 'Missing public field choices')
  // Only the menu assigns public slot numbers. Neither the original private
  // field ID nor a cropped preview index is a valid selection key.
  assert.deepEqual(menu.fields.map(({ slot, ...field }) => field), [
    { ...upheld, canShareQuantity: true }, { ...undone, canShareQuantity: false },
  ])
  const fifth = menu.fields[0]!, sixth = menu.fields[1]!
  function control(action: string, field: HandoffFieldChoice) {
    const name = action + ' ' + field.record + ' · 第 ' + field.version + ' 版 · 槽位 ' + field.slot
    return group.getByRole('checkbox', { name, exact: true })
  }
  const share5 = control('分享字段', fifth), share6 = control('分享字段', sixth)
  const value = control('附带量值', fifth)
  async function defaults() {
    await expect(group).toBeVisible()
    await expect(group).toContainText('默认不分享字段')
    await expect(group).toContainText('此字段不可附带量值')
    await expect(group).not.toContainText(quantity.reference)
    await expect(group.getByRole('checkbox')).toHaveCount(3)
    await expect(share5).not.toBeChecked()
    await expect(share6).not.toBeChecked()
    await expect(value).not.toBeChecked()
    await expect(value).toBeDisabled()
    await expect(control('附带量值', sixth)).toHaveCount(0)
  }

  const operations: string[] = []
  const snapshots = new Set<string>()
  async function build(mode: 'private' | 'status' | 'quantity') {
    const attach = mode === 'quantity'
    const grant = ({ record, version, slot }: HandoffFieldChoice, quantity: boolean): FieldGrant =>
      ({ record, version, slot, quantity })
    const selection = mode === 'private' ? target : { ...target, fields: [grant(fifth, attach), grant(sixth, false)] }
    const expected = mode === 'private' ? undefined : [attach ? { ...upheld, quantity } : upheld, undone]
    const [preview] = await Promise.all([response(page, '/preview'), button(panel, '预览交接包').click()])
    assert.equal(preview.status(), 200)
    const operation = preview.headers()['x-handoff-operation']
    assert(Check(id, operation) && !operations.includes(operation))
    const request: unknown = preview.request().postDataJSON()
    assert(Check(handoffPreviewRequest, request))
    assert.deepEqual(request.selection, selection)
    assert.deepEqual(request.selected ?? [], [])
    assert.equal(request.includeDocuments, true)
    const view: unknown = await preview.json()
    assert(Check(handoffPreview, view))
    assert.deepEqual(view.preview.workflow, stamp)
    assert.deepEqual(view.preview.stepOrders, [1, 2])
    assert.deepEqual(view.preview.items, [])
    assert.equal(view.counts.distinctRuns, 1)
    assert.equal(view.counts.records, 2)
    assert.equal(view.counts.sources, 3)
    assert.deepEqual(view.fields, expected)
    assert(!snapshots.has(view.snapshotId))
    snapshots.add(view.snapshotId)
    await expect(review).toBeVisible()
    if (!expected) await expect(shared).toHaveCount(0)
    else {
      await expect(shared).toContainText('包内字段 2 项 · 附带量值 ' + Number(attach) + ' 项')
      const rows = shared.getByRole('listitem')
      await expect(rows).toHaveCount(2)
      await expect(rows.nth(0)).toContainText('R-01 · 第 5 版')
      await expect(rows.nth(0)).toContainText('实测 · 已确认')
      await expect(rows.nth(0)).toContainText('复核维持原值')
      await expect(rows.nth(0)).toContainText('S-03 · 第 1 版 · 记录依据第 5 项')
      await expect(rows.nth(0)).toContainText(attach ? '量值 −1.40 V · 参比 Ag/AgCl' : '未附带量值')
      await expect(rows.nth(1)).toContainText('R-02 · 第 6 版')
      await expect(rows.nth(1)).toContainText('实测 · 有争议')
      await expect(rows.nth(1)).toContainText('已撤销维持原值')
      await expect(rows.nth(1)).toContainText('未附带量值')
      await expect(rows.nth(1)).not.toContainText('S-03')
      await expect(rows.nth(1)).not.toContainText(quantity.reference)
    }
    if (!attach) await expect(review).not.toContainText(quantity.reference)
    const opened = await readDocuments(review, view, !!expected)
    assert.deepEqual(builds, operations)
    operations.push(operation)
    const [created] = await Promise.all([response(page, ''), button(review, '确认生成交接包').click()])
    assert.deepEqual(builds, operations)
    assert.equal(created.status(), 201)
    assert.equal(created.request().headers()['idempotency-key'], operation)
    const sent: unknown = created.request().postDataJSON()
    assert(Check(handoffBuildRequest, sent))
    assert.deepEqual(sent, { selection, selected: [], preview: view.preview.token, confirmed: true, allowMissing: false })
    const result: unknown = await created.json()
    assert(Check(handoffResult, result))
    assert.equal(result.snapshotId, view.snapshotId)
    assert.equal(result.generatedAt, view.generatedAt)
    assert.equal(result.missing, 0)
    const bytes = await download(button(panel, '下载 ZIP'), result)
    const rest = verifyArchive(bytes, expected, stamp.asOf, locations, opened)
    await button(panel, '再次生成').click()
    await defaults()
    return rest
  }

  await defaults()
  const baseline = await build('private')
  // Choose in reverse order. The two pins share a run, not an authorization.
  await share6.check()
  await expect(value).toBeDisabled()
  await share5.check()
  await expect(value).toBeEnabled()
  await expect(value).not.toBeChecked()
  assert.deepEqual(await build('status'), baseline)
  await share5.check()
  await value.check()
  await share6.check()
  await share5.uncheck()
  await expect(share6).toBeChecked()
  await expect(value).not.toBeChecked()
  await share5.check()
  await expect(value).not.toBeChecked()
  await value.check()
  assert.deepEqual(await build('quantity'), baseline)
  assert.equal(operations.length, 3)
  assert.deepEqual(builds, operations)
}

await withFieldDesk(check)
console.log('PASS AC29 synthetic Web — pinned v5/v6, five displayed documents match each ZIP across all three field grants')
