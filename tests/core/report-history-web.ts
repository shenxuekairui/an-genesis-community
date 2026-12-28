// node tests/core/report-history-web.ts — exclusive local test cluster.
// Only the underlying experiment is seeded and advanced through the fixture.
// Every report request, including creation and recovery, comes from the Web UI.
import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { chromium, expect, type Browser, type Locator, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import { id } from '../../contracts/identity.ts'
import type { BindingDetail } from '../../contracts/record-bindings.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { isReportSnapshot, type ReportSnapshot } from '../../contracts/report.ts'
import { reportReceipt, type SavedReport } from '../../contracts/report-history.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { bootstrap } from '../../infra/local/database.ts'
import { localTls } from '../../infra/local/tls.ts'
import { attachWeb } from '../../infra/local/web.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { checkDeskWidths } from './desk-widths.ts'
import { fillPrivate } from './private-field.ts'
import { printedPages } from './report-pdf-inspect.ts'
import { sourceFixture } from './source-fixture.ts'
import { reportScopeChecks } from './report-scope-web.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
const marker = '预览时的合成原文甲'
const changed = '预览后更正的合成原文乙'
const metric = '混合假设'
const hypothesis = '短时搅拌可能使混合不均'
const revisedHypothesis = '静置时间可能影响分层'
const statement = '记录中的“' + metric + '”是假设，内容见原记录。'
const prose = '手写判断甲，见 R-1。'
const interim = '第二次核对意见乙。'
const unsaved = '尚未保存的修改丙。'
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (root: Page | Locator, name: string) => root.getByRole('region', { name, exact: true })
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true })
const reports = '/api/v1/reports'
const previewCitation = '/preview/citations/R-1'

async function seed({ alpha, app, origin }: Fixture) {
  async function write<T>(path: string, payload: object) {
    const patch = path.startsWith('records/')
    const reply = await app.inject({
      method: patch ? 'PATCH' : 'POST', url: '/api/v1/' + path, payload,
      headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': randomUUID() },
    })
    assert.equal(reply.statusCode, patch ? 200 : 201)
    return reply.json<T>()
  }
  const { fieldVersionId } = await write<FieldVersion>('field-definitions', { definition: {
    label: '浓度', meaning: '浓度', subject: '苹果酸', method: '合成配制', role: 'actual', input: { kind: 'quantity', unit: 'M' },
  } })
  const { fieldVersionId: hypothesisId } = await write<FieldVersion>('field-definitions', { definition: {
    label: metric, meaning: '混合条件', subject: '苹果酸', method: '讨论', role: 'hypothesis', input: { kind: 'text' },
  } })
  const bindings = (raw: string, text: string) => ({ fields: [
    { fieldVersionId, entry: {
      fieldVersionId, role: 'actual', status: 'confirmed', disputed: false, evidence: [],
      value: { kind: 'quantity', raw, unit: 'M' },
    } },
    { fieldVersionId: hypothesisId, entry: {
      fieldVersionId: hypothesisId, role: 'hypothesis', status: 'confirmed', disputed: false, evidence: [],
      value: { kind: 'text', raw: text },
    } },
  ] })
  const first = await write<RecordReceipt>('records', {
    record: { kind: 'experiment', execution: 'ended', confirmExecution: true, body: marker },
    bindings: bindings('0.100', hypothesis),
  })
  assert.equal(first.version, 1)
  const path = 'records/' + first.recordId
  return { first, async advance() {
    const second = await write<RecordReceipt>(path, {
      baseVersion: 1, bindings: bindings('0.225', revisedHypothesis), reason: '合成修订',
    })
    const third = await write<RecordReceipt>(path, { baseVersion: 2, changes: { body: changed } })
    assert.equal(second.version, 2)
    assert.equal(third.version, 3)
    assert.equal(third.recordId, first.recordId)
    const current = await app.inject({
      method: 'GET', url: '/api/v1/' + path + '/fields', headers: { origin, cookie: alpha.cookie },
    })
    assert.equal(current.statusCode, 200)
    const detail = current.json<BindingDetail>()
    assert.equal(detail.revisionId, third.revisionId)
    assert.deepEqual(detail.bindings?.fields.find(f => f.fieldVersionId === hypothesisId)?.entry?.value,
      { kind: 'text', raw: revisedHypothesis })
  } }
}

