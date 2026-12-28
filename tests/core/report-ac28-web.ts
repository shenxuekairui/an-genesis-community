// node tests/core/report-ac28-web.ts — exclusive local test cluster, no model.
import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { chromium, expect, type Browser, type Locator, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../contracts/identity.ts'
import { isReportSnapshot, type ReportSnapshot } from '../../contracts/report.ts'
import { reportCitation, reportReceipt } from '../../contracts/report-history.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { bootstrap } from '../../infra/local/database.ts'
import { localTls } from '../../infra/local/tls.ts'
import { attachWeb } from '../../infra/local/web.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { fillPrivate } from './private-field.ts'
import { sourceFixture } from './source-fixture.ts'
import { seedAc28 } from './report-ac28-fixture.ts'

type Scenario = Awaited<ReturnType<typeof seedAc28>>
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (root: Page | Locator, name: string) => root.getByRole('region', { name, exact: true })
const dialog = (page: Page, name: string) => page.getByRole('dialog', { name, exact: true })
const reports = '/api/v1/reports'

async function exchange(page: Page, method: 'GET' | 'POST', path: string, control: Locator) {
  const [reply] = await Promise.all([
    page.waitForResponse(r => r.request().method() === method && r.url().endsWith(reports + path)),
    control.click(),
  ])
  assert.equal(reply.status(), method === 'POST' && path === '' ? 201 : 200)
  return reply
}

const measurement = {
  kind: 'measurement', code: 'M-1', version: 1, recordVersion: 2, label: 'L-18 核磁',
  readings: [{ label: '积分', status: 'received' }],
}
const analysis = {
  kind: 'analysis', code: 'A-1', version: 3, selectedVersion: 1, label: 'A 组对照分析', body: 'PRIVATE_ANALYSIS',
  readings: [{ label: '产率估计', status: 'quantified', raw: '17.20', unit: '%' }],
}

function facts(snapshot: ReportSnapshot, scenario: Scenario) {
  assert.equal(snapshot.version, 1)
  assert.deepEqual(snapshot.citations.map(c => [c.code, c.version, c.analysisVersion ?? null]), [
    ['R-1', 1, null], ['R-2', 3, null], ['R-3', 1, null], ['R-4', 1, null],
    ['M-1', 1, null], ['A-1', 3, 1],
  ])
  assert(!snapshot.statements.some(s => s.kind === 'conclusion' || s.kind === 'hypothesis'))
  assert(!snapshot.comparisons.flatMap(group => group.rows).some(({ result }) =>
    result.state === 'quantified' && result.role === 'result'))
  const raw = JSON.stringify(snapshot)
  for (const item of [...scenario.privateIds, ...scenario.records.map(record => record.recordId),
    'PRIVATE_ANALYSIS', '未采用新版', '88.30', 'NMR_L18', '搅拌条件', 'E-018']) {
    assert(!raw.includes(item), 'Unexpected private or unselected material in the report')
  }
}

async function visible(page: Page, view: Locator, asOf: string) {
  await expect(view.locator('time')).toHaveText(asOf)
  const points = region(view, '简报要点')
  const done = region(points, '已执行')
  const summary = done.getByRole('listitem').filter({ hasText: '按运行去重' })
  await expect(summary).toContainText('所选 4 条记录中，按运行去重共开展 3 次（进行中 0，已结束 3，中止 0）')
  await expect(summary).toContainText('按回传事件去重共 1 次，不按文件或分析版本计数')
  await expect(summary.getByRole('button')).toHaveText(['R-1', 'R-2', 'R-3', 'R-4'])
  const returned = done.getByRole('listitem').filter({ hasText: '已登记检测回传，回传本身不表示已定量' })
  await expect(returned.getByRole('button')).toHaveText(['R-2'])
  await expect(done).toContainText('共 2 个分析版本，采用第 1 版')
  const discussion = region(points, '待测').getByRole('listitem').filter({ hasText: '已纳入讨论记录' })
  await expect(discussion.getByRole('button')).toHaveText(['R-4'])
  await expect(region(points, '缺项').getByText(/缺少已确认的定量结果，依据不足，无法比较结果高低/)).toBeVisible()
  await expect(region(points, '下一步')).toContainText('核对缺测项、争议值与选用的分析版本')
  await expect(region(points, '结论')).toHaveCount(0)
  await expect(region(points, '假设')).toHaveCount(0)

  const compare = region(view, '条件与结果比较')
  const table = (name: string) => compare.locator('table').filter({
    has: page.locator('caption strong').filter({ hasText: new RegExp('^' + name + '$') }),
  })
  for (const metric of ['pH', '产率']) {
    await expect(table(metric).locator('tbody th')).toHaveText(['R-1', 'R-2', 'R-3'])
    await expect(table(metric).getByRole('button')).toHaveText(['R-1', 'R-2', 'R-3'])
  }
  await expect(table('pH').locator('td strong')).toHaveText(['1.5 pH', '2.5 pH', '4.2 pH'])
  await expect(table('产率').locator('td strong')).toHaveText(['待检测', '已收数据待分析', '待检测'])
  await expect(table('积分').locator('td strong')).toHaveText('已收数据待分析')
  await expect(table('积分').getByRole('button')).toHaveText(['M-1', 'R-2'])
  const estimate = table('产率估计')
  await expect(estimate.locator('td strong')).toHaveText('已排除')
  await expect(estimate).toContainText('读数缺少已确认且无争议的依据')
  await expect(estimate).toContainText('17.20 %')
  await expect(estimate.getByRole('button')).toHaveCount(4)
  for (const code of ['A-1', 'M-1', 'R-1', 'R-2']) await expect(button(estimate, '查看依据 ' + code)).toBeVisible()
  await button(compare, '展开共同条件').click()
  await expect(table('电位')).toContainText('参比 Ag/AgCl')
  await expect(table('电位').locator('tbody tr')).toContainText(['−1.40 V', '−1.40 V', '−1.40 V'])
  await expect(view).not.toContainText(/排名|最高|最低|最优|导致|归因|因为|因果|已确认 · 定量结果|−1.50|88\.30|未采用新版|PRIVATE_ANALYSIS/)
}

const evidence = {
  'M-1': ['第 1 版', 'L-18 核磁', '对应记录第 2 版', '积分 已收数据待分析'],
  'A-1': ['第 3 版 · 分析第 1 版', 'A 组对照分析', 'PRIVATE_ANALYSIS', '产率估计 17.20 %'],
  'R-1': ['第 1 版', 'E-017 A 组 T-17 L-17', '1.5 pH'],
  'R-2': ['第 3 版', 'E-018 B 组 T-18 L-18 观察气泡', '2.5 pH', '−1.40 V · 参比 Ag/AgCl', '已收数据待分析'],
  'R-3': ['第 1 版', 'E-019 C 组 T-19 L-19', '4.2 pH'],
  'R-4': ['第 1 版', 'B 组 −1.50 V，下次改变搅拌条件。'],
} as const

async function citation(page: Page, view: Locator, code: keyof typeof evidence,
  scope: { reportId: string } | { operationId: string, recordIds: string[] }) {
  await button(view, '查看依据 ' + code).first().click()
  const open = button(view, '打开此版依据')
  const reply = 'reportId' in scope
    ? await exchange(page, 'GET', '/' + scope.reportId + '/versions/1/citations/' + code, open)
    : await exchange(page, 'POST', '/preview/citations/' + code, open)
  if (!('reportId' in scope)) {
    assert.deepEqual(reply.request().postDataJSON(), scope)
    assert.equal(await reply.request().headerValue('idempotency-key'), null)
  }
  const data: unknown = await reply.json()
  assert(Check(reportCitation, data))
  assert.equal(data.code, code)
  if (code === 'M-1') assert.deepEqual(data, measurement)
  if (code === 'A-1') assert.deepEqual(data, analysis)
  const [version, ...lines] = evidence[code]
  const detail = dialog(page, '简报依据 ' + code + ' · ' + version)
  await expect(detail).toBeVisible()
  for (const line of lines) await expect(detail).toContainText(line)
  await expect(detail).not.toContainText(/未采用新版|88\.30/)
  await page.keyboard.press('Escape')
  await expect(detail).toBeHidden()
}

async function check(page: Page, scenario: Scenario) {
  const posts: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST' && path.startsWith(reports)) posts.push(path.slice(reports.length))
  })
  await button(page.getByRole('navigation', { name: '实验手记' }), '比较与简报').click()
  const desk = region(page, '简报工作台')
  const recordIds = scenario.records.map(r => r.recordId)
  for (const id of recordIds) await desk.getByRole('checkbox', { name: new RegExp(id) }).check()
  const preview = await exchange(page, 'POST', '/preview', button(desk, '生成简报预览'))
  assert.deepEqual(preview.request().postDataJSON(), { recordIds })
  const operationId = preview.headers()['x-report-operation']
  assert(Check(id, operationId))
  const snapshot: unknown = await preview.json()
  assert(isReportSnapshot(snapshot))
  facts(snapshot, scenario)
  const view = region(desk, '比较与简报')
  await visible(page, view, snapshot.asOf)
  await citation(page, view, 'M-1', { operationId, recordIds })
  await citation(page, view, 'A-1', { operationId, recordIds })

  // Reading preview evidence must not consume the operation used for the first save.
  await button(desk, '保存为简报').click()
  const created = await exchange(page, 'POST', '', button(dialog(page, '保存这份简报？'), '确认保存第 1 版'))
  assert.deepEqual(created.request().postDataJSON(), { recordIds })
  assert.equal(created.request().headers()['idempotency-key'], operationId)
  const receipt: unknown = await created.json()
  assert(Check(reportReceipt, receipt))
  assert.equal(receipt.version, 1)
  const saved = region(region(page, '已保存的简报'), '比较与简报')
  await visible(page, saved, snapshot.asOf)
  for (const code of ['M-1', 'A-1', 'R-1', 'R-2', 'R-3', 'R-4'] as const) {
    await citation(page, saved, code, { reportId: receipt.reportId })
  }
  assert.deepEqual(posts, ['/preview', '/preview/citations/M-1', '/preview/citations/A-1', ''])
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
    const scenario = await seedAc28(fixture)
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
    assert.deepEqual(errors, [])
  } finally {
    try { await browser?.close() } finally {
      try {
        await api.close()
        // The new synthetic account owns only the frozen AC28 material.
        // Clear dependent rows first, including on a partially committed run.
        await transaction(fixture.owner, async db => {
          for (const table of ['report_pins', 'report_revisions', 'report_baselines',
            'analysis_events', 'measurements', 'record_sources', 'record_links', 'events',
            'runs', 'revisions', 'records', 'field_versions', 'source_versions', 'sources', 'operations']) {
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
console.log('PASS AC28 Web — 3 runs, 1 return, missing yields, selected analysis excluded, 6 pinned citations')
