// Run from project root with node tests/core/catalog-live.ts.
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

async function interruptedCatalog(browser: Browser, origin: string, user: { login: string, password: string }) {
  // First open before a shell has been cached. Losing a lazy module must
  // not tear down the capture editor or lose the user's unsaved text.
  const cold = await browser.newContext({ serviceWorkers: 'block' })
  cold.setDefaultTimeout(9000)
  try {
    const page = await cold.newPage()
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.goto(origin)
    await page.getByLabel('账号', { exact: true }).fill(user.login)
    await page.getByLabel('密码', { exact: true }).fill(user.password)
    await button('登录').click()
    await page.locator('[data-capture-action="camera"]').click()
    const body = page.getByLabel('文字说明或粘贴内容')
    const note = '合成中断前的未保存输入'
    await body.fill(note)
    let interrupted = false
    await page.route('**/assets/*.js', route => {
      interrupted = true
      return route.abort('connectionreset')
    })
    await button('记录与日历').click()
    await page.getByRole('alert').filter({ hasText: '记录与日历未能加载' }).waitFor()
    assert(interrupted)
    await button('录入').click()
    assert.equal(await body.inputValue(), note)
    await button('保存草稿').click()
    await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
    console.log('PASS failed catalog script leaves the previous capture editable and saveable')
  } finally { await cold.close() }
}