async function exchange(page: Page, method: 'GET' | 'POST', path: string, control: Locator) {
  const [reply] = await Promise.all([
    page.waitForResponse(r => r.request().method() === method && r.url().endsWith(reports + path)),
    control.click(),
  ])
  assert.equal(reply.status(), method === 'POST' && path !== '/preview' && path !== previewCitation ? 201 : 200)
  return reply
}

async function downloads(page: Page, panel: Locator, snapshot: ReportSnapshot, version: number, saved: string) {
  for (const [name, ext] of [['下载 HTML', 'html'], ['下载 Markdown', 'md'], ['下载 CSV', 'csv']] as const) {
    const [file] = await Promise.all([page.waitForEvent('download'), button(panel, name).click()])
    try {
      assert(file.suggestedFilename().endsWith('.' + ext))
      const text = await readFile(await file.path(), 'utf8')
      for (const fact of [snapshot.asOf, snapshot.title, 'R-1', '0.100 M', statement]) {
        assert(text.includes(fact), ext + ' missing fact')
      }
      for (const value of [hypothesis, revisedHypothesis]) assert(!text.includes(value), ext + ' leaked hypothesis text')
      for (const excluded of [changed, '0.225', unsaved, interim]) assert(!text.includes(excluded), ext + ' leaked a later value')
      assert(!/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i.test(text))
      if (ext === 'csv') {
        assert(text.includes('"简报","' + snapshot.title + '",' + version + ',"' + snapshot.asOf + '"'))
        assert(text.includes('"比较"') && text.includes('"浓度"') && !text.includes('手写判断甲'))
      } else {
        assert(text.includes('简报第 ' + version + ' 版'))
        if (saved) assert(text.includes(saved), ext + ' missing saved body')
        else assert(!text.includes('手写判断甲'), ext + ' leaked draft')
      }
    } finally { await file.delete() }
  }
}

async function downloadPdf(page: Page, panel: Locator, edition: SavedReport) {
  const { reportId, version, snapshot, body } = edition
  const endpoint = new URL(reports + '/' + reportId + '/versions/' + version + '/pdf', page.url()).href
  const name = 'an-genesis-report-v' + version + '.pdf'
  // The server may spend up to 30 seconds printing in an isolated Edge process.
  const timeout = 35_000
  const [reply, file] = await Promise.all([
    page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'GET', { timeout }),
    page.waitForEvent('download', { timeout }),
    button(panel, '下载 PDF').click(),
  ])
  try {
    assert.equal(reply.status(), 200)
    assert.equal(reply.request().postData(), null)
    const headers = reply.headers()
    assert.equal(headers['cache-control'], 'no-store')
    assert.equal(headers['content-type'], 'application/pdf')
    assert.equal(headers['content-disposition'], 'attachment; filename="' + name + '"')
    assert.equal(headers['x-report-id'], reportId)
    assert.equal(headers['x-report-version'], String(version))
    assert.equal(file.suggestedFilename(), name)
    const bytes = await readFile(await file.path())
    assert(bytes.length > 0 && bytes.length <= 16 * 1024 * 1024)
    assert.equal(headers['content-length'], String(bytes.length))
    assert(bytes.equals(await reply.body()), 'Downloaded PDF differs from the authorized response')

    // Parse the downloaded font programs and glyph mappings, not the DOM or a
    // second render. Version 1 has no prose even when the editor already does.
    const { pages, embedded } = printedPages(bytes)
    assert(embedded > 0 && pages.length > 0)
    const printed = pages.join('')
    const compact = (value: string) => value.replace(/\s+/gu, '')
    for (const phrase of [snapshot.title, '简报第 ' + version + ' 版', '数据截止', snapshot.asOf,
      snapshot.selection, '浓度', '原始表达 0.100 M', '[R-1]', statement]) {
      assert(printed.includes(compact(phrase)), 'Missing PDF content: ' + phrase)
    }
    assert.equal(printed.includes('手写正文'), !!body)
    if (body) assert.equal(printed.split(compact(body)).length, 2, 'Saved prose missing or duplicated')
    for (const excluded of [prose, interim, unsaved, marker, changed, '0.225 M', hypothesis, revisedHypothesis]) {
      if (excluded !== body) assert(!printed.includes(compact(excluded)), 'PDF leaked an unrelated version or draft')
    }
    assert(!/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i.test(printed))
  } finally { await file.delete() }
}

