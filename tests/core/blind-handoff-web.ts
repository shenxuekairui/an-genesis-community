// node tests/core/blind-handoff-web.ts [--prepare-reader] — synthetic, exclusive PG and headless Edge.
// Separate the operator's checks from the two offline packets. No answers,
// identity, logs, receipts or human observations are exported to the reader.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { expect, type Locator, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { handoffChoices, handoffPreview, handoffResult, type HandoffResult } from '../../contracts/handoff-export.ts'
import { isHandoffInput } from '../../contracts/handoff-input.ts'
import { isWorkflowDetail, workflowList, workflowReceipt } from '../../contracts/workflows.ts'
import { createPrivateDirectory } from '../../infra/local/private-directory.ts'
import { blindCase, facts } from './blind-handoff-case.ts'
import { blindCsv } from './blind-handoff-csv.ts'
import { blindDocuments } from './blind-handoff-documents.ts'
import { blindReport } from './blind-handoff-report.ts'
import { seedBlind } from './blind-handoff-seed.ts'
import { checkBlind } from './blind-check.ts'
import { withConcurrentEdit } from './handoff-concurrent-edit.ts'
import { digest, withHandoffDesk } from './handoff-web-fixture.ts'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (root: Page | Locator, name: string) => root.getByRole('region', { name, exact: true })
const endpoint = (page: Page, path: string) => new URL('/api/v1/' + path, page.url()).href
const response = (page: Page, path: string, method = 'POST') =>
  page.waitForResponse(r => r.url() === endpoint(page, path) && r.request().method() === method)
const selected = (slots: number[]) => slots.map(slot => ({ selectionCode: 'S-06', version: 1, slot }))

async function download(control: Locator, name: string) {
  const [file] = await Promise.all([control.page().waitForEvent('download'), control.click()])
  try {
    assert(file.suggestedFilename() === name)
    return await readFile(await file.path())
  } finally { await file.delete() }
}

async function archive(panel: Locator, result: HandoffResult) {
  const [reply, bytes] = await Promise.all([
    response(panel.page(), 'handoffs/' + result.snapshotId + '/download', 'GET'),
    download(button(panel, '下载 ZIP'), 'an-genesis-' + result.snapshotId + '.zip'),
  ])
  assert.equal(reply.status(), 200)
  assert.equal(reply.headers()['content-type']?.split(';')[0], 'application/zip')
  assert(bytes.length === result.bytes && digest(bytes) === result.sha256)
  return bytes
}

// Download from the completed plan's fixed method. The new plan is created
// from exactly that saved template, never from the private source workflow.
async function methodAndPlan(desk: Locator, templateMarkdown: string, forbidden: string[], track: (key: string) => void) {
  const page = desk.page()
  const saved = desk.getByRole('complementary', { name: '已保存的工作流' })
  async function refresh() {
    const [reply] = await Promise.all([response(page, 'workflows', 'GET'), button(desk, '刷新列表').click()])
    assert.equal(reply.status(), 200)
    const list: unknown = await reply.json()
    assert(Check(workflowList, list))
    await expect(button(desk, '刷新列表')).toBeEnabled()
    return list.items
  }
  const prior = await refresh()
  assert.equal(prior.length, 3)
  const nextRead = () => page.waitForResponse(r => r.request().method() === 'GET' &&
    /\/api\/v1\/workflows\/[a-f0-9-]+\?version=1$/.test(r.url()))
  const [detail, zip] = await Promise.all([nextRead(), download(button(desk, '下载方法模板包'), 'template-v1.zip')])
  assert.equal(detail.status(), 200)
  const template: unknown = await detail.json()
  assert(isWorkflowDetail(template) && template.method?.kind === 'template')
  assert.equal(detail.url(), endpoint(page, 'workflows/' + template.workflowId + '?version=1'))
  assert(isDeepStrictEqual(template.method.snapshot, facts.method))
  const pins = { method: facts.method, templateMarkdown, forbidden }
  await checkBlind('method', zip, pins)
  const [source] = await Promise.all([
    nextRead(), saved.getByRole('button').filter({ hasText: template.code + ' · 第 1 版' }).click(),
  ])
  assert(source.status() === 200 && source.url() === detail.url() && isDeepStrictEqual(await source.json(), template))
  const groups = Number(await desk.getByRole('spinbutton', { name: '新计划组数', exact: true }).inputValue())
  assert.equal(groups, 1)
  const planUrl = endpoint(page, 'workflows/' + template.workflowId + '/plans')
  const writes: string[] = []
  page.on('request', req => {
    if (req.method() === 'GET' || !req.url().startsWith(endpoint(page, 'workflows'))) return
    writes.push(req.method() === 'POST' && req.url() === planUrl ? 'plan' : 'other')
  })
  const [write, read] = await Promise.all([
    response(page, 'workflows/' + template.workflowId + '/plans'), nextRead(), button(desk, '按此版本新建计划').click(),
  ])
  const key = write.request().headers()['idempotency-key']
  assert(key)
  track(key)
  assert.equal(write.status(), 201)
  assert.deepEqual(write.request().postDataJSON(), { version: 1, groups })
  const receipt: unknown = await write.json()
  assert(Check(workflowReceipt, receipt))
  const first: unknown = await read.json()
  assert(isWorkflowDetail(first) && first.workflowId === receipt.workflowId && first.version === 1)
  assert(read.status() === 200 && read.url() === endpoint(page, 'workflows/' + receipt.workflowId + '?version=1'))
  assert.deepEqual(first.graph, [{ dependsOn: [] }, { dependsOn: [1] }])
  const entry = saved.getByRole('button').filter({ hasText: first.code + ' · 第 1 版' })
  const counter = desk.getByTestId('workflow-run-count-value')
  async function count() {
    await expect(entry).toHaveAttribute('aria-pressed', 'true')
    await expect(counter).toBeVisible()
    const value = (await counter.innerText()).trim()
    assert.equal(value, '0')
    return Number(value)
  }
  const firstRuns = await count()
  await button(saved, '新建工作流').click()
  await expect(counter).toHaveCount(0)
  const [again] = await Promise.all([nextRead(), entry.click()])
  assert(again.status() === 200 && again.url() === read.url())
  const reopened: unknown = await again.json()
  await checkBlind('plan', { template, groups, receipt, first, firstRuns, reopened, reopenedRuns: await count() }, pins)
  const after = await refresh()
  assert.equal(after.length, prior.length + 1)
  assert(prior.every(old => after.some(item => isDeepStrictEqual(item, old))))
  assert(after.some(row => row.workflowId === first.workflowId && row.code === first.code && row.version === 1))
  assert.deepEqual(writes, ['plan'])
  return zip
}