async function run() {
  const { port, origin } = await endpoint()
  const tls = localTls('test')
  const key = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
  const pin = createHash('sha256').update(key).digest('base64')
  const fixture = await sourceFixture()
  const { pool, limits, storage, admin, alpha } = fixture
  const api = secureApi({ pool, limits, storage, origin }, tls)
  let browser: Browser | undefined
  try {
    async function seed(path: string, payload: object) {
      const response = await fixture.app.inject({
        method: 'POST', url: '/api/v1/' + path, payload,
        headers: { origin: fixture.origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': randomUUID() },
      })
      assert.equal(response.statusCode, 201)
      return response.json()
    }
    const text = '合成日历记录🧪唯一有未保存修改'
    const now = new Date()
    const localDate = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-')
    const { sourceId } = await seed('sources', { kind: 'text', text: '固定版本来源' })
    const { recordId } = await seed('records', { kind: 'note', body: text,
      sourceRefs: [{ sourceId, version: 1 }], occurred: { localDate, precision: 'day' } })
    const invite = await fixture.app.inject({
      method: 'POST', url: '/api/v1/invitations',
      headers: { origin: fixture.origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf }, payload: {},
    })
    assert(invite.statusCode < 300)
    const other = { login: 'test-' + randomUUID(), password: randomUUID() }
    const claimed = await fixture.app.inject({
      method: 'POST', url: '/api/v1/invitations/claim', headers: { origin: fixture.origin },
      payload: { ...other, token: invite.json<{ token: string }>().token },
    })
    assert(claimed.statusCode < 300)
    await attachWeb(api, randomUUID())
    await api.listen({ host: '127.0.0.1', port })
    browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-certificate-errors-spki-list=' + pin] })
    await interruptedCatalog(browser, origin, admin)
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
    context.setDefaultTimeout(9000)
    const errors: string[] = []
    const page: Page = await context.newPage()
    const downloads: string[] = []
    page.on('request', req => {
      if (req.url().startsWith(origin + '/api/v1/files/')) downloads.push(new URL(req.url()).pathname)
    })
    page.on('pageerror', err => errors.push(err.name))
    let expectConflict = false
    page.on('response', res => {
      if (expectConflict && res.status() === 409 && res.url() === origin + '/api/v1/records/' + recordId &&
          res.request().method() === 'PATCH') { expectConflict = false; return }
      if (res.url().startsWith(origin + '/api/v1/') && res.status() >= 400 &&
          !res.url().endsWith('/session')) errors.push(new URL(res.url()).pathname + ' ' + res.status())
    })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const tab = (name: string) => page.getByRole('tab', { name, exact: true })
    // Three synthetic pages, identical filenames at both ends, different source bytes.
    const images = await page.evaluate(() => ['#a12', '#2a3', '#34a'].map((color, index) => {
      const canvas = document.createElement('canvas')
      canvas.width = 24 + index
      canvas.height = 16
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = color
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      return canvas.toDataURL('image/png').split(',')[1]!
    }))
    const pages = images.map(image => Buffer.from(image, 'base64'))
    const pictured = await seed('sources', { kind: 'managed', files: pages.map((bytes, index) => ({
      name: index === 1 ? 'other.png' : 'same.png', mediaType: 'image/png', localFileId: randomUUID(),
      bytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex'),
    })) })
    for (const [index, bytes] of pages.entries()) {
      const put = await fixture.app.inject({
        url: '/api/v1/sources/' + pictured.sourceId + '/files/' + pictured.files[index].fileId, method: 'PUT',
        headers: { origin: fixture.origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf,
          'idempotency-key': randomUUID(), 'content-type': 'application/octet-stream' },
        payload: bytes,
      })
      assert.equal(put.statusCode, 200)
    }
    await page.goto(origin)
    await page.getByLabel('账号', { exact: true }).fill(admin.login)
    await page.getByLabel('密码', { exact: true }).fill(admin.password)
    await button('登录').click()
    await page.getByText('已准备离线页面', { exact: true }).waitFor()
    await button('记录与日历').click()
    const catalog = page.getByTestId('catalog-workspace')
    await catalog.getByText(text).first().waitFor()
    console.log('PASS mounted catalog and scoped library')
    await tab('每日记录').click()
    await catalog.getByText(text).first().waitFor()
    console.log('PASS calendar')
    await tab('全局查找').click()
    const search = catalog.getByRole('searchbox')
    await search.fill('合成日历')
    const next = page.waitForResponse(r => r.url() === origin + '/api/v1/search' && r.request().postDataJSON().query === '合成日历')
    await search.press('Enter')
    assert.equal((await (await next).json()).items[0].id, recordId)
    await catalog.getByText(text).first().waitFor()
    await button('录入').click()
    assert.equal(await catalog.isVisible(), false)
    await button('记录与日历').click()
    assert.equal(await search.inputValue(), '合成日历')
    assert.deepEqual(errors, [])
    console.log('PASS search, record id and tab return')
    await search.fill('same.png')
    const hit = page.waitForResponse(r => r.url() === origin + '/api/v1/search' && r.request().postDataJSON().query === 'same.png')
    await search.press('Enter')
    const same = (await (await hit).json()).items.find((item: { id: string }) => item.id === pictured.sourceId)
    assert.deepEqual(same.sourceRefs.map((ref: { locator: { page: number } }) => ref.locator.page), [1, 3])
    await catalog.locator('[data-result-id="' + pictured.sourceId + '"]').getByRole('button', { name: /查看原图|查看原件/ }).click()
    await catalog.getByTestId('organize-locator-notice').waitFor()
    assert.equal(await catalog.locator('img:visible').count(), 0)
    assert.deepEqual(downloads, [])
    await catalog.getByRole('button', { name: /定位原件：第 3 页 · same\.png/ }).click()
    const image = catalog.locator('img:visible').first()
    await image.waitFor()
    assert.match(await image.getAttribute('alt') ?? '', /第 3\/3 页 · same\.png/)
    await image.evaluate(async node => (node as HTMLImageElement).decode())
    assert.equal(await image.evaluate(node => (node as HTMLImageElement).naturalWidth), 26)
    const photo = await image.evaluate(node => (node as HTMLImageElement).currentSrc)
    assert(photo.startsWith('blob:'))
    const readable = () => page.evaluate(async src => {
      const element = new Image()
      element.src = src
      return element.decode().then(() => true, () => false)
    }, photo)
    assert.equal(await readable(), true)
    assert.deepEqual(downloads, ['/api/v1/files/' + pictured.files[2].fileId + '/content'])
    console.log('PASS ambiguous same-name pages have no default image, explicit page 3 uses verified original')
    await tab('实验库与目录').click()
    await catalog.getByRole('button', { name: /打开详情/ }).first().click()
    const body = catalog.getByLabel('自由正文', { exact: true })
    await body.waitFor()
    assert.equal(await body.inputValue(), text)
    const changed = text + ' 补记'
    await body.fill(changed)
    await button('录入').click()
    assert.equal(await catalog.isVisible(), false)
    const peer = await context.newPage()
    await peer.goto(origin)
    await peer.getByText('已准备离线页面', { exact: true }).waitFor()
    await peer.getByRole('button', { name: '保留草稿退出', exact: true }).click()
    await peer.getByText('其他页面可能还有未保存的输入，请先保存或关闭这些页面再退出。').waitFor()
    await button('记录与日历').click()
    assert.equal(await body.inputValue(), changed)
    console.log('PASS hidden catalog vetoes peer logout and preserves input')
    await button('保留草稿退出').click()
    await page.getByText('请先保存当前输入并等待正在进行的操作完成。', { exact: true }).waitFor()
    assert.equal(await body.inputValue(), changed)
    const saved = page.waitForResponse(r => r.url().endsWith('/records/' + recordId) && r.request().method() === 'PATCH')
    await catalog.getByTestId('save-record-btn').click()
    assert.equal((await saved).status(), 200)
    await catalog.getByText('与当前版本一致', { exact: true }).waitFor()
    const read = await fixture.app.inject({ method: 'GET', url: '/api/v1/records/' + recordId,
      headers: { origin: fixture.origin, cookie: alpha.cookie } })
    assert.equal(read.statusCode, 200)
    assert.equal(read.json().body, changed)
    assert.deepEqual(read.json().sourceRefs, [{ sourceId, version: 1 }])
    assert.equal(read.json().version, 2)
    // The original login writes between loading the editor and its second save.
    // The browser must acknowledge the conflicting version before it can replace it.
    const local = changed + ' 本机观察'
    const remote = changed + ' 另一端观察'
    await body.fill(local)
    const url = '/api/v1/records/' + recordId
    const newer = await fixture.app.inject({ method: 'PATCH', url,
      headers: { origin: fixture.origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': randomUUID() },
      payload: { baseVersion: 2, changes: { body: remote } } })
    assert.equal(newer.statusCode, 200)
    const patch = () => page.waitForResponse(r => r.url() === origin + url && r.request().method() === 'PATCH')
    const refused = patch()
    expectConflict = true
    await catalog.getByTestId('save-record-btn').click()
    const rejection = await refused
    assert.equal(rejection.status(), 409)
    assert.equal(expectConflict, false)
    const details = (await rejection.json()).error.details
    assert.equal(details.base.body, changed)
    assert.equal(details.current.body, remote)
    const pick = catalog.locator('[data-choice-btn="body:local"]')
    await pick.waitFor()
    const history = async () => {
      const response = await fixture.app.inject({ method: 'GET', url: url + '/revisions',
        headers: { origin: fixture.origin, cookie: alpha.cookie } })
      assert.equal(response.statusCode, 200)
      return response.json().items.map((row: { snapshot: { body: string } }) => row.snapshot.body)
    }
    assert.deepEqual(await history(), [text, changed, remote])
    await pick.click()
    const resolved = patch()
    await catalog.getByTestId('submit-merge-btn').click()
    const receipt = await resolved
    assert.equal(receipt.status(), 200)
    assert.equal(receipt.request().postDataJSON().baseVersion, 3)
    assert.equal((await receipt.json()).version, 4)
    await pick.waitFor({ state: 'hidden' })
    assert.deepEqual(await history(), [text, changed, remote, local])
    console.log('PASS concurrent edit blocked, explicit selection writes v4 and preserves both prior bodies')
    await button('保留草稿退出').click()
    await button('登录').waitFor()
    await peer.getByRole('button', { name: '登录', exact: true }).waitFor()
    await peer.close()
    assert.equal(await catalog.count(), 0)
    assert.equal(await readable(), false)
    assert.deepEqual(errors, [])
    console.log('PASS dirty exit guard, versioned edit, unchanged pinned sources and logout')
    await page.getByLabel('账号', { exact: true }).fill(other.login)
    await page.getByLabel('密码', { exact: true }).fill(other.password)
    await button('登录').click()
    await page.getByText('已准备离线页面', { exact: true }).waitFor()
    const empty = page.waitForResponse(r => r.url().startsWith(origin + '/api/v1/catalog/records'))
    await button('记录与日历').click()
    await catalog.waitFor()
    assert.deepEqual((await (await empty).json()).items, [])
    await tab('全局查找').click()
    assert.equal(await search.inputValue(), '')
    const none = page.waitForResponse(r => r.url() === origin + '/api/v1/search' && r.request().postDataJSON().query === '合成日历')
    await search.fill('合成日历')
    await search.press('Enter')
    assert.deepEqual((await (await none).json()).items, [])
    assert.equal(await catalog.getByText(changed).count(), 0)
    assert.equal(await readable(), false)
    assert.deepEqual(downloads, ['/api/v1/files/' + pictured.files[2].fileId + '/content'])
    assert.deepEqual(errors, [])
    console.log('PASS second account has no prior records, search state or readable original')
    await button('保留草稿退出').click()
    await button('登录').waitFor()
    // The same source has two orderings. Only v1 page 1 was filed.
    await seed('records', { kind: 'note', body: '合成已归类首图',
      sourceRefs: [{ sourceId: pictured.sourceId, version: 1, locator: { kind: 'page', page: 1 } }] })
    const reordered = await seed('sources/' + pictured.sourceId + '/versions', {
      baseVersion: 1, change: { kind: 'reorder', fileIds: [1, 2, 0].map(i => pictured.files[i].fileId) },
    })
    assert.equal(reordered.version, 2)
    await page.getByLabel('账号', { exact: true }).fill(admin.login)
    await page.getByLabel('密码', { exact: true }).fill(admin.password)
    await button('登录').click()
    await button('记录与日历').click()
    await catalog.getByText(changed).first().waitFor()
    await tab('全局查找').click()
    const versions = page.waitForResponse(r => r.url() === origin + '/api/v1/search' && r.request().postDataJSON().query === 'same.png')
    await search.fill('same.png')
    await search.press('Enter')
    const rows = (await (await versions).json()).items.filter((item: { id: string }) => item.id === pictured.sourceId)
    assert.deepEqual(rows.map((r: { version: number }) => r.version).sort(), [1, 2])
    for (const version of [1, 2] as const) {
      const card = catalog.locator('[data-result-id="' + pictured.sourceId + '@v' + version + '"]')
      await card.getByRole('button', { name: /查看原图|查看原件/ }).click()
      await catalog.getByTestId('organize-locator-notice').waitFor()
      const selected = catalog.getByTestId('organize-source-select')
      await selected.locator('option:checked[value="' + pictured.sourceId + '@' + version + '"]').waitFor({ state: 'attached' })
      assert.equal(await selected.inputValue(), pictured.sourceId + '@' + version)
      if (version === 2) {
        assert.equal(await catalog.locator('img:visible').count(), 0)
        await catalog.getByRole('button', { name: /定位原件：第 3 页 · same\.png/ }).click()
      }
      await image.waitFor()
      await image.evaluate(async node => (node as HTMLImageElement).decode())
      assert.equal(await image.evaluate(node => (node as HTMLImageElement).naturalWidth), version === 1 ? 26 : 24)
      assert.match(await image.getAttribute('alt') ?? '', /第 3\/3 页 · same\.png/)
      await tab('全局查找').click()
    }
    assert.deepEqual(errors, [])
    assert.deepEqual(downloads.slice(1), [2, 0].map(i => '/api/v1/files/' + pictured.files[i].fileId + '/content'))
    console.log('PASS one source, two pinned versions, distinct original bytes at page 3 after reordering')
    await button('保留草稿退出').click()
    await button('登录').waitFor()
    await page.getByLabel('账号', { exact: true }).fill(other.login)
    await page.getByLabel('密码', { exact: true }).fill(other.password)
    await button('登录').click()
    await button('记录与日历').click()
    await catalog.waitFor()
    // The second account has already opened the catalog. Exercise its live refresh after capture.
    const note = '合成蓝瓶清点与白瓶编号'
    await button('录入').click()
    await page.locator('[data-capture-action="camera"]').click()
    await page.getByLabel('文字说明或粘贴内容').fill(note)
    await button('保存草稿').click()
    await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
    await button('新建手记并同步').click()
    const posted = (path: string) => page.waitForResponse(r =>
      r.url() === origin + '/api/v1/' + path && r.request().method() === 'POST')
    const original = posted('sources')
    const created = posted('records')
    await button('确认同步').click()
    await page.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
    const pinNote = { sourceId: (await (await original).json()).sourceId, version: 1 }
    const noteId: string = (await (await created).json()).recordId
    const readRecord = async (id: string) => {
      return page.evaluate(async record => {
        const response = await fetch('/api/v1/records/' + record, { cache: 'no-store' })
        if (response.status !== 200) throw new Error('Record read failed')
        return response.json()
      }, id)
    }
    const initial = await readRecord(noteId)
    assert.equal(initial.body, note)
    assert.equal(initial.version, 1)
    assert.deepEqual(initial.sourceRefs, [pinNote])
    await button('记录与日历').click()
    await tab('待整理与拆合').click()
    await catalog.getByTestId('organize-refresh-btn').click()
    const sourceSelect = catalog.getByTestId('organize-source-select')
    const keyNote = pinNote.sourceId + '@1'
    await sourceSelect.selectOption(keyNote)
    assert.match(await sourceSelect.locator('option:checked').innerText(), /合成蓝瓶清点与白瓶编号/)
    await tab('每日记录').click()
    await catalog.getByRole('tab', { name: /日期待补/ }).click()
    await catalog.getByTestId('undated-entry-list').getByText(note).first().waitFor()
    console.log('PASS Windows capture, local receipt, pinned note sync and undated calendar entry')
    await tab('待整理与拆合').click()
    assert.equal(await sourceSelect.inputValue(), keyNote)
    await catalog.getByLabel('来源母记录（拆分目标）').selectOption(noteId)
    await button('添加拆分条目').click()
    const parts = ['合成靛青子项', '合成紫罗兰子项']
    for (const [i, part] of parts.entries()) {
      await catalog.getByLabel('记录类型（条目 #' + (i + 1) + '）').selectOption('observation')
      await catalog.getByTestId('split-part-' + i).locator('textarea').fill(part)
    }
    const splitReply = posted('record-commands')
    await button('执行拆分').click()
    const split = await splitReply
    assert.equal(split.status(), 200)
    assert.deepEqual(split.request().postDataJSON().targets, [{ id: noteId, baseVersion: 1 }])
    const receipts: { recordId: string, version: number }[] = (await split.json()).items
    assert.equal(receipts.length, 3)
    assert.equal(receipts.find(r => r.recordId === noteId)?.version, 2)
    const children = await Promise.all(receipts.filter(r => r.recordId !== noteId).map(r => readRecord(r.recordId)))
    assert.deepEqual(children.map(r => r.body).sort(), [...parts].sort())
    assert(children.every(r => r.version === 1 && r.sourceRefs.length === 1 &&
      r.sourceRefs[0].sourceId === pinNote.sourceId && r.sourceRefs[0].version === 1))
    assert.deepEqual((await readRecord(noteId)).sourceRefs, [pinNote])
    await catalog.getByText(/已拆分新建 2 条记录/).first().waitFor()
    await tab('全局查找').click()
    const target = children.find(r => r.body === parts[1])
    await search.fill(target.body)
    const found = page.waitForResponse(r => r.url() === origin + '/api/v1/search' &&
      r.request().postDataJSON().query === target.body)
    await search.press('Enter')
    // A split child matches directly, the original note is a separate related hit.
    const hits = (await (await found).json()).items
    assert.deepEqual(hits.map((item: { id: string, matchKind: string }) => [item.id, item.matchKind]),
      [[target.recordId, 'title'], [noteId, 'related']])
    await catalog.locator('[data-result-id="' + target.recordId + '"]').waitFor()
    assert.deepEqual(errors, [])
    console.log('PASS split through Organize, both children linked to original v1, exact child returned by search')
    await tab('待整理与拆合').click()
    await tab('合并记录').click()
    const mergePanel = catalog.getByRole('tabpanel', { name: '合并记录', exact: true })
    const otherChild = children.find(r => r.body === parts[0])
    for (const row of [target, otherChild]) {
      await mergePanel.locator('input[id$="-merge-target-' + row.recordId + '"]').check()
    }
    await mergePanel.getByLabel('合并原因（必填）').fill('合成同次清点，保留原始观察和关联')
    const mergeReply = posted('record-commands')
    await button('执行合并').click()
    const merged = await mergeReply
    assert.equal(merged.status(), 200)
    assert.deepEqual(merged.request().postDataJSON().targets,
      [target, otherChild].map(row => ({ id: row.recordId, baseVersion: 1 })))
    const primary = await readRecord(target.recordId)
    const secondary = await readRecord(otherChild.recordId)
    assert.deepEqual(primary.mergedIds, [secondary.recordId])
    assert.equal(secondary.mergedInto, primary.recordId)
    for (const [row, previous] of [[primary, target], [secondary, otherChild]]) {
      assert.equal(row.version, 2)
      assert.equal(row.body, previous.body)
      assert.deepEqual(row.sourceRefs, previous.sourceRefs)
    }
    await catalog.getByText(/已提交合并命令/).first().waitFor()
    assert.deepEqual(errors, [])
    console.log('PASS merge honors selected order, retains both original texts and pinned evidence')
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
  await run()
} finally { db.control('stop') }
