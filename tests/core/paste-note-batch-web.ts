// AC25 · node tests/core/paste-note-batch-web.ts (exclusive synthetic recovery slot).
// All writes after sign-in come from one tab. No provider or system clipboard.
import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { chromium, expect, type Locator, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import pg from 'pg'
import { session, sourceReceipt } from '../../contracts/core.ts'
import { recordDetail, recordReceipt, type RecordDetail } from '../../contracts/records.ts'
import { withRecoveryCluster } from '../../infra/local/cluster.ts'
import { bootstrap, identityPool, migrate } from '../../infra/local/database.ts'
import { attachWeb } from '../../infra/local/web.ts'
import { createDeployments } from '../../server/src/ai/deployments.ts'
import { initialize } from '../../server/src/identity/admin.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { reviewBatch, submitBatch } from './batch-submit-live.ts'
import { testHostname, trialTls } from './fixed-test-tls.ts'
import { fillPrivate } from './private-field.ts'

const discussion = '合成讨论总结：建议比较甲、乙、丙三组，仅讨论设想，尚未执行。'
const rows = ['甲', '乙', '丙'].map(label => ['合成组' + label, '已实际执行'] as const)
const table = ['编号\t状态', ...rows.map(row => row.join('\t'))].join('\n')
const bodies = rows.map(([label, state]) => '"编号"："' + label + '"\n"状态"："' + state + '"')
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const go = (page: Page, name: string) => button(page.getByRole('navigation', { name: '实验手记' }), name).click()
const post = (page: Page, path: string) => page.waitForResponse(r =>
  r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/' + path)

// The capture panel handles plain text on its drop zone. Native textarea
// paste would need the OS clipboard. Neither path fills the value by script.
async function paste(target: Locator, value: string) {
  await expect(target).toBeVisible()
  const handled = await target.evaluate((element, text) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', text)
    return !element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, value)
  assert(handled, 'Production paste handler did not consume the supplied text')
}

// The ordinary batch inventory assumes all records are runs. Here the
// discussion must survive unchanged, alongside exactly the submitted runs.
async function inventory(page: Page, total: number, runs: number) {
  const data = await page.evaluate(async () => {
    const response = await fetch('/api/v1/records?limit=10', { cache: 'no-store' })
    if (response.status !== 200) throw new Error('Cannot read synthetic inventory')
    return response.json()
  })
  assert.equal(data.nextCursor, null)
  assert.equal(data.distinctRunCount, runs)
  const records: RecordDetail[] = data.items
  assert(Array.isArray(records) && records.length === total)
  for (const row of records) assert(Check(recordDetail, row) && row.version === 1)
  assert.equal(new Set(records.map(row => row.recordId)).size, total)
  assert.equal(new Set(records.map(row => row.revisionId)).size, total)
  assert.equal(records.filter(row => row.runId).length, runs)
  return records
}

async function noteOnly(page: Page) {
  await page.locator('[data-capture-action="paste"]').click()
  const text = page.getByLabel('文字说明或粘贴内容', { exact: true })
  await expect(text).toHaveValue('')
  await paste(page.getByTestId('capture-dropzone'), discussion)
  await expect(text).toHaveValue(discussion)
  await button(page, '保存草稿').click()
  await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  await button(page, '新建手记并同步').click()
  await expect(button(page, '确认同步')).toBeVisible()
  await inventory(page, 0, 0)
  const [source, record] = await Promise.all([post(page, 'sources'), post(page, 'records'), button(page, '确认同步').click()])
  assert.equal(source.status(), 201)
  assert.equal(record.status(), 201)
  assert.deepEqual(source.request().postDataJSON(), { kind: 'text', text: discussion })
  const ref: unknown = await source.json(), saved: unknown = await record.json()
  assert(Check(sourceReceipt, ref) && ref.version === 1 && ref.files.length === 0)
  assert(Check(recordReceipt, saved) && saved.version === 1 && !saved.runId)
  const sourceRefs = [{ sourceId: ref.sourceId, version: 1 }]
  assert.deepEqual(record.request().postDataJSON(), { kind: 'note', body: discussion, sourceRefs })
  await page.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
  const [note] = await inventory(page, 1, 0)
  assert(note && note.kind === 'note' && note.body === discussion && note.execution === 'draft')
  assert.equal(note.filing, 'unfiled')
  assert.equal(note.recordId, saved.recordId)
  assert.equal(note.revisionId, saved.revisionId)
  assert.deepEqual(note.sourceRefs, sourceRefs)
  await go(page, '运行与测量')
  await expect(region(page, '运行列表')).toContainText('实验库执行次数 0')
  await expect(region(page, '运行列表').getByRole('button')).toHaveCount(0)
  return note
}

async function threeRuns(page: Page, note: RecordDetail, writes: string[]) {
  await go(page, '批量预检')
  const desk = region(page, '批量录入预览')
  await desk.getByRole('radio', { name: '每行一个运行', exact: true }).check()
  const original = desk.getByRole('textbox', { name: '原始表格' })
  await expect(original).toHaveValue('')
  await original.focus()
  await paste(original, table.replaceAll('\n', '\r\n'))
  await expect(original).toHaveValue(table)
  await expect(region(page, '解析和选行')).toContainText('共 3 行，已选 3 行，解析错误 0 行')
  await button(desk, '按列名和值组成运行正文').click()
  await desk.getByRole('combobox', { name: /^运行正文（/ }).selectOption('合并后的运行正文')
  const { request, result: preview } = await reviewBatch(page)
  assert.equal(request.rowKind, 'run')
  assert.deepEqual(request.rows.map(row => row.changes), bodies.map(body => ({ body })))
  assert.deepEqual(request.selectedRowIds, request.rows.map(row => row.rowId))
  const counts = { addedRuns: 3, addedSamples: 0, addedReadings: 0 }
  assert.deepEqual(preview.counts, counts)
  const form = region(page, '批量提交')
  const consent = form.getByRole('checkbox', { name: '确认所选行已实际执行' })
  const submit = button(form, '提交所选行')
  await expect(consent).not.toBeChecked()
  await expect(submit).toBeDisabled()
  await expect(form.getByRole('combobox', { name: '运行状态' })).toHaveValue('ended')
  assert.deepEqual(await inventory(page, 1, 0), [note])
  await consent.check()
  await expect(submit).toBeEnabled()
  assert.deepEqual(await inventory(page, 1, 0), [note])
  assert.deepEqual(writes, ['sources', 'records', 'batches/preview'])
  const { result } = await submitBatch(page, {
    write: { request, execution: { state: 'ended', confirmedRowIds: request.selectedRowIds } }, counts,
  })
  const receipt = region(page, '提交回执')
  await expect(receipt).toContainText('批次 ' + result.batchId + ' · 新增运行 3、样品 0、读数 0')
  const saved = await inventory(page, 4, 3)
  assert.deepEqual(saved.filter(row => row.recordId === note.recordId), [note])
  await go(page, '运行与测量')
  const list = region(page, '运行列表')
  await expect(list).toContainText('实验库执行次数 3')
  await expect(list.getByRole('button')).toHaveCount(3)
  for (const [i, { targetId }] of result.rows.entries()) {
    const row = saved.find(record => record.runId === targetId)
    assert(row && row.kind === 'experiment' && row.execution === 'ended')
    assert.equal(row.body, bodies[i])
    await expect(list.getByRole('button').filter({ hasText: rows[i]![0] })).toContainText(row.body)
  }
  assert.deepEqual(writes, ['sources', 'records', 'batches/preview', 'batches'])
}

async function endpoint() {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  socket.close()
  await once(socket, 'close')
  assert(address && typeof address !== 'string')
  const host = testHostname + ':' + address.port
  return { port: address.port, host, origin: 'https://' + host }
}

async function run() {
  const { port, host, origin } = await endpoint()
  const tls = trialTls()
  const spki = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
  const pin = createHash('sha256').update(spki).digest('base64')
  const account = { login: 'test-' + randomUUID(), password: randomUUID() }
  const errors: string[] = []
  const writes: string[] = []
  await withRecoveryCluster(async local => {
    await bootstrap(local)
    await migrate(local)
    const owner = new pg.Pool(local.owner)
    const pool = identityPool(local, () => errors.push('Database connection lost'))
    try {
      const { spaceId } = await initialize(owner, account.login, account.password)
      const api = secureApi({
        pool, origin, deployments: createDeployments([]),
        limits: { promptBytes: 25 * 1048576, maxFileBytes: 100 * 1048576, inviteDays: 7 },
        storage: { root: local.blobs, quotaBytes: 4194304, freeReserveBytes: 0, maxFileBytes: 8192 },
      }, tls)
      try {
        api.addHook('onRequest', async (req, reply) => {
          if (req.headers.host !== host) return reply.code(421).send()
          const path = req.url.split('?')[0]!
          if (/^\/api\/v1\/(ai|jobs|models|reports\/prose)\b/.test(path)) errors.push('Unexpected AI request')
          if (/^\/api\/v1\/(sources|records|batches)(\/|$)/.test(path) && req.method !== 'GET') {
            writes.push(req.method === 'POST' ? path.slice('/api/v1/'.length) : 'Unexpected mutation')
          }
        })
        await attachWeb(api, randomUUID())
        await api.listen({ host: '127.0.0.1', port })
        const browser = await chromium.launch({ channel: 'msedge', headless: true, args: [
          '--ignore-certificate-errors-spki-list=' + pin, '--disable-background-networking', '--disable-quic',
          '--proxy-server=http://127.0.0.1:' + port, '--proxy-bypass-list=<-loopback>;' + host,
          '--host-resolver-rules=MAP ' + testHostname + ' 127.0.0.1, MAP * ~NOTFOUND',
        ] })
        try {
          const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
          context.setDefaultTimeout(10000)
          await context.route(url => url.origin !== origin, route => {
            errors.push('Unexpected external request')
            return route.abort('blockedbyclient')
          })
          await context.routeWebSocket('**/*', socket => {
            errors.push('Unexpected socket')
            return socket.close()
          })
          const page = await context.newPage()
          page.on('pageerror', error => errors.push(error.name))
          page.on('response', response => {
            if (response.status() < 400 || (response.status() === 401 && response.url() === origin + '/api/v1/session')) return
            errors.push('Unexpected HTTP status ' + response.status())
          })
          await page.goto(origin)
          await fillPrivate(page.getByLabel('账号', { exact: true }), account.login)
          await fillPrivate(page.getByLabel('密码', { exact: true }), account.password)
          const [login] = await Promise.all([post(page, 'sessions'), button(page, '登录').click()])
          assert.equal(login.status(), 200)
          const signed: unknown = await login.json()
          assert(Check(session, signed) && signed.spaceId === spaceId && signed.aiEnabled === false)
          await page.getByText('已准备离线页面', { exact: true }).waitFor()
          await inventory(page, 0, 0)
          const note = await noteOnly(page)
          assert.deepEqual(writes, ['sources', 'records'])
          await threeRuns(page, note, writes)
        } finally { await browser.close() }
      } finally { await api.close() }

      // Include hidden/extra rows in the post-shutdown check. Only the fresh
      // fixture's space is read. The recovery harness owns all cleanup.
      const stored = await owner.query('SELECT ' +
        ['sources', 'records', 'revisions', 'runs', 'batch_groups', 'batch_rows', 'model_jobs'].map(table =>
          '(SELECT count(*)::int FROM ' + table + ' WHERE space_id=$1) AS ' + table).join(','), [spaceId])
      assert.deepEqual(stored.rows, [{ sources: 1, records: 4, revisions: 4, runs: 3, batch_groups: 1, batch_rows: 3, model_jobs: 0 }])
      assert.deepEqual(writes, ['sources', 'records', 'batches/preview', 'batches'])
    } finally { await Promise.all([pool.end(), owner.end()]) }
  })
  assert.deepEqual(errors, [])
}

if (import.meta.main) {
  await run()
  console.log('PASS AC25 synthetic Web · 1 retained note, 0 → 3 confirmed runs, 1 batch, AI off')
}
