// node tests/core/report-status-web.ts — exclusive local test cluster, no model.
import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { chromium, expect, type Browser, type Locator, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../contracts/identity.ts'
import { isReportSnapshot, type ReportSnapshot } from '../../contracts/report.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { FieldDefinition, FieldVersion } from '../../contracts/field-definition.ts'
import type { FieldValue } from '../../contracts/field-value.ts'
import type { Measurement } from '../../contracts/measurements.ts'
import type { RecordBindings } from '../../contracts/record-bindings.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { bootstrap } from '../../infra/local/database.ts'
import { localTls } from '../../infra/local/tls.ts'
import { attachWeb } from '../../infra/local/web.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { fillPrivate } from './private-field.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (root: Page | Locator, name: string) => root.getByRole('region', { name, exact: true })
const reports = '/api/v1/reports'
const readings = [
  ['unrecorded', '未记录'], ['pending', '待检测'], ['received', '已收数据待分析'],
  ['not_detected', '未检出'], ['failed', '检测失败'], ['below_loq', '低于定量限'],
] as const

function quantity(pin: FieldVersion, raw: string, options: Partial<Pick<FieldValue, 'status' | 'reference' | 'disputed'>> = {}) {
  const { fieldVersionId, definition: { role, input } } = pin
  assert(input.kind === 'quantity')
  const entry: FieldValue = {
    fieldVersionId, role, evidence: [], status: 'confirmed', disputed: options.status === 'disputed', ...options,
    value: { kind: 'quantity', raw, unit: input.unit },
  }
  return { fieldVersionId, entry }
}

// Only prepare source material here. The browser chooses the records and requests the preview.
async function seed({ app, alpha, origin }: Fixture) {
  async function write<T>(path: string, payload: object) {
    const reply = await app.inject({
      method: 'POST', url: '/api/v1/' + path, payload,
      headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': randomUUID() },
    })
    assert.equal(reply.statusCode, 201, path)
    assert.equal(reply.headers['cache-control'], 'no-store')
    return reply.json<T>()
  }
  const { sourceId, version } = await write<SourceReceipt>('sources', {
    kind: 'text', text: '合成原表 PRIVATE_STATUS_SHEET，甲乙丙丁分别登记产率。',
  })
  function field(label: string, subject: string, unit: string, role: FieldDefinition['role'] = 'actual') {
    const definition: FieldDefinition = { label, meaning: label, subject, role, method: '合成方法', input: { kind: 'quantity', unit } }
    return write<FieldVersion>('field-definitions', { definition })
  }
  function run(body: string, fields: RecordBindings['fields']) {
    return write<RecordReceipt>('records', {
      record: { kind: 'experiment', execution: 'ended', confirmExecution: true, body, sourceRefs: [{ sourceId, version }] },
      bindings: { fields },
    })
  }
  const yieldPin = await field('产率', '合成产物', '%', 'result')
  const molar = await field('浓度', '苹果酸', 'M')
  const potential = await field('电位', '工作电极', 'V')
  const a = await run('甲 确认零', [
    quantity(yieldPin, '0.00'), quantity(molar, '0.1'), quantity(potential, '−1.40', { reference: 'Ag/AgCl' }),
  ])
  const milli = await write<FieldVersion>('field-definitions', {
    fieldId: molar.fieldId, baseVersion: molar.version,
    definition: { ...molar.definition, label: '改名后浓度', input: { kind: 'quantity', unit: 'mM' } },
  })
  const b = await run('乙 待核定', [
    quantity(yieldPin, '0.0', { status: 'pending' }), quantity(milli, '100'), quantity(potential, '−1.40', { reference: 'RHE' }),
  ])
  const c = await run('丙 争议零', [
    quantity(yieldPin, '0.000', { status: 'disputed' }), quantity(await field('浓度', '柠檬酸', 'mM'), '100'),
    quantity(potential, '−1.40'),
  ])
  const d = await run('丁 已标争议', [quantity(yieldPin, '99.0', { disputed: true })])
  const measurement = await write<Measurement>('measurements', {
    record: a, label: '补充读数', assets: [], readings: [
      ...readings.map(([status]) => ({ label: '产率', status })),
      { label: '产率', status: 'quantified', raw: '0', unit: '%' },
    ],
  })
  const recordIds = [a, b, c, d].map(record => record.recordId)
  return { recordIds, privateIds: [...recordIds, sourceId, measurement.measurementId] }
}

type Scenario = Awaited<ReturnType<typeof seed>>
const disputes = [
  ['R-3', '0.000 %', '有争议，待裁决'],
  ['R-4', '99.0 %', '有争议，待裁决'],
] as const
// The unreviewed reading mentions 争议 in its reason but has no explicit dispute.
const excluded = [
  ['R-2', '0.0 %', '待确认'], ...disputes,
  ['R-3', '−1.40 V', '参比未知，无法比较'],
  ['M-1 读数 7', '0 %', '读数缺少已确认且无争议的依据'],
] as const

function facts(snapshot: ReportSnapshot, scenario: Scenario) {
  assert.deepEqual(snapshot.citations.map(c => [c.code, c.version]), [
    ['R-1', 1], ['R-2', 1], ['R-3', 1], ['R-4', 1], ['M-1', 1],
  ])
  const rows = snapshot.comparisons.flatMap(group => group.rows)
  assert.equal(rows.length, 17)
  assert.deepEqual(rows.filter(r => r.result.state === 'quantified' && r.result.value === 0), [{
    subject: 'R-1', refs: ['R-1'],
    result: { state: 'quantified', value: 0, original: '0.00 %', role: 'result', decision: 'confirmed', disputed: false },
  }])
  assert.deepEqual(rows.filter(r => r.result.state === 'excluded'), excluded.map(([subject, original, reason]) => ({
    subject, refs: subject.startsWith('M-') ? ['M-1', 'R-1'] : [subject], result: { state: 'excluded', original, reason },
  })))
  const raw = JSON.stringify(snapshot)
  for (const value of [...scenario.privateIds, 'PRIVATE_STATUS_SHEET']) assert(!raw.includes(value))
}

async function comparisons(page: Page, view: Locator, asOf: string) {
  const points = region(view, '简报要点')
  await expect(points).toContainText('检测失败')
  await expect(points).toContainText('电位 的上下文或单位不同')
  await expect(points).toContainText('浓度 的上下文或单位不同')
  const originalPoints = await points.innerText()
  const compare = region(view, '条件与结果比较')
  const filter = compare.getByRole('combobox', { name: '按状态筛选' })
  const rows = compare.locator('tbody tr')
  const table = (metric: string, context: string) => compare.locator('table').filter({
    has: page.locator('caption strong').filter({ hasText: new RegExp('^' + metric + '$') }),
  }).filter({ hasText: context })
  async function show(value: string, label: string, count: number) {
    await expect(filter.locator('option[value="' + value + '"]')).toHaveText(label)
    await filter.selectOption(value)
    await expect(filter).toHaveValue(value)
    await expect(rows).toHaveCount(count)
    await expect(view.locator('time')).toHaveText(asOf)
    assert.equal(await points.innerText(), originalPoints)
  }
  async function exclusions(expected: typeof excluded | typeof disputes) {
    for (const [i, [subject, original, reason]] of expected.entries()) {
      const row = rows.nth(i)
      await expect(row.locator('th')).toHaveText(subject)
      await expect(row.locator('td strong')).toHaveText('已排除')
      await expect(row.locator('td').first().locator('span')).toHaveText([reason, '原始表达　' + original])
      await expect(row.getByRole('button')).toHaveText(subject.startsWith('M-') ? ['M-1', 'R-1'] : [subject])
    }
  }

  await expect(filter).toHaveValue('all')
  const apple = table('浓度', '对象 苹果酸')
  await expect(apple).toHaveCount(0)
  await button(compare, '展开共同条件').click()
  await expect(rows).toHaveCount(17)
  await expect(apple.locator('caption small')).toHaveText('共同条件')
  await expect(apple.locator('tbody th')).toHaveText(['R-1', 'R-2'])
  await expect(apple.locator('td strong')).toHaveText(['100 mM', '100 mM'])
  await expect(apple.locator('td span').filter({ hasText: '原始表达' })).toHaveText(['原始表达　0.1 M', '原始表达　100 mM'])
  await expect(apple.getByRole('button')).toHaveText(['R-1', 'R-2'])
  const lemon = table('浓度', '对象 柠檬酸')
  await expect(lemon.locator('tbody th')).toHaveText(['R-3'])
  await expect(lemon.locator('td strong')).toHaveText('100 mM')
  for (const [reference, code] of [['Ag/AgCl', 'R-1'], ['RHE', 'R-2']] as const) {
    const known = table('电位', '参比 ' + reference)
    await expect(known.locator('tbody th')).toHaveText([code])
    await expect(known.locator('td strong')).toHaveText('-1.4 V')
    await expect(known).toContainText('原始表达　−1.40 V')
    await expect(known.getByRole('button')).toHaveText([code])
  }
  const unknown = table('电位', '参比 未知')
  await expect(unknown.locator('tbody th')).toHaveText(['R-3'])
  await expect(unknown).toContainText('参比未知，无法比较')
  const allRows = await rows.allInnerTexts()

  for (const [i, [state, label]] of readings.entries()) {
    await show(state, label, 1)
    await expect(rows.locator('th')).toHaveText('M-1 读数 ' + (i + 1))
    await expect(rows.locator('td').first()).toHaveText(label)
    await expect(rows.getByRole('button')).toHaveText(['M-1', 'R-1'])
  }
  await show('zero', '确认零值', 1)
  await expect(rows.locator('th')).toHaveText('R-1')
  await expect(rows.locator('td strong')).toHaveText('0 %')
  await expect(rows.locator('td').first().locator('span')).toHaveText(['已确认 · 定量结果', '原始表达　0.00 %'])
  await expect(rows.getByRole('button')).toHaveText(['R-1'])
  await show('excluded', '已排除', excluded.length)
  await exclusions(excluded)
  await show('disputed', '争议待裁决', disputes.length)
  await exclusions(disputes)
  await show('quantified', '已定量', 6)
  await expect(table('产率', '对象 合成产物').locator('tbody th')).toHaveText(['R-1'])
  await expect(rows.locator('td strong')).toHaveText(['0 %', '-1.4 V', '-1.4 V', '100 mM', '100 mM', '100 mM'])
  await show('all', '全部状态', 17)
  assert.deepEqual(await rows.allInnerTexts(), allRows)
}

async function check(page: Page, scenario: Scenario) {
  const posts: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST' && path.startsWith(reports)) posts.push(path)
  })
  await button(page.getByRole('navigation', { name: '实验手记' }), '比较与简报').click()
  const desk = region(page, '简报工作台')
  const { recordIds } = scenario
  for (const recordId of recordIds) await desk.getByRole('checkbox', { name: new RegExp(recordId) }).check()
  const [reply] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(reports + '/preview')),
    button(desk, '生成简报预览').click(),
  ])
  assert.equal(reply.status(), 200)
  assert.deepEqual(reply.request().postDataJSON(), { recordIds })
  assert(Check(id, reply.headers()['x-report-operation']))
  const snapshot: unknown = await reply.json()
  assert(isReportSnapshot(snapshot))
  facts(snapshot, scenario)
  await comparisons(page, region(desk, '比较与简报'), snapshot.asOf)
  assert.deepEqual(posts, [reports + '/preview'])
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
    browser = await chromium.launch({ channel: 'msedge', args: [
      '--ignore-certificate-errors-spki-list=' + pin, '--disable-background-networking',
      '--disable-component-update', '--disable-sync', '--disable-quic',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--proxy-server=http://127.0.0.1:' + port, '--proxy-bypass-list=<-loopback>;localhost:' + port,
      '--host-resolver-rules=MAP localhost 127.0.0.1, MAP * ~NOTFOUND',
    ] })
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
    context.setDefaultTimeout(10000)
    const errors: string[] = []
    await context.route(url => url.origin !== origin, route => {
      errors.push('Unexpected off-origin request')
      return route.abort()
    })
    await context.routeWebSocket('**/*', socket => {
      errors.push('Unexpected WebSocket')
      return socket.close()
    })
    const page = await context.newPage()
    page.on('pageerror', error => errors.push(error.name))
    page.on('response', response => {
      const path = new URL(response.url()).pathname
      if (response.status() < 400 || (path === '/api/v1/session' && response.status() === 401)) return
      errors.push(response.status() + ' ' + path.replace(/[0-9a-f-]{36}/g, ':id'))
    })
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (path.startsWith('/api/v1/ai/') || /^\/api\/v1\/jobs\/[^/]+\/retry$/.test(path)) {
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
        // Clear only this fixture’s space, including after a partial run.
        await transaction(fixture.owner, async db => {
          for (const table of ['report_pins', 'report_revisions', 'report_baselines',
            'measurements', 'record_sources', 'record_links', 'events',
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
console.log('PASS AC26/AC27 Web — one preview, 17 rows, separate confirmed zero, disputes and exclusions')
