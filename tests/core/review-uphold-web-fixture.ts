import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { chromium, type Browser, type Page, type Response } from '@playwright/test'
import type { SourceReceipt, TextParent } from '../../contracts/core.ts'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { FieldValue } from '../../contracts/field-value.ts'
import type { RecordBindings } from '../../contracts/record-bindings.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { bootstrap } from '../../infra/local/database.ts'
import { localTls } from '../../infra/local/tls.ts'
import { attachWeb } from '../../infra/local/web.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { fillPrivate } from './private-field.ts'
import { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Retelling = boolean | 'attributed'
export type Scenario = Awaited<ReturnType<typeof seed>>
type CheckDesk = (page: Page, data: Scenario) => Promise<void | Response>

// Same synthetic experiment as review-uphold.pg.ts. Only ordinary K3 versions
// 1 and 2 are seeded. No decision or field-level voltage evidence is injected.
async function seed(fx: Fixture, retold: Retelling) {
  async function write<T>(method: 'POST' | 'PATCH', path: string, payload: object) {
    const response = await fx.app.inject({ method, url: '/api/v1/' + path, payload, headers: {
      origin: fx.origin, cookie: fx.alpha.cookie, 'x-csrf-token': fx.alpha.csrf, 'idempotency-key': randomUUID(),
    } })
    assert.equal(response.statusCode, method === 'POST' ? 201 : 200, method + ' ' + path)
    return response.json<T>()
  }

  async function material(text: string, derivedFrom?: TextParent) {
    const { sourceId, version } = await write<SourceReceipt>('POST', 'sources', {
      kind: 'text', text, ...(derivedFrom && { derivedFrom }),
    })
    return (fragment: string) => {
      const offset = text.indexOf(fragment)
      assert(offset >= 0 && offset === text.lastIndexOf(fragment))
      const start = Array.from(text.slice(0, offset)).length
      return { sourceId, version, locator: { kind: 'text' as const, start, end: start + Array.from(fragment).length } }
    }
  }

  const stirring = '下次计划调整搅拌条件'
  const paper = await material('S2 🧪 B 组纸本，3 h，−1.40 V，Ag/AgCl。')
  const discussion = await material('S4 B 组讨论摘要，−1.50 V。下次计划调整搅拌条件。')
  const s2 = paper('−1.40 V'), s4 = discussion('−1.50 V')
  // Keep the two refusal locators identical. Only the explicit K2 pin
  // attributes the plain S5 sentence to the original S2 excerpt.
  const attributed = retold === 'attributed'
  const log = attributed ? await material('S5 B 组电位 −1.40 V。', s2) :
    await material(retold ? '转述：抄自 S2，−1.40 V。' : 'S5 人工复核。\n核对原始日志，B 组维持 −1.40 V')
  const s5 = log(retold ? '−1.40 V' : '核对原始日志，B 组维持 −1.40 V')
  if (attributed) {
    assert.notEqual(s5.sourceId, s2.sourceId)
    const saved = await fx.app.inject({
      method: 'GET', url: '/api/v1/sources/' + s5.sourceId + '?version=' + s5.version,
      headers: { origin: fx.origin, cookie: fx.alpha.cookie, 'x-csrf-token': fx.alpha.csrf },
    })
    assert.equal(saved.statusCode, 200)
    const detail = saved.json<SourceDetail>()
    assert.equal(detail.sourceId, s5.sourceId)
    assert.equal(detail.version, s5.version)
    assert.deepEqual(detail.source, { kind: 'text', text: 'S5 B 组电位 −1.40 V。', derivedFrom: s2 })
  }
  const plan = discussion(stirring)
  const sourceRefs = [s2, s4, plan, retold ? s5 : { sourceId: s5.sourceId, version: s5.version }]
  const body = 'B 组合成试验'
  const first = await write<RecordReceipt>('POST', 'records', {
    kind: 'experiment', execution: 'ended', confirmExecution: true, body, sourceRefs,
  })
  assert(first.runId && first.version === 1)
  const define = (definition: FieldVersion['definition']) =>
    write<FieldVersion>('POST', 'field-definitions', { definition })
  const common = { subject: 'B 组', method: '纸本与日志核对' }
  const voltage = await define({ ...common, label: '电位', meaning: '电位', role: 'actual',
    input: { kind: 'quantity', unit: 'V' }, reference: 'Ag/AgCl' })
  const planned = await define({ ...common, label: '搅拌', meaning: '搅拌条件', role: 'planned', input: { kind: 'text' } })
  const { fieldVersionId } = voltage
  const actual: FieldValue = {
    fieldVersionId, role: 'actual', status: 'confirmed', disputed: false, runId: first.runId, reference: 'Ag/AgCl',
    value: { kind: 'quantity', raw: '−1.40', unit: 'V' }, evidence: [],
  }
  const bindings = (entry: FieldValue): RecordBindings => ({ fields: [
    { fieldVersionId: planned.fieldVersionId, entry: {
      fieldVersionId: planned.fieldVersionId, role: 'planned', status: 'confirmed', disputed: false,
      value: { kind: 'text', raw: stirring }, evidence: [plan],
    } },
    { fieldVersionId, entry },
  ] })
  const confirmed = bindings(actual)
  const reading = await write<RecordReceipt>('PATCH', 'records/' + first.recordId, {
    baseVersion: 1, reason: '登记 B 组已确认电位和下次计划', bindings: confirmed,
  })
  assert.equal(reading.version, 2)
  assert.equal(reading.runId, first.runId)
  const disputed = bindings({ ...actual, disputed: true, evidence: [s2, s4] })
  const upheld = bindings({ ...actual, evidence: [s2, s4, s5] })
  return { first, reading, body, fieldVersionId, definitions: [planned, voltage], sourceRefs, s2, s4, s5, plan,
    expected: [null, confirmed, disputed, disputed, upheld, disputed] }
}

async function run(check: CheckDesk, retold: Retelling) {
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
  const fixture = await sourceFixture()
  const { pool, limits, storage, admin, alpha } = fixture
  const api = secureApi({ pool, limits, storage, origin }, tls)
  let browser: Browser | undefined
  try {
    const data = await seed(fixture, retold)
    await attachWeb(api, randomUUID())
    await api.listen({ host: '127.0.0.1', port })
    browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-certificate-errors-spki-list=' + pin] })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    context.setDefaultTimeout(10000)
    const page = await context.newPage()
    const errors: string[] = []
    const refusals: Response[] = []
    page.on('pageerror', error => errors.push(error.name))
    page.on('response', response => {
      const path = new URL(response.url()).pathname
      if (response.status() < 400 || (path === '/api/v1/session' && response.status() === 401)) return
      if (retold && response.url() === origin + '/api/v1/review/uphold' &&
        response.request().method() === 'POST' && response.status() === 400) {
        refusals.push(response)
        return
      }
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
      page.getByRole('button', { name: '登录', exact: true }).click(),
    ])
    assert.equal(response.status(), 200)
    const login = await response.json()
    assert.equal(login.spaceId, alpha.spaceId)
    assert.equal(login.aiEnabled, false)
    await page.getByText('已准备离线页面', { exact: true }).waitFor()
    const refusal = await check(page, data)
    // Only the exact exchange checked by the UI flow may be a refusal.
    if (retold) assert(refusal && refusals.length === 1 && refusals[0] === refusal)
    assert.deepEqual(errors, [])
  } finally {
    try { await browser?.close() } finally {
      try {
        await api.close()
        await fixture.owner.query('UPDATE revisions SET field_bindings=NULL WHERE space_id=$1 AND field_bindings IS NOT NULL', [alpha.spaceId])
        await fixture.owner.query('DELETE FROM field_versions WHERE space_id=$1', [alpha.spaceId])
      } finally { await fixture.close() }
    }
  }
}

export async function withReviewDesk(check: CheckDesk, retold: Retelling = false) {
  const db = cluster('test', true)
  if (!db.control('start')) throw new Error('Test cluster already in use')
  try {
    await bootstrap(db)
    await run(check, retold)
  } finally { db.control('stop') }
}