async function citation(page: Page, view: Locator, scope: { path: string, version: number } |
  { operationId: string, recordIds: string[] }) {
  const claim = region(view, '假设')
  await expect(claim).toContainText(statement)
  for (const value of [hypothesis, revisedHypothesis]) await expect(view).not.toContainText(value)
  await button(claim, '查看依据 R-1').click()
  const open = button(view, '打开此版依据')
  const reply = 'path' in scope
    ? await exchange(page, 'GET', scope.path + '/versions/' + scope.version + '/citations/R-1', open)
    : await exchange(page, 'POST', previewCitation, open)
  assert.equal(reply.headers()['cache-control'], 'no-store')
  if (!('path' in scope)) {
    assert.deepEqual(reply.request().postDataJSON(), scope)
    assert.equal(await reply.request().headerValue('idempotency-key'), null)
  }
  assert.deepEqual(await reply.json(), {
    kind: 'record', code: 'R-1', version: 1, body: marker, sections: {},
    fields: [{ metric: '浓度', role: 'actual', unit: 'M', raw: '0.100', decision: 'confirmed', disputed: false, detection: 'quantified' }],
    hypotheses: [{ metric, text: hypothesis }],
  })
  const evidence = dialog(page, '简报依据 R-1 · 第 1 版')
  await expect(evidence.getByText(marker, { exact: true })).toBeVisible()
  await expect(evidence).toContainText(metric)
  await expect(evidence.getByText(hypothesis)).toBeVisible()
  await expect(evidence).not.toContainText(revisedHypothesis)
  await expect(evidence).not.toContainText(changed)
  await page.keyboard.press('Escape')
  await expect(evidence).toBeHidden()
}