type Packets = { handoff: Buffer, method: Buffer, brief: Buffer, index: Buffer }

async function prepare(packets: Packets) {
  const base = fileURLToPath(new URL('../../.local', import.meta.url))
  assert.equal(await realpath(base), resolve(base))
  const folder = 'blind-' + randomUUID()
  const root = join(base, folder)
  createPrivateDirectory(root)
  const save = async (part: string, name: string, data: Buffer) => {
    const path = join(root, part, name)
    await writeFile(path, data, { flag: 'wx', mode: 0o600 })
    assert((await readFile(path)).equals(data))
  }
  await mkdir(join(root, '01'))
  await mkdir(join(root, '02'))
  await save('01', 'reader.md', await readFile(new URL('../trial/blind/reader.md', import.meta.url)))
  await save('01', 'handoff.zip', packets.handoff)
  await save('01', 'brief.md', packets.brief)
  await save('01', 'index.md', packets.index)
  await save('02', 'plan-reader.md', await readFile(new URL('../trial/blind/plan-reader.md', import.meta.url)))
  await save('02', 'method.zip', packets.method)
  console.log('Local synthetic packets only, rounds 01 and 02: ' + folder)
}

const args = process.argv.slice(2)
assert(!args.length || (args.length === 1 && args[0] === '--prepare-reader'))
let packets: Packets | undefined
await withHandoffDesk(async (page, host, peer, track) => {
  const seed = await seedBlind(peer, host, track)
  const { input, mapping } = blindCase(seed.records, seed.stamp, host.chosen)
  assert(isHandoffInput(input))
  const { csv, text } = blindCsv(input)
  const documents = { ...blindDocuments(input), 'runs.csv': text }
  // Match the decision as prose. The two characters d1 also occur in the
  // SHA-256 of the standard method README and in arbitrary new plan IDs.
  const templateForbidden = [facts.title, seed.stamp.code, 'E-017', 'E-018', 'E-019', 'L-18', 'D1 采用', 'NMR_L18',
    '气泡', '搅拌', '−1.40', '−1.50', 'Ag/AgCl', 'fid', 'acqus', host.chosen.toString()]
  const brief = await blindReport(page, seed, track)
  // Reports use selection order, handoffs sorted pins. Only publish a
  // crosswalk after checking both the record and the revision for each row.
  const pins = await peer.owner.query(
    'SELECT code, record_id, revision_id FROM report_pins WHERE space_id=$1 ORDER BY position', [peer.alpha.spaceId])
  assert(isDeepStrictEqual(pins.rows, seed.records.map((record, i) => ({
    code: 'R-' + (i + 1), record_id: record.recordId, revision_id: record.revisionId,
  }))), 'Brief pins differ from the three approved revisions')
  const index = Buffer.from(['# 记录编号对照表', '', '| 简报 | 交接包 | 记录版本 |', '|---|---|---|',
    ...[mapping.records.A, mapping.records.B, mapping.records.C].map((code, i) =>
      '| R-' + (i + 1) + ' | ' + code + ' | ' + seed.records[i]!.version + ' |'), ''].join('\n'))
  const desk = region(page, '工作流')
  const panel = region(desk, '完整交接包')
  const review = region(panel, '交接包预览')
  const method = region(panel, '交接范围').getByRole('checkbox', { name: /^附带空白方法模板 · 第 1 版/ })
  const confirm = button(review, '确认生成交接包')
  const original = (slot: number) => review.getByRole('checkbox', {
    name: '附带 原件 ' + slot + ' · 原版 S-06 · 第 1 版 · 包内 S-06', exact: true,
  })
  const selection = { ...seed.target, methodVersion: 1 }

  await button(page, '工作流').click()
  const list = desk.getByRole('complementary', { name: '已保存的工作流' })
  await list.getByRole('button').filter({ hasText: facts.title }).click()
  await expect(desk.getByTestId('workflow-run-count-value')).toHaveText('3')
  const [choices] = await Promise.all([response(page, 'handoffs/choices'), button(desk, '完整交接包').click()])
  assert.equal(choices.status(), 200)
  const menu: unknown = await choices.json()
  assert(Check(handoffChoices, menu))
  assert.deepEqual(menu.workflow, seed.stamp)
  assert.deepEqual(menu.steps.map(s => s.records), input.process.steps.map(s => s.records))
  assert.deepEqual(menu.sources.map(s => s.kind), input.sources.map(s => s.kind))
  await expect(method).not.toBeChecked()
  await method.check()

  async function preview(slots: number[], missing: number) {
    const action = slots.length ? button(review, '重新预览') : button(panel, '预览交接包')
    const [reply] = await Promise.all([response(page, 'handoffs/preview'), action.click()])
    assert.equal(reply.status(), 200)
    assert(isDeepStrictEqual(reply.request().postDataJSON(), { selection, selected: selected(slots), includeDocuments: true }))
    const view: unknown = await reply.json()
    assert(Check(handoffPreview, view))
    assert.deepEqual(view.preview.workflow, seed.stamp)
    assert.equal(view.methodVersion, 1)
    assert.equal(view.external, 2)
    assert.equal(view.missing, missing)
    assert.equal(view.preview.totals.included, slots.length)
    assert.deepEqual(view.counts, { steps: 2, records: 3, discussions: 0, distinctRuns: 3, events: 1,
      sources: 6, measurements: 0, analysisVersions: 0 })
    const key = reply.headers()['x-handoff-operation']
    assert(key)
    return { view, key }
  }

  await preview([], 0)
  await original(1).check()
  await original(2).check()
  const before = await preview([1, 2], 0)
  const { rejected, handoff } = await host.withMissing(async () => {
    const [rejected] = await Promise.all([response(page, 'handoffs'), confirm.click()])
    assert.equal(rejected.status(), 409)
    assert.equal(rejected.request().headers()['idempotency-key'], before.key)
    const failure = await rejected.json()
    assert.equal(failure.error.code, 'ATTACHMENT_MISSING')
    assert.deepEqual(failure.error.details.missing, [mapping.missing])
    await expect(panel.getByRole('alert')).toContainText('原件读取失败')
    await expect(button(panel, '下载 ZIP')).toHaveCount(0)
    await expect(method).toBeChecked()
    await seed.missingEdit()
    await preview([], 1)
    await expect(original(1)).toHaveCount(0)
    await original(2).check()
    const { view, key } = await preview([2], 1)
    assert(key !== before.key && view.snapshotId !== before.view.snapshotId)
    await expect(original(2)).toBeChecked()
    await expect(original(3)).not.toBeChecked()
    await expect(confirm).toBeDisabled()
    const consent = review.getByRole('checkbox', { name: '我确认在缺少 1 件原件的情况下生成交接包' })
    await expect(consent).not.toBeChecked()
    await consent.check()
    await expect(confirm).toBeEnabled()
    const [reply] = await withConcurrentEdit(peer.owner, async () => {
      const [responseToBuild] = await Promise.all([response(page, 'handoffs'), confirm.click()])
      return responseToBuild
    }, seed.revise)
    assert.equal(reply.status(), 201)
    assert.equal(reply.request().headers()['idempotency-key'], key)
    assert(isDeepStrictEqual(reply.request().postDataJSON(), {
      selection, selected: selected([2]), preview: view.preview.token, confirmed: true, allowMissing: true,
    }))
    const result: unknown = await reply.json()
    assert(Check(handoffResult, result))
    assert(result.missing === 1 && result.snapshotId === view.snapshotId && result.generatedAt === view.generatedAt)
    const handoff = await archive(panel, result)
    await host.checkOtherAccount(result.snapshotId, seed.target)
    await checkBlind('handoff', handoff, {
      input, csv, documents, snapshotId: view.snapshotId, generatedAt: view.generatedAt,
      forbidden: seed.forbidden, templateForbidden,
    }, mapping)
    assert(isDeepStrictEqual(view.documents, documents), 'Five preview documents differ from pins')
    return { rejected, handoff }
  })
  await seed.afterRecovery()
  const pure = await methodAndPlan(desk, documents['template.md'], [...seed.forbidden, ...templateForbidden], track)
  packets = { handoff, method: pure, brief, index }
  return rejected
})
assert(packets)
if (args.length) await prepare(packets)
console.log('PASS synthetic handoff, fixed method and reopened plan. Human reading and devices untested.')
