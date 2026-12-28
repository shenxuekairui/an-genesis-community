// node tests/core/report-prose-web.ts [--offline-trial] — exclusive, disposable local test cluster.
// Only the underlying experiment is seeded. Preferences, report versions and
// the explicit consent to rearrange a passage all go through the Web UI.
import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { chromium, expect, type Browser, type Page } from '@playwright/test'
import type { FieldVersion } from '../../contracts/field-definition.ts'
import type { Preferences } from '../../contracts/identity.ts'
import type { ModelOption, RenderedInputs } from '../../contracts/model-preview.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { bootstrap } from '../../infra/local/database.ts'
import { localTls } from '../../infra/local/tls.ts'
import { attachWeb } from '../../infra/local/web.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { transaction } from '../../server/src/platform/database.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { fillPrivate } from './private-field.ts'
import { checkProse, localModel, marker } from './report-prose-web-flow.ts'
import { offlineTrial } from './report-prose-web-trial.ts'
import { sourceFixture } from './source-fixture.ts'

async function seed({ app, origin, alpha }: Awaited<ReturnType<typeof sourceFixture>>) {
  async function create<T>(path: string, payload: object) {
    const reply = await app.inject({ method: 'POST', url: '/api/v1/' + path, payload,
      headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': randomUUID() } })
    assert.equal(reply.statusCode, 201, path)
    return reply.json<T>()
  }
  const { fieldVersionId } = await create<FieldVersion>('field-definitions', { definition: {
    label: '浓度', meaning: '浓度', subject: '苹果酸', method: '合成配制', role: 'actual', input: { kind: 'quantity', unit: 'M' },
  } })
  const record = await create<RecordReceipt>('records', {
    record: { kind: 'experiment', execution: 'ended', confirmExecution: true, body: marker },
    bindings: { fields: [{ fieldVersionId, entry: {
      fieldVersionId, role: 'actual', status: 'confirmed', disputed: false, evidence: [],
      value: { kind: 'quantity', raw: '0.100', unit: 'M' },
    } }] },
  })
  assert.equal(record.version, 1)
  return record.recordId
}

async function settings(page: Page, enable: boolean, model: ModelOption) {
  const nav = page.getByRole('navigation', { name: '实验手记' })
  await nav.getByRole('button', { name: 'AI 整理', exact: true }).click()
  const panel = page.getByRole('region', { name: '模型设置', exact: true })
  const toggle = panel.getByRole('checkbox', { name: '启用 AI 整理' })
  await expect(toggle).toBeEnabled()
  await expect(toggle).toBeChecked({ checked: !enable })
  if (enable) await toggle.check()
  await panel.getByRole('combobox', { name: '文字模型' }).selectOption(enable ? model.modelId : '')
  if (!enable) await toggle.uncheck()
  const [reply] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/v1/preferences') && r.request().method() === 'PATCH'),
    panel.getByRole('button', { name: '保存模型设置' }).click(),
  ])
  assert.equal(reply.status(), 200)
  const saved: Preferences = await reply.json()
  assert.equal(saved.aiEnabled, enable)
  assert.equal(saved.textModelId, enable ? model.modelId : null)
  assert.equal(saved.visionModelId, null)
  await expect(panel.getByText(enable ? '已保存模型设置。每次发送前仍需你确认。' : 'AI 整理已关闭。')).toBeVisible()
}

async function run(useTrial: boolean) {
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
  let general = 0
  const calls: RenderedInputs[] = []
  let finish!: (raw: string) => void
  const answer = new Promise<string>(resolve => { finish = resolve })
  const trial = useTrial ? offlineTrial(calls, answer) : undefined
  const model = trial?.model ?? localModel
  const deployments = trial?.deployments ?? createDeployments([{
    model, revision: 'local-prose-1',
    adapter: async () => { general++; throw new Error('Unexpected material dispatch') },
    proseAdapter: async input => {
      calls.push(structuredClone(input))
      return answer
    },
  }])
  const fixture = await sourceFixture()
  const { pool, limits, storage, admin, alpha } = fixture
  const api = secureApi({ pool, limits, storage, origin, deployments }, tls)
  let browser: Browser | undefined
  try {
    const recordId = await seed(fixture)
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
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (path.startsWith('/api/v1/ai/') || /^\/api\/v1\/jobs\/[^/]+\/retry$/.test(path)) {
        errors.push('Unexpected general model request')
      }
    })
    page.on('response', reply => {
      const path = new URL(reply.url()).pathname
      if (reply.status() < 400 || (path === '/api/v1/session' && reply.status() === 401)) return
      errors.push(reply.status() + ' ' + path.replace(/[0-9a-f-]{36}/g, ':id'))
    })
    await page.goto(origin)
    await fillPrivate(page.getByLabel('账号', { exact: true }), admin.login)
    await fillPrivate(page.getByLabel('密码', { exact: true }), admin.password)
    const [login] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + '/api/v1/sessions' && r.request().method() === 'POST'),
      page.getByRole('button', { name: '登录', exact: true }).click(),
    ])
    assert.equal(login.status(), 200)
    const account = await login.json()
    assert.equal(account.spaceId, alpha.spaceId)
    assert.equal(account.aiEnabled, false)
    await page.getByText('已准备离线页面', { exact: true }).waitFor()
    await settings(page, true, model)
    await checkProse(page, recordId, calls, finish, model, trial?.beforeConfirmation)
    await settings(page, false, model)
    trial?.verify()
    assert.equal(calls.length, 1)
    assert.equal(general, 0)
    assert.deepEqual(errors, [])
  } finally {
    finish('{}')
    try { await browser?.close() } finally {
      try {
        await api.close()
        // Confine cleanup to the fresh account, including failed partial runs.
        await transaction(fixture.owner, async db => {
          await db.query('UPDATE preferences SET ai_enabled=false,text_model_id=NULL WHERE space_id=$1', [alpha.spaceId])
          for (const table of ['model_jobs', 'report_pins', 'report_revisions', 'report_baselines',
            'runs', 'revisions', 'records', 'field_versions', 'operations']) {
            await db.query('DELETE FROM ' + table + ' WHERE space_id=$1', [alpha.spaceId])
          }
        })
      } finally { await fixture.close() }
    }
  }
}

const args = process.argv.slice(2)
if (args.length && (args.length !== 1 || args[0] !== '--offline-trial')) {
  throw new Error('Only --offline-trial is supported')
}
const useTrial = args.length === 1
const db = cluster('test', true)
if (!db.control('start')) throw new Error('Test cluster already in use')
try {
  await bootstrap(db)
  await run(useTrial)
} finally { db.control('stop') }
console.log(useTrial
  ? 'PASS D02 offline trial adapter — one simulated reservation of three, indexed text only, manual review and separate save'
  : 'PASS D02 synthetic Web — one confirmed prose dispatch, manual review, separate draft and save, unchanged evidence')