async function check(page: Page, scenario: Awaited<ReturnType<typeof seed>>) {
  const posts: string[] = []
  const pdfRequests: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST' && path.startsWith(reports)) posts.push(path.slice(reports.length))
    if (path.startsWith(reports + '/') && path.endsWith('/pdf')) pdfRequests.push(request.method() + ' ' + path)
  })
  const nav = page.getByRole('navigation', { name: '实验手记' })
  await button(nav, '比较与简报').click()
  const desk = region(page, '简报工作台')
  await desk.getByRole('searchbox', { name: '筛选本页记录' }).fill(marker)
  await desk.getByRole('checkbox', { name: new RegExp(marker) }).check()
  const preview = await exchange(page, 'POST', '/preview', button(desk, '生成简报预览'))
  const selection = { recordIds: [scenario.first.recordId] }
  assert.deepEqual(preview.request().postDataJSON(), selection)
  const operation = preview.headers()['x-report-operation']
  assert(Check(id, operation))
  const raw: unknown = await preview.json()
  assert(isReportSnapshot(raw))
  const snapshot = raw
  assert.equal(snapshot.version, 1)
  assert.equal(snapshot.citations.length, 1)
  assert.equal(snapshot.citations[0]!.version, 1)
  assert.deepEqual(snapshot.statements.filter(row => row.kind === 'hypothesis'),
    [{ kind: 'hypothesis', text: statement, refs: ['R-1'] }])
  const serialized = JSON.stringify(snapshot)
  for (const value of [hypothesis, revisedHypothesis]) assert(!serialized.includes(value))
  assert(snapshot.comparisons.some(group => group.rows.some(row =>
    row.result.state === 'quantified' && row.result.original === '0.100 M')))
  await button(desk, '编辑正文').click()
  await expect(button(desk, '下载 PDF')).toHaveCount(0)
  const draft = desk.getByLabel('正文草稿', { exact: true })
  await draft.fill(prose)
  await scenario.advance()
  // Open the preview citation only after both the field and the record body have changed.
  await citation(page, region(desk, '比较与简报'), { operationId: operation, ...selection })
  await expect(draft).toHaveValue(prose)
  const save = button(desk, '保存为简报')
  const confirm = dialog(page, '保存这份简报？')
  await save.click()
  await button(confirm, '取消').click()
  await expect(confirm).toBeHidden()
  await expect(draft).toHaveValue(prose)
  assert.deepEqual(posts, ['/preview', previewCitation])
  await save.click()
  const created = await exchange(page, 'POST', '', button(confirm, '确认保存第 1 版'))
  assert.deepEqual(created.request().postDataJSON(), selection)
  assert.equal(created.request().headers()['idempotency-key'], operation)
  const receipt: unknown = await created.json()
  assert(Check(reportReceipt, receipt))
  assert.equal(receipt.version, 1)
  const { reportId } = receipt
  const path = '/' + reportId
  const keys = new Set([operation])
  const panel = region(page, '已保存的简报')
  const body = panel.getByLabel('正文草稿', { exact: true })
  const view = region(panel, '比较与简报')
  const text = (version: number) => ['', '', prose, interim, prose][version]!
  function edition(version: number) {
    return { reportId, version, snapshot: { ...snapshot, version }, body: text(version), restores: version === 4 ? 2 : null }
  }
  async function displayed(version: number) {
    await expect(view).toContainText('简报第 ' + version + ' 版')
    await expect(view.locator('time')).toHaveText(snapshot.asOf)
    await expect(button(panel, '读取最新版')).toBeEnabled()
  }
  async function older(version: number) {
    await panel.getByLabel('查看版本号').fill(String(version))
    const reply = await exchange(page, 'GET', path + '?version=' + version, button(panel, '查看此版'))
    assert.deepEqual(await reply.json(), edition(version))
    await displayed(version)
    await expect(body).toHaveCount(0)
    await expect(region(view, '简报正文')).toContainText(text(version) || '本版没有附加正文。')
  }
  async function commit(version: number, control: Locator) {
    const restore = version === 4
    const reply = await exchange(page, 'POST', path + (restore ? '/restore' : '/edit'), control)
    assert.deepEqual(reply.request().postDataJSON(), restore
      ? { baseVersion: 3, fromVersion: 2 } : { baseVersion: version - 1, body: text(version) })
    const key = reply.request().headers()['idempotency-key']
    assert(Check(id, key) && !keys.has(key))
    keys.add(key)
    assert.deepEqual(await reply.json(), { reportId, version })
    await displayed(version)
    await expect(body).toHaveValue(text(version))
    await expect(panel.getByText('已保存第 ' + version + ' 版', { exact: true })).toBeVisible()
  }

  await displayed(1)
  await expect(body).toHaveValue(prose)
  const first = await exchange(page, 'GET', path, button(panel, '读取最新版'))
  assert.deepEqual(await first.json(), edition(1))
  await expect(body).toHaveValue(prose)
  await downloadPdf(page, panel, edition(1))
  await expect(body).toHaveValue(prose)
  await page.setViewportSize({ width: 390, height: 844 })
  await button(panel, '返回简报列表').click()
  const discard = dialog(page, '放弃未保存的正文？')
  await button(discard, '保留草稿').click()
  await expect(body).toHaveValue(prose)
  await downloads(page, panel, snapshot, 1, '')
  await commit(2, button(panel, '保存简报版本'))
  await body.fill(interim)
  await checkDeskWidths(page, panel, 'D01 saved report')
  await older(1)
  await citation(page, view, { path, version: 1 })
  await expect(button(panel, '恢复此版')).toBeDisabled()
  await button(panel, '返回最新版').click()
  await expect(body).toHaveValue(interim)
  await citation(page, view, { path, version: 2 })
  await downloads(page, panel, snapshot, 2, prose)
  await expect(body).toHaveValue(interim)
  await commit(3, button(panel, '保存简报版本'))
  await older(2)
  const restore = dialog(page, '恢复简报正文')
  await button(panel, '恢复此版').click()
  await expect(restore).toContainText('将第 2 版正文保存为第 4 版')
  await button(restore, '取消恢复').click()
  await expect(restore).toBeHidden()
  assert.deepEqual(posts, ['/preview', previewCitation, '', path + '/edit', path + '/edit'])
  await button(panel, '恢复此版').click()
  await commit(4, button(restore, '确认恢复'))
  await expect(panel).toContainText('恢复自第 2 版')

  await button(panel, '关闭已保存简报').click()
  const list = await exchange(page, 'GET', '', button(page, '查看已保存简报'))
  assert.deepEqual(await list.json(), {
    items: [{ reportId, version: 4, asOf: snapshot.asOf, title: snapshot.title }], next: null,
  })
  const opened = await exchange(page, 'GET', path, panel.getByRole('button', { name: new RegExp(reportId) }))
  assert.deepEqual(await opened.json(), edition(4))
  await displayed(4)
  await expect(body).toHaveValue(prose)
  await citation(page, view, { path, version: 4 })
  await body.fill(unsaved)
  await downloads(page, panel, snapshot, 4, prose)
  await page.setViewportSize({ width: 1366, height: 900 })
  await downloadPdf(page, panel, edition(4))
  await expect(body).toHaveValue(unsaved)
  await older(3)
  await downloadPdf(page, panel, edition(3))
  await expect(button(panel, '恢复此版')).toBeDisabled()
  await button(panel, '返回最新版').click()
  await expect(body).toHaveValue(unsaved)
  await button(panel, '放弃正文修改').click()
  await button(discard, '确认放弃').click()
  await expect(body).toHaveValue(prose)
  assert.deepEqual(posts, ['/preview', previewCitation, '', path + '/edit', path + '/edit', path + '/restore'])
  assert.deepEqual(pdfRequests, [1, 4, 3].map(version => 'GET ' + reports + path + '/versions/' + version + '/pdf'))
  assert.equal(keys.size, 4)
}

