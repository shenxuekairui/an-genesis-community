// Real Web entry, isolated credentials and a disposable PostgreSQL test cluster.
import assert from 'node:assert/strict'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { chromium, type Browser, type Page } from '@playwright/test'
import { cluster } from '../../infra/local/cluster.ts'
import { bootstrap } from '../../infra/local/database.ts'
import { localTls } from '../../infra/local/tls.ts'
import { attachWeb } from '../../infra/local/web.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { latePage, prepareLatePage } from './web-late.ts'
import { reference } from './web-reference.ts'
import { reopen } from './web-reopen.ts'
import { holdUnauthorized, expireCancelled } from './web-expiry.ts'
import { capacity } from './web-capacity.ts'
import { sourceFixture } from './source-fixture.ts'

async function endpoint() {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  socket.close()
  await once(socket, 'close')
  assert(address && typeof address !== 'string')
  return { port: address.port, origin: 'https://localhost:' + address.port }
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const field = (page: Page) => page.getByLabel('文字说明或粘贴内容')
async function login(page: Page, account: { login: string, password: string }) {
  await page.getByLabel('账号', { exact: true }).fill(account.login)
  await page.getByLabel('密码', { exact: true }).fill(account.password)
  await button(page, '登录').click()
  await page.locator('[data-capture-action="camera"]').waitFor()
  await page.getByText('已准备离线页面', { exact: true }).waitFor()
}

async function run(mode: 'text-and-photo' | '--photo-only' | '--superseded' | '--pending-current' | '--capacity' | '--reference' | '--reverse' | '--reopen' | '--expiry') {
  const reverse = mode === '--reverse'
  const photoOnly = mode === '--photo-only'
  const superseded = mode === '--superseded'
  const { port, origin } = await endpoint()
  const tls = localTls('test')
  const key = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
  const pin = createHash('sha256').update(key).digest('base64')
  const fixture = await sourceFixture()
  const { pool, limits, storage, admin, alpha } = fixture
  const statuses: number[] = []
  if (mode === '--reopen') {
    limits.promptBytes = 100
    limits.maxFileBytes = storage.maxFileBytes = 200
  }
  if (mode === '--capacity') {
    limits.promptBytes = 100
    limits.maxFileBytes = storage.maxFileBytes = 200
    storage.quotaBytes = 119
  }
  const api = secureApi({ pool, limits, storage, origin }, tls)
  let browser: Browser | undefined
  try {
    const invite = await fixture.app.inject({
      method: 'POST', url: '/api/v1/invitations',
      headers: { origin: fixture.origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf }, payload: {},
    })
    const other = { login: 'test-' + randomUUID(), password: randomUUID() }
    const claimed = await fixture.app.inject({
      method: 'POST', url: '/api/v1/invitations/claim', headers: { origin: fixture.origin },
      payload: { ...other, token: invite.json<{ token: string }>().token },
    })
    assert(claimed.statusCode < 300)
    let beforeDetail: (() => Promise<void>) | undefined
    let beforeLink: (() => Promise<void>) | undefined
    if (mode === '--reference') api.addHook('onRequest', async req => {
      if (beforeDetail && req.method === 'GET' && req.url.startsWith('/api/v1/records/')) {
        const hold = beforeDetail
        beforeDetail = undefined
        await hold()
        return
      }
      if (req.method !== 'POST' || req.url !== '/api/v1/record-commands') return
      const action = beforeLink
      beforeLink = undefined
      await action?.()
    })
    const creates: string[] = []
    let lost!: () => void
    const dropped = new Promise<void>(resolve => { lost = resolve })
    let pauseReceipt: (() => Promise<void>) | undefined
    let uploads = 0
    api.addHook('onSend', async (req, reply, payload) => {
      if (req.method === 'PUT' && req.url.startsWith('/api/v1/sources/')) uploads++
      if (mode === '--reference') return payload
      if (mode === '--capacity') {
        if (req.method === 'POST' && req.url === '/api/v1/sources') statuses.push(reply.statusCode)
        return payload
      }
      if (req.method === 'POST' && req.url === '/api/v1/records' && reply.statusCode === 201) {
        creates.push(String(req.headers['idempotency-key']))
        await pauseReceipt?.()
        if (creates.length === 1) {
          // Drop the receipt after headers. Cutting an idle TCP connection
          // earlier can trigger transparent retries inside the browser.
          reply.hijack()
          reply.raw.writeHead(201, { 'content-type': 'application/json', 'content-length': '128' })
          reply.raw.write('{"recordId":')
          await new Promise(resolve => setTimeout(resolve, 80))
          reply.raw.destroy()
          lost()
        } else if (creates.length <= 4) {
          reply.code(503).type('application/json')
          return JSON.stringify({ error: { code: 'TEMPORARY_FAILURE', retryable: true } })
        }
      }
      return payload
    })
    await attachWeb(api, randomUUID())
    await api.listen({ host: '127.0.0.1', port })
    browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-certificate-errors-spki-list=' + pin] })
    const context = await browser.newContext({ viewport: { width: reverse ? 1366 : photoOnly ? 360 : 390, height: reverse ? 900 : 844 } })
    context.setDefaultTimeout(9000)
    const errors: string[] = []
    context.on('page', page => page.on('pageerror', err => errors.push(err.name)))
    const first = await context.newPage()
    if (mode === '--expiry') await holdUnauthorized(first)
    await first.goto(origin)
    await button(first, '登录').waitFor()
    assert.equal(await first.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0)
    await login(first, admin)
    assert(await first.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await first.locator('[data-capture-action="camera"]').click()
    if (mode === '--reopen' || mode === '--expiry') {
      if (mode === '--reopen') await reopen(first, limits)
      else await expireCancelled(first, origin, () => login(first, admin))
      assert.deepEqual(errors, [])
      assert.equal(uploads, 0)
      assert.equal(creates.length, 0)
      console.log('PASS Web', mode)
      return
    }
    if (mode === '--reference') {
      await reference(first, fixture, origin, action => { beforeLink = action }, action => { beforeDetail = action })
      assert.deepEqual(errors, [])
      console.log('PASS reference: two selected records, original photo, independent history and atomic stale selection rejection')
      return
    }
    if (mode === '--capacity') {
      await capacity(first, { storage, uploads: () => uploads, statuses, errors })
      const reader = await browser.newContext({ viewport: { width: 1366, height: 900 } })
      reader.setDefaultTimeout(9000)
      const desktop = await reader.newPage()
      desktop.on('pageerror', err => errors.push(err.name))
      await desktop.goto(origin)
      await login(desktop, admin)
      await button(desktop, '来源库').click()
      await desktop.getByRole('button', { name: /external.bin/ }).click()
      const dialog = desktop.getByRole('dialog')
      await dialog.getByText('只记录外部位置，未托管原件').waitFor()
      await dialog.getByText('external.bin', { exact: true }).first().waitFor()
      assert.equal(await button(desktop, '查看原图').count(), 0)
      assert.deepEqual(errors, [])
      console.log('PASS capacity: local rollback, 120 B prompt, 240 B external only on desktop, two real 507s after text, renewed consent, one PUT and one record')
      return
    }
    const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    const text = photoOnly ? '' : '合成测试 · 断网保存与重开'
    if (!photoOnly) {
      await field(first).fill(text)
      await button(first, '保留草稿退出').click()
      await first.getByText('请先保存当前输入并等待正在进行的操作完成。').waitFor()
      assert.equal(await field(first).inputValue(), text)
    }
    await context.setOffline(true)
    await first.getByTestId('capture-files-input').setInputFiles({
      name: 'synthetic.png', mimeType: 'image/png',
      buffer: original,
    })
    await first.getByText('synthetic.png', { exact: true }).first().waitFor()
    await button(first, '保存草稿').click()
    await first.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
    await first.close()
    const reopened = await context.newPage()
    assert((await reopened.goto(origin))?.fromServiceWorker())
    await button(reopened, '本机草稿').click()
    const row = reopened.getByRole('button', { name: /草稿 .*版本/ })
    await row.click()
    assert.equal(await field(reopened).inputValue(), text)
    await reopened.getByText('synthetic.png', { exact: true }).first().waitFor()
    if (photoOnly) {
      await context.setOffline(false)
      await button(reopened, '重新验证登录').click()
      await reopened.getByText('已准备离线页面', { exact: true }).waitFor()
    } else {
      await button(reopened, '保留草稿退出').click()
      await button(reopened, '登录').waitFor()
      await context.setOffline(false)
      // Even with the prior cookie intact a local logout must stay locked.
      await reopened.reload()
      await button(reopened, '登录').waitFor()
      await login(reopened, other)
      await button(reopened, '本机草稿').click()
      await reopened.getByText('当前账号在此浏览器还没有草稿。').waitFor()
      assert.equal(await row.count(), 0)
      const peer = await context.newPage()
      await peer.goto(origin)
      await button(peer, '来源库').click()
      await peer.getByText('本页暂无来源。').waitFor()
      await button(peer, '录入').click()
      await peer.locator('[data-capture-action="camera"]').click()
      await field(peer).fill('第二页未保存的合成输入')
      await button(reopened, '保留草稿退出').click()
      await reopened.getByText('其他页面可能还有未保存的输入，请先保存或关闭这些页面再退出。').waitFor()
      assert.equal(await field(peer).inputValue(), '第二页未保存的合成输入')
      await button(peer, '放弃本次编辑').click()
      await button(peer, '确认放弃').click()
      await button(reopened, '保留草稿退出').click()
      await button(peer, '登录').waitFor()
      await login(reopened, admin)
    }
    await button(reopened, '本机草稿').click()
    await row.click()
    assert.equal(await field(reopened).inputValue(), text)
    await reopened.getByText('synthetic.png', { exact: true }).first().waitFor()
    async function send() {
      await button(reopened, '新建手记并同步').click()
      await button(reopened, '确认同步').click()
    }
    await send()
    await Promise.race([dropped, new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('Missing note write')), 9000).unref()
    })])
    await context.setOffline(true)
    await new Promise(resolve => setTimeout(resolve, 1400))
    assert.equal(creates.length, 1)
    if (reverse) {
      for (const [attempt, wait] of [[2, 2300], [3, 4300]] as const) {
        const transient = reopened.waitForResponse(response => response.url() === origin + '/api/v1/records' &&
          response.status() === 503)
        await context.setOffline(false)
        assert.equal(await (await transient).finished(), null)
        await context.setOffline(true)
        await reopened.getByText('离线 · 请先保存本机', { exact: true }).waitFor()
        await new Promise(resolve => setTimeout(resolve, wait))
        assert.equal(creates.length, attempt)
        assert.equal(uploads, 1)
      }
    }
    await context.setOffline(false)
    await reopened.getByText('尚未确认同步，请检查登录、网络和手记关联后重试。').waitFor({ timeout: 18000 })
    assert.equal(creates.length, 4)
    assert.equal(uploads, 1)
    if (mode === '--pending-current') {
      await button(reopened, '待续传').click()
      const queue = reopened.getByRole('region', { name: '待续传' })
      await queue.getByText('实验手记 · 版本 1（最新版 1）').waitFor()
      const peer = await context.newPage()
      await peer.goto(origin)
      await peer.getByText('已准备离线页面', { exact: true }).waitFor()
      await button(peer, '待续传').click()
      await button(reopened, '核实并续传').click()
      // Hold the real receipt until the peer has checked the in-flight tab.
      let release!: () => void
      const held = new Promise<void>(resolve => { release = resolve })
      pauseReceipt = () => held
      try {
        await Promise.all([
          reopened.waitForRequest(req => req.url() === origin + '/api/v1/records' && req.method() === 'POST'),
          button(reopened, '确认续传').click(),
        ])
        await button(peer, '保留草稿退出').click()
        await peer.getByRole('alert').filter({ hasText: '其他页面可能还有未保存的输入' }).waitFor()
        await reopened.getByText('正在核实并续传…').waitFor()
      } finally {
        release()
        await peer.close()
      }
      await queue.getByText('已核实同步，其他版本未改动。').waitFor()
      await button(reopened, '录入').click()
      await reopened.getByText('已核验记录和全部来源，可在来源库查看。').waitFor()
      assert.equal(await field(reopened).inputValue(), text)
      await button(reopened, '新建手记并同步').click()
      await reopened.getByText('这个版本已经同步，可在来源库查看。').waitFor()
      assert.equal(await button(reopened, '确认同步').count(), 0)
    } else if (superseded) {
      // The server has committed v1. Save an edit before recovering the lost
      // receipt. The edit must stay local and the old operation must survive.
      const newer = '只存在本机的第二版'
      await context.setOffline(true)
      await field(reopened).fill(newer)
      await button(reopened, '保存草稿').click()
      await reopened.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
      await reopened.reload()
      await button(reopened, '待续传').click()
      const queue = reopened.getByRole('region', { name: '待续传' })
      await queue.getByText('实验手记 · 版本 1（最新版 2）').waitFor()
      await queue.getByText(text, { exact: true }).waitFor()
      assert.equal(await queue.getByText(newer).count(), 0)
      assert(await button(reopened, '核实并续传').isDisabled())
      await context.setOffline(false)
      await button(reopened, '重新验证登录').click()
      await reopened.getByText('已准备离线页面', { exact: true }).waitFor()
      await button(reopened, '待续传').click()
      await button(reopened, '核实并续传').click()
      await reopened.getByRole('dialog').getByText(text, { exact: true }).waitFor()
      assert(await reopened.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await button(reopened, '确认续传').click()
      await queue.getByText('已核实同步，其他版本未改动。').waitFor()
      await queue.getByText('暂无待续传版本。').waitFor()
      await reopened.reload()
      await button(reopened, '待续传').click()
      await queue.getByText('暂无待续传版本。').waitFor()
      await button(reopened, '本机草稿').click()
      await row.click()
      assert.equal(await field(reopened).inputValue(), newer)
      await reopened.getByText('synthetic.png', { exact: true }).first().waitFor()
    } else {
      await reopened.reload()
      await button(reopened, '本机草稿').click()
      await row.click()
      assert.equal(await field(reopened).inputValue(), text)
      await new Promise(resolve => setTimeout(resolve, 1100))
      await send()
      await reopened.getByText('已核验记录和全部来源，可在来源库查看。').waitFor()
    }
    assert.equal(uploads, 1)
    assert.equal(creates.length, 5)
    assert.equal(new Set(creates).size, 1)
    assert.match(creates[0]!, /^[0-9a-f-]{36}$/)
    assert.equal(creates[0], creates[1])
    // A separate Edge process has no access to the writer's profile, caches or IDB.
    await browser.close()
    browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-certificate-errors-spki-list=' + pin] })
    const reader = await browser.newContext({ viewport: reverse ? { width: 360, height: 800 } : { width: 1366, height: 900 } })
    reader.setDefaultTimeout(9000)
    reader.on('page', page => page.on('pageerror', err => errors.push(err.name)))
    const initialReader = await reader.newPage()
    await initialReader.goto(origin)
    await login(initialReader, admin)
    await initialReader.close()
    const desktop = await reader.newPage()
    if (reverse) await prepareLatePage(desktop)
    await desktop.goto(origin)
    await desktop.getByText('已准备离线页面', { exact: true }).waitFor()
    await button(desktop, '来源库').click()
    if (!photoOnly) {
      await desktop.getByRole('button', { name: /合成测试/ }).click()
      await desktop.getByRole('dialog').getByText(text, { exact: true }).waitFor()
      await desktop.keyboard.press('Escape')
    }
    const sources = await desktop.evaluate(async () => (await fetch('/api/v1/sources')).json())
    assert.equal(sources.items.length, photoOnly ? 1 : 2)
    await desktop.getByRole('button', { name: /synthetic.png/ }).click()
    await desktop.getByRole('dialog').getByText(/已核验/).waitFor()
    const digest = createHash('sha256').update(original).digest('hex')
    assert.equal(await desktop.getByRole('dialog').locator('code').textContent(), digest)
    const [raw] = await Promise.all([
      desktop.waitForResponse(response => response.url().startsWith(origin + '/api/v1/files/') &&
        response.url().endsWith('/content')),
      button(desktop, '查看原图').click(),
    ])
    assert.equal(raw.status(), 200)
    assert.deepEqual(await raw.body(), original)
    const photo = desktop.getByRole('img', { name: 'synthetic.png' })
    await photo.waitFor()
    const dimensions = await photo.evaluate(async el => {
      const image = el as HTMLImageElement
      await image.decode()
      return { width: image.naturalWidth, height: image.naturalHeight, local: image.src.startsWith('blob:') }
    })
    assert.deepEqual(dimensions, { width: 1, height: 1, local: true })
    await button(desktop, '关闭原图').click()
    await photo.waitFor({ state: 'detached' })
    const records = await desktop.evaluate(async () => (await fetch('/api/v1/records')).json())
    assert.equal(records.items.length, 1)
    assert.equal(records.items[0].body, text)
    assert.equal(records.items[0].sourceRefs.length, photoOnly ? 1 : 2)
    for (const ref of records.items[0].sourceRefs) {
      assert(sources.items.some((item: { sourceId: string, version: number }) =>
        item.sourceId === ref.sourceId && item.version === ref.version))
    }
    if (reverse) await latePage(desktop, () => login(desktop, other), text)
    assert.deepEqual(errors, [])
    if (reverse) console.log('PASS reverse: 1366 > 360, both reopened, three offline/online cycles, one operation key, original bytes and old account response after login switch')
    else if (mode === '--pending-current') console.log('PASS pending current: verified resume updates matching open editor and prevents duplicate submission')
    else if (superseded) console.log('PASS prior revision: lost v1 receipt, v2 offline edit, cold queue, locked offline, explicit v1 resume, v2 stayed local, one original, one verified record')
    else if (photoOnly) console.log('PASS 360 > 1366: cold offline photo, recheck login, one upload, one source, one note, decoded original')
    else console.log('PASS Web app: login, offline save, protected input, cold offline text + photo, offline logout, account isolation, peer unsaved edit veto, explicit discard, two-tab lock, owner recovery, lost create reply, three reconnect retries, single record, independent desktop text and decoded original')
  } finally {
    try { await browser?.close() } finally {
      try { await api.close() } finally { await fixture.close() }
    }
  }
}

const db = cluster('test', true)
if (!db.control('start')) throw new Error('Test cluster already in use')
try {
  await bootstrap(db)
  const mode = process.argv[2] ?? 'text-and-photo'
  assert(process.argv.length <= 3 && (mode === 'text-and-photo' || mode === '--photo-only' ||
    mode === '--superseded' || mode === '--pending-current' || mode === '--capacity' || mode === '--reference' || mode === '--reverse' ||
    mode === '--reopen' || mode === '--expiry'))
  await run(mode)
} finally { db.control('stop') }