async function run() {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  socket.close()
  await once(socket, 'close')
  assert(address && typeof address !== 'string')
  const { port } = address
  const origin = 'https://localhost:' + port
  const tls = localTls('test')
  const key = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
  const pin = createHash('sha256').update(key).digest('base64')
  const fixture = await sourceFixture()
  const { pool, limits, storage, admin, alpha } = fixture
  const api = secureApi({ pool, limits, storage, origin }, tls)
  let browser: Browser | undefined
  try {
    const scenario = await seed(fixture)
    await attachWeb(api, randomUUID())
    await api.listen({ host: '127.0.0.1', port })
    browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-certificate-errors-spki-list=' + pin] })
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
    context.setDefaultTimeout(10000)
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.name))
    page.on('response', response => {
      const path = new URL(response.url()).pathname
      if (response.status() < 400 || (path === '/api/v1/session' && response.status() === 401)) return
      errors.push(response.status() + ' ' + path.replace(/[0-9a-f-]{36}/g, ':id'))
    })
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (request.method() === 'POST' && /^\/api\/v1\/(ai\/(previews|jobs)|jobs\/[^/]+\/retry)$/.test(path)) {
        errors.push('unexpected model preview or dispatch')
      }
    })
    await page.goto(origin)
    await fillPrivate(page.getByLabel('账号', { exact: true }), admin.login)
    await fillPrivate(page.getByLabel('密码', { exact: true }), admin.password)
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + '/api/v1/sessions' && r.request().method() === 'POST'),
      button(page, '登录').click(),
    ])
    assert.equal(response.status(), 200)
    const login = await response.json()
    assert.equal(login.spaceId, alpha.spaceId)
    assert.equal(login.aiEnabled, false)
    await page.getByText('已准备离线页面', { exact: true }).waitFor()
    await check(page, scenario)
    await reportScopeChecks(page, fixture)
    assert.deepEqual(errors, [])
  } finally {
    try { await browser?.close() } finally {
      try {
        await api.close()
        // The new synthetic account owns the report and the scope fixtures.
        // Clear dependent rows first, including on a partially committed run.
        await transaction(fixture.owner, async db => {
          for (const table of ['report_pins', 'report_revisions', 'report_baselines',
            'structured_views', 'folder_records', 'folders', 'runs', 'events', 'revisions',
            'records', 'field_versions', 'operations']) {
            await db.query('DELETE FROM ' + table + ' WHERE space_id=$1', [alpha.spaceId])
          }
        })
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
console.log('PASS D01/D02 synthetic Web — four versions, pinned citation, draft isolation, restore, nine text downloads and three PDFs')
