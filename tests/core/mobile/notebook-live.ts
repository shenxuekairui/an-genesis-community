// Run after npm run build. Use the APK's Web bundle and the real Capacitor
// adapter. Only the native methods are synthetic. No phone, server or account.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { handsetLayout } from './handset-layout.ts'
import { chromium } from '@playwright/test'
import { exampleSession } from '../../../contracts/examples.ts'
import type { DraftInput } from '../../../contracts/drafts.ts'

const files = new Map<string, Buffer>([['/', await readFile('web/dist/index.html')]])
for (const name of await readdir('web/dist/assets')) {
  files.set('/assets/' + name, await readFile('web/dist/assets/' + name))
}
const browser = await chromium.launch({ channel: 'msedge' })
try {
  const page = await browser.newPage({ viewport: { width: 360, height: 800 }, hasTouch: true, deviceScaleFactor: process.argv.includes('--preview') ? 2 : 1 })
  page.setDefaultTimeout(7000)
  const problems: string[] = []
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const originals = Array.from({ length: 4 }, () => ({
    localFileId: randomUUID(), name: '合成.png', mediaType: 'image/png', bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }))
  const reads: string[] = []
  const kinds: string[] = []
  let corrupt = false
  let unauthorized = false
  let late: Promise<void> | undefined
  page.on('pageerror', error => problems.push(error.name))
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin === 'https://synthetic.invalid' && url.pathname.startsWith('/_eln/original/')) {
      const item = originals.find(file => url.pathname === '/_eln/original/' + generation + '/' + file.localFileId)
      assert(item)
      assert.equal(route.request().method(), 'GET')
      assert.equal(route.request().headers()['x-eln-original'], '1')
      assert.equal(route.request().headers().cookie, undefined)
      if (unauthorized) {
        await route.fulfill({ status: 401, body: '' })
        return
      }
      reads.push(item.localFileId)
      await route.fulfill({ contentType: 'application/octet-stream', body: corrupt ? Buffer.alloc(bytes.length) : bytes })
      return
    }
    const body = files.get(url.pathname)
    if (url.origin !== 'https://synthetic.invalid' || !body || route.request().method() !== 'GET') {
      problems.push('unexpected request')
      await route.abort()
      return
    }
    const contentType = url.pathname === '/' ? 'text/html; charset=utf-8'
      : url.pathname.endsWith('.css') ? 'text/css' : 'application/javascript'
    await route.fulfill({ contentType, body })
  })
  const alpha = { ...exampleSession, userId: randomUUID() }
  const beta = { ...alpha, userId: randomUUID() }
  let account = alpha
  let generation = randomUUID()
  let readUnavailable = false
  let pendingGrant: Promise<void> | undefined
  let expire = false
  let submissions = 0
  const deliveryId = randomUUID()
  const catalogQuery = '合成桌面观察'
  const catalogCursor = 'catalog.' + 'x'.repeat(43)
  const desktopNotes = Array.from({ length: 16 }, (_, i) => ({
    id: randomUUID(), version: i + 1, kind: 'note', label: '电脑新建笔记 ' + (i + 1),
    matchKind: 'body', matchReason: '命中正文', snippet: catalogQuery + ' · 第 ' + (i + 1) + ' 次',
  }))
  let searches = 0
  let catalogReads = 0
  const latestReads: unknown[] = []
  const missingId = randomUUID()
  const hit = desktopNotes[0]!
  const hitRevisions = [randomUUID(), randomUUID()]
  const hitBody = hit.snippet + '，仅电脑建档的第一版。'
  const newerBody = '检索后才补记的第二版。'
  const revisionId = randomUUID()
  const desktopRevision = randomUUID()
  const mergedRevision = randomUUID()
  const sourceId = randomUUID()
  const bodies = ['中断时的图文与原件', '电脑上补记的合成观察', '电脑上补记的合成观察和手机合并']
  let editCalls = 0
  let confirmedReads = 0
  const readFaults = ['short', 'unchanged', 'prefix-id', 'prefix-body', 'prefix-ref',
    'saved-id', 'saved-body', 'saved-ref'] as const
  let injected = 0
  let releaseHistory!: () => void
  const refreshGate = new Promise<void>(resolve => { releaseHistory = resolve })
  let delivered = 0
  const attempts: string[] = []
  let queued = 0
  const sentHistory = () => {
    const createdAt = '2026-12-25T00:00:00.000Z'
    return [revisionId, desktopRevision, mergedRevision].slice(0, editCalls + 1).map((id, i) => ({
      revisionId: id, version: i + 1, action: i ? 'edit' : 'create', authorId: account.userId,
      createdAt, reason: null, undoes: null, restores: null, evidence: [],
      snapshot: { revisionId: id, version: i + 1, recordId: deliveryId, kind: 'note',
        createdAt, modifiedAt: createdAt, body: bodies[i], execution: 'draft', filing: 'unfiled',
        sourceRefs: [{ sourceId, version: 1 }], sections: {}, occurred: { precision: 'unknown', localDate: null },
        events: [], relatedIds: [], mergedInto: null, mergedIds: [] },
    }))
  }
  type Revision = { operationId: string, version: number, input: DraftInput, missing: string[] }
  let pending: Revision | undefined
  const data = new Map<string, Map<string, Revision[]>>()
  const rows = () => {
    if (!data.has(account.userId)) data.set(account.userId, new Map())
    return data.get(account.userId)!
  }
  await page.exposeFunction('deviceCall', async (name: string, method: string,
    args: { version: number, operationId: string, consent: boolean, generation: string, kind: string, draftId: string,
      input: DraftInput, userId: string, spaceId: string, cursor?: string, latest?: boolean, recordId?: string }) => {
    if (name === 'Installation' && method === 'inspect') {
      return { version: 'synthetic', code: 1, api: 36, canProbe: false, canAuthenticate: true }
    }
    if (name === 'DeviceSession') {
      generation = randomUUID()
      if (method === 'logout') return { remoteRevoked: true }
      return account
    }
    if (name === 'DeviceCapture') {
      assert.equal(args.generation, generation)
      if (method === 'cancel') return { cancelled: true }
      assert.equal(method, 'capture')
      kinds.push(args.kind)
      if (late) {
        await late
        throw new Error('STALE_SESSION')
      }
      if (args.kind === 'camera-append') return { files: originals.slice(0, 2), skipped: 0 }
      if (args.kind === 'camera-retake') return { files: [originals[2]], skipped: 0 }
      if (args.kind === 'album-pick') return { files: [originals[3]], skipped: 1 }
      throw new Error('CANCELLED')
    }
    if (name === 'DeviceDelivery') {
      if (method === 'searchCatalog') {
        searches++
        const more = searches === 2
        const criteria = { query: catalogQuery, mode: 'literal' }
        assert.deepEqual(args, { ...criteria, generation, ...(more ? { cursor: catalogCursor } : {}) })
        assert.equal(account.userId, searches <= 2 ? beta.userId : alpha.userId)
        assert.equal(rows().size, account === beta ? 0 : 2)
        assert.equal(delivered, 0)
        const matches = account === beta ? desktopNotes : []
        return {
          scope: { ...criteria, folderId: null, dateFrom: null, dateTo: null,
            unfiledOnly: false, untranscribedImagesOnly: false },
          asOf: '2026-12-25T00:00:00.000Z', parsedChips: [], distinctRunCount: 0, totalMatched: matches.length,
          items: more ? matches.slice(15) : matches.slice(0, 15),
          nextCursor: !more && matches.length > 15 ? catalogCursor : null,
        }
      }
      if (method === 'catalogHistory') {
        assert.equal(account, beta)
        if (args.recordId === deliveryId) {
          assert.equal(delivered, 1)
          assert.deepEqual(args, { generation, recordId: deliveryId, latest: true })
          return { items: sentHistory() }
        }
        if (args.latest === true) {
          latestReads.push(args)
          assert.equal(searches, 2)
          if (args.recordId === missingId) throw new Error('RECORD_UNAVAILABLE')
          assert.deepEqual(args, { generation, recordId: hit.id, latest: true })
        } else {
          catalogReads++
          assert.equal(searches, 1)
          assert.deepEqual(args, { generation, recordId: hit.id, version: 1 })
        }
        const createdAt = '2026-12-24T23:00:00.000Z'
        const items = [hitBody, newerBody].map((body, i) => {
          const revisionId = hitRevisions[i]!
          const modifiedAt = i ? '2026-12-25T00:01:00.000Z' : createdAt
          return {
            revisionId, version: i + 1, action: i ? 'edit' : 'create', authorId: account.userId,
            createdAt: modifiedAt, reason: null, undoes: null, restores: null, evidence: [],
            snapshot: { revisionId, version: i + 1, recordId: hit.id, kind: 'note',
              createdAt, modifiedAt, body, execution: 'draft', filing: 'unfiled', sourceRefs: [],
              sections: {}, occurred: { precision: 'unknown', localDate: null },
              events: [], relatedIds: [], mergedInto: null, mergedIds: [] },
          }
        })
        return { items }
      }
      if (method === 'outstanding') {
        assert.deepEqual(args, { draftId: args.draftId, generation })
        return { draftId: args.draftId, operationId: queued && !delivered ? rows().get(args.draftId)!.at(-1)!.operationId : null }
      }
      if (method === 'history') {
        assert.deepEqual(args, { generation, before: null })
        const sent = [...rows().values()].flat().find(item => item.version === 3)
        return { items: (delivered || queued) && sent ? [{ draftId: sent.input.draftId, operationId: sent.operationId,
          version: 3, state: delivered ? 'confirmed' : 'waiting', recordId: delivered ? deliveryId : null, notBefore: 0 }] : [], next: null }
      }
      if (['confirmedHistory', 'currentBodyEdit', 'sendBodyEdit'].includes(method)) {
        const sent = [...rows().values()].flat().find(item => item.version === 3)!
        assert.equal(delivered, 1)
        const target = { generation, operationId: sent.operationId }
        const receipt = { recordId: deliveryId, operationId: sent.operationId }
        if (method === 'sendBodyEdit') {
          assert.deepEqual(args, { ...target, baseVersion: editCalls + 1,
            baseRevisionId: editCalls ? desktopRevision : revisionId,
            body: editCalls ? bodies[2] : '本机稿待合并' })
          editCalls++
          if (editCalls === 1) throw new Error('VERSION_CONFLICT')
          return { ...receipt, version: 3, revisionId: mergedRevision }
        }
        assert.deepEqual(args, target)
        if (method === 'currentBodyEdit') {
          const change = editCalls === 0 ? null : editCalls === 1 ?
            { state: 'conflict', baseVersion: 1, baseRevisionId: revisionId, body: '本机稿待合并' } :
            { state: 'confirmed', baseVersion: 2, baseRevisionId: desktopRevision, body: bodies[2] }
          return { ...receipt, change }
        }
        confirmedReads++
        const items = sentHistory()
        if (editCalls === 2 && injected < readFaults.length) {
          // Stop the first response until the old editor is gone. Each subsequent
          // response must be requested explicitly, without sending the edit again.
          await refreshGate
          const fault = readFaults[injected++]!
          const target = items[fault.startsWith('saved-') ? 2 : 1]
          assert(target)
          if (fault === 'short') items.splice(1)
          if (fault === 'unchanged') items.splice(2)
          if (fault.endsWith('-id')) target.revisionId = target.snapshot.revisionId = randomUUID()
          if (fault.endsWith('-body')) target.snapshot.body = '替换了已核实正文'
          if (fault.endsWith('-ref')) target.snapshot.sourceRefs[0]!.sourceId = randomUUID()
        }
        return { ...receipt, revisionId, draftId: sent.input.draftId, version: 3, history: { items } }
      }
      const row = rows().get(args.draftId)!.at(-1)!
      const selected = { draftId: row.input.draftId, operationId: row.operationId, version: row.version }
      assert.deepEqual(args, { ...selected, generation, consent: false })
      assert.equal(row.version, 3)
      assert.equal(row.input.files.length, 3)
      if (method === 'enqueue') {
        assert.equal(queued, 0)
        queued++
        return { ...selected, state: 'queued' }
      }
      assert.equal(method, 'deliver')
      attempts.push(args.operationId)
      if (attempts.length === 1) throw new Error('NETWORK_INTERRUPTED')
      delivered++
      return { ...selected, recordId: deliveryId, revisionId }
    }
    assert.equal(name, 'DeviceDrafts')
    if (method === 'bind') {
      if (pendingGrant) await pendingGrant
      if (readUnavailable) throw new Error('STORAGE_UNAVAILABLE')
      assert.equal(args.userId, account.userId)
      assert.equal(args.spaceId, account.spaceId)
      return { generation }
    }
    assert.equal(args.generation, generation)
    if (method === 'recover') {
      const batch = randomUUID()
      const slots = originals.map((receipt, position) => ({
        batch, position, localFileId: receipt.localFileId, name: receipt.name,
        mediaType: receipt.mediaType, state: 'ready', receipt,
      }))
      return { items: [...slots, { batch, position: 4, name: '中断.png', mediaType: 'image/png',
        localFileId: randomUUID(), state: 'interrupted' }] }
    }
    if (method === 'ids') return { ids: [...rows().keys()] }
    if (method === 'pending') return { revisions: pending ? [pending] : [] }
    if (method === 'history') return { revisions: rows().get(args.draftId) }
    assert.equal(method, 'save')
    submissions++
    if (expire) throw new Error('STALE_SESSION')
    const { input } = args
    const { draftId } = input
    const history = rows().get(draftId) ?? []
    assert.equal(input.expectedVersion, history.length)
    if (!kinds.length) assert.deepEqual(input.files, [])
    else if (submissions === 8) assert.deepEqual(input.files, [originals[3], originals[0]])
    else assert.deepEqual(input.files, [originals[2], originals[1], originals[3]])
    assert.deepEqual(input.external, [])
    const version = history.length + 1
    if (pending) assert.deepEqual(input, pending.input)
    const operationId = pending?.operationId ?? randomUUID()
    pending = undefined
    history.push({ version, operationId, input, missing: [] })
    rows().set(draftId, history)
    return { draftId, version, operationId }
  })
  await page.addInitScript(() => {
    const plugins = { ...(location.search === '?media' ? { DeviceCapture: ['capture', 'cancel'],
      DeviceDelivery: ['deliver', 'history', 'outstanding', 'enqueue', 'confirmedHistory', 'currentBodyEdit',
        'sendBodyEdit', 'searchCatalog', 'catalogHistory'] } : {}),
      Installation: ['inspect'], DeviceSession: ['login', 'current', 'offline', 'logout'],
      DeviceDrafts: ['bind', 'save', 'ids', 'pending', 'history', 'recover'] }
    Object.assign(window, {
      androidBridge: {},
      Capacitor: {
        PluginHeaders: Object.entries(plugins).map(([name, methods]) => ({
          name, methods: methods.map(method => ({ name: method, rtype: 'promise' })),
        })),
        nativePromise: Reflect.get(window, 'deviceCall'),
      },
    })
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const body = page.getByPlaceholder(/记下实验现象/)
  const title = page.getByPlaceholder(/Cu 催化剂/)
  const save = page.getByTestId('mobile-capture-save-btn')
  const next = page.getByTestId('mobile-capture-new-draft-btn')
  const draft = page.getByRole('button', { name: /打开草稿 1/ })
  const back = () => page.evaluate(() => window.dispatchEvent(new Event('eln-device-back', { cancelable: true })))
  const noOverflow = async () => assert(await page.evaluate(() => {
    const host = document.getElementById('root')!.firstElementChild!
    return host.scrollWidth <= innerWidth && document.documentElement.scrollWidth <= innerWidth
  }))
  await page.goto('https://synthetic.invalid/')
  await button('登录').waitFor()
  await handsetLayout(page, 'login')
  await button('离线打开').click()
  await page.getByText('此账号还没有本机草稿。').waitFor()
  await noOverflow()
  const tabs = page.getByRole('navigation', { name: '移动端主导航' })
  const tab = (name: string) => tabs.getByRole('button', { name, exact: true })
  assert.deepEqual(await tabs.getByRole('button').allTextContents(), ['工作台', '实验库', '添加', '查找', '更多'])
  assert(await tabs.evaluate(node => node.getBoundingClientRect().bottom === innerHeight))
  await tab('更多').click()
  await page.getByRole('heading', { name: '账号与本机' }).waitFor()
  await tab('查找').click()
  await button('查看本机草稿').click()
  await page.getByRole('heading', { name: '实验库' }).waitFor()
  assert.equal(await back(), false)
  await page.getByRole('heading', { name: '工作台' }).waitFor()
  await tab('添加').click()
  await body.fill('放弃前确认')
  await button('草稿列表').click()
  await button('放弃并离开').click()
  await page.getByText('此账号还没有本机草稿。').waitFor()
  assert.equal(submissions, 0)
  await tab('添加').click()
  await body.waitFor()
  assert.equal(await tabs.isVisible(), false)
  assert.equal(await back(), false)
  await page.getByText('此账号还没有本机草稿。').waitFor()
  assert(await tab('添加').evaluate(node => document.activeElement === node))
  assert.equal(submissions, 0)
  console.log('PASS five Android bundle tabs, offline draft fallback, back and focus restoration')
  await button('新建文字快记').click()
  const text = '前驱液 🧪\n第二行，3.5 mL'
  await button('添加标题').click()
  await page.getByText('离线 · 仅存本机，暂不上传').waitFor()
  assert.equal(await page.getByText(/联网后同步/).count(), 0)
  await title.fill('合成观察')
  await body.fill(text)
  await noOverflow()
  await button('草稿列表').click()
  await button('放弃并离开').waitFor()
  await button('继续编辑').click()
  assert.equal(submissions, 0)
  assert.equal(await body.inputValue(), text)
  await page.getByTestId('mobile-capture-shoot-btn').click()
  await page.getByText(/暂未接入相机/).waitFor()
  assert.equal(await body.inputValue(), text)
  await save.click()
  await next.waitFor()
  const firstId = [...rows().keys()][0]!
  const combined = '合成观察\n' + text
  assert.equal(rows().get(firstId)![0]!.input.text, combined)
  assert.equal(submissions, 1)
  await next.click()
  await body.fill('催化剂配比记录')
  await save.click()
  await next.waitFor()
  assert.equal(rows().size, 2)
  assert.equal(submissions, 2)

  await page.reload()
  await button('离线打开').click()
  await draft.click()
  await body.waitFor()
  await button('添加标题').click()
  assert.equal(await title.inputValue(), '')
  assert.equal(await body.inputValue(), combined)
  await body.fill(combined + '。')
  await save.click()
  await next.waitFor()
  assert.equal(rows().get(firstId)![1]!.input.text, combined + '。')
  assert.equal(await back(), false)
  await draft.waitFor()
  const operation = randomUUID()
  const third = '光照反应观察\n未决 · 原样重放 🧪'
  pending = { operationId: operation, version: 0, missing: [],
    input: { draftId: firstId, expectedVersion: 2, text: third, files: [], external: [] } }
  await draft.click()
  await page.getByRole('dialog').getByText(third, { exact: true }).waitFor()
  assert.equal(await back(), false)
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  assert.equal(submissions, 3)
  await draft.click()
  await button('确认保存到本机').click()
  await body.waitFor()
  assert.equal(await body.inputValue(), third)
  assert.equal(rows().get(firstId)![2]!.operationId, operation)
  assert.equal(submissions, 4)
  await button('草稿列表').click()
  await draft.waitFor()
  await button('返回账号').click()
  await button('退出本机').click()
  await page.getByText(/服务器会话已撤销/).waitFor()
  account = beta
  await button('登录').click()
  await page.getByText('此账号还没有本机草稿。').waitFor()
  assert.equal(await draft.count(), 0)
  assert(!await page.locator('body').innerText().then(value => value.includes('合成观察')))
  await button('新建文字快记').click()
  await body.fill('失效前的输入')
  expire = true
  await save.click()
  await page.getByText(/登录已失效/).waitFor()
  assert.equal(await body.count(), 0)
  assert.equal(rows().size, 0)
  assert.equal(data.get(alpha.userId)!.get(firstId)!.length, 3)
  assert.equal(submissions, 5)
  assert.deepEqual(problems, [])
  expire = false
  await page.goto('https://synthetic.invalid/?media')
  const catalog = page.getByRole('region', { name: '全库查找' })
  const keyword = catalog.getByRole('searchbox')
  const submitSearch = catalog.getByRole('button', { name: '查找全库' })
  const nextPage = catalog.getByRole('button', { name: '下一页' })
  await button('登录').click()
  await page.getByText('此账号还没有本机草稿。').waitFor()
  await handsetLayout(page, 'home')
  await tab('实验库').click()
  await button('查找全库已同步记录').click()
  assert(await keyword.evaluate(node => document.activeElement === node))
  await keyword.fill('  ' + catalogQuery + '  ')
  assert.equal(searches, 0)
  const fullViewport = page.viewportSize()!
  await page.setViewportSize({ width: 360, height: 438 })
  const alignedTabs = await page.locator('[data-notebook-tab]').evaluateAll(buttons => buttons.map(button => {
    const [icon, label] = Array.from(button.children)
    return icon!.getBoundingClientRect().bottom <= label!.getBoundingClientRect().top
  }))
  assert.deepEqual(alignedTabs, [true, true, true, true, true], 'compact keyboard tabs align above captions')
  await keyword.press('Enter')
  await catalog.getByText('电脑新建笔记 15', { exact: true }).waitFor()
  assert(await keyword.evaluate(node => document.activeElement !== node))
  await page.setViewportSize(fullViewport)
  await tab('更多').click()
  assert.equal(await catalog.isVisible(), false)
  await tab('工作台').click()
  assert.equal(await catalog.isVisible(), false)
  await tab('查找').click()
  assert.equal((await keyword.inputValue()).trim(), catalogQuery)
  assert.equal(await catalog.getByRole('listitem').count(), 15)
  await noOverflow()
  assert.equal(catalogReads, 0)
  const openHit = catalog.getByRole('button', { name: '查看历史 · ' + hit.label, exact: true })
  const versions = page.getByRole('dialog', { name: '记录版本', exact: true })
  const selectVersion = versions.getByLabel('电脑端版本', { exact: true })
  const recordNumber = versions.getByRole('textbox', { name: '完整记录号', exact: true })
  await openHit.click()
  await versions.getByText(hitBody, { exact: true }).waitFor()
  await button('核对本机回执').click()
  await versions.getByText(/未找到对应的本机回执/).waitFor()
  assert.equal(confirmedReads, 0)
  assert.equal(await recordNumber.inputValue(), hit.id)
  assert.equal(await selectVersion.inputValue(), '0')
  assert.equal(await versions.getByText(newerBody, { exact: true }).count(), 0)
  assert.equal(await versions.getByRole('button', { name: /编辑|发送|保存|撤销|恢复/ }).count(), 0)
  await selectVersion.selectOption('1')
  await versions.getByText(newerBody, { exact: true }).waitFor()
  await button('对比两版正文').click()
  const firstBody = versions.getByRole('region', { name: '第 1 版正文' })
  const secondBody = versions.getByRole('region', { name: '第 2 版正文' })
  assert.equal(await firstBody.textContent(), hitBody)
  assert.equal(await secondBody.textContent(), newerBody)
  assert(await firstBody.locator('mark').count() > 0)
  assert(await secondBody.locator('mark').count() > 0)
  assert(await versions.evaluate(el => el.scrollWidth <= el.clientWidth))
  for (const [version, region] of [[1, firstBody], [2, secondBody]] as const) {
    const jump = button('定位第 ' + version + ' 版首处差异')
    assert(await jump.evaluate(el => el.getBoundingClientRect().height >= 44))
    await jump.click()
    assert(await region.locator('mark').first().evaluate(el => {
      const rect = el.getBoundingClientRect()
      return el === document.activeElement && rect.bottom > 0 && rect.top < innerHeight
    }))
  }
  await versions.getByRole('checkbox', { name: '显示空白符' }).check()
  assert.equal(await firstBody.textContent(), hitBody.replaceAll(' ', '\\s'))
  await versions.getByLabel('较早版本').selectOption('2')
  await versions.getByRole('status').filter({ hasText: '请选择两个不同版本，较早版本的版号要小于较新版本。' }).waitFor()
  assert.equal(await firstBody.count(), 0)
  assert.equal(await secondBody.count(), 0)
  await button('返回单版').click()
  assert.equal(await selectVersion.inputValue(), '1')
  assert.equal(catalogReads, 1)
  console.log('PASS compared desktop revisions without another read, retained selection and hid invalid pairs')
  readUnavailable = true
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  const catalogLock = page.getByRole('dialog', { name: '暂时无法核验本机身份' })
  await catalogLock.waitFor()
  assert.equal(await versions.isVisible(), false)
  assert.equal(await back(), false)
  readUnavailable = false
  await button('重新核验').click()
  await catalogLock.waitFor({ state: 'hidden' })
  await versions.getByText(newerBody, { exact: true }).waitFor()
  assert.equal(await selectVersion.inputValue(), '1')
  assert.equal(await recordNumber.inputValue(), hit.id)
  assert.equal(catalogReads, 1)
  assert.equal(await versions.getByText(hitBody, { exact: true }).count(), 0)
  await noOverflow()
  await versions.getByRole('button', { name: '关闭对话框' }).click()
  await versions.waitFor({ state: 'hidden' })
  assert(await openHit.evaluate(el => el === document.activeElement))
  assert.equal((await keyword.inputValue()).trim(), catalogQuery)
  assert.equal(await catalog.getByRole('listitem').count(), 15)
  await catalog.getByText('笔记 · 第 1 版', { exact: true }).waitFor()
  assert.equal(catalogReads, 1)
  assert.equal(searches, 1)
  assert.equal(editCalls, 0)
  assert.equal(queued, 0)
  assert.equal(delivered, 0)
  assert.equal(submissions, 5)
  console.log('PASS read-only desktop history opens at the matched version and restores search focus after switching versions')
  await nextPage.click()
  await catalog.getByText('电脑新建笔记 16', { exact: true }).waitFor()
  await catalog.getByText('笔记 · 第 16 版', { exact: true }).waitFor()
  await catalog.getByText(catalogQuery + ' · 第 16 次', { exact: true }).waitFor()
  assert.equal(await catalog.getByRole('listitem').count(), 1)
  assert.equal(await nextPage.count(), 0)
  assert.equal(searches, 2)
  assert.equal(rows().size, 0)
  const openLatest = catalog.getByRole('button', { name: '按记录号打开最新版', exact: true })
  await keyword.fill(hit.id.slice(0, -1))
  assert.equal(await openLatest.count(), 0)
  await keyword.fill('前缀' + hit.id)
  assert.equal(await openLatest.count(), 0)
  assert.equal(await catalog.getByRole('listitem').count(), 0)
  const pastedId = '  ' + hit.id.toUpperCase() + '  '
  await keyword.fill(pastedId)
  assert.equal(latestReads.length, 0)
  await openLatest.click()
  await versions.getByText(newerBody, { exact: true }).waitFor()
  assert.equal(await selectVersion.inputValue(), '1')
  assert.equal(await recordNumber.inputValue(), hit.id)
  assert(await recordNumber.evaluate(el => el.matches('[readonly]:enabled')))
  assert.equal(await recordNumber.isEditable(), false)
  assert.equal(await versions.getByText(hitBody, { exact: true }).count(), 0)
  assert.equal(await versions.getByRole('button', { name: /编辑|发送|保存|撤销|恢复/ }).count(), 0)
  await noOverflow()
  await selectVersion.selectOption('0')
  await versions.getByText(hitBody, { exact: true }).waitFor()
  assert.equal(await recordNumber.inputValue(), hit.id)
  assert.equal(await back(), false)
  await versions.waitFor({ state: 'hidden' })
  assert(await openLatest.evaluate(el => el === document.activeElement))
  assert.equal(await keyword.inputValue(), pastedId)
  assert.deepEqual(latestReads, [{ generation, recordId: hit.id, latest: true }])
  await keyword.fill(missingId)
  await openLatest.click()
  await versions.getByRole('alert').waitFor()
  assert.equal(await selectVersion.count(), 0)
  assert.equal(await versions.getByText(hitBody, { exact: true }).count(), 0)
  assert.equal(await versions.getByText(newerBody, { exact: true }).count(), 0)
  await versions.getByRole('button', { name: '关闭对话框' }).click()
  await versions.waitFor({ state: 'hidden' })
  assert.equal(await keyword.inputValue(), missingId)
  assert.equal(await catalog.getByRole('listitem').count(), 0)
  assert.deepEqual(latestReads, [{ generation, recordId: hit.id, latest: true }, { generation, recordId: missingId, latest: true }])
  assert.equal(searches, 2)
  assert.equal(catalogReads, 1)
  assert.equal(editCalls, 0)
  assert.equal(queued, 0)
  assert.equal(delivered, 0)
  assert.equal(submissions, 5)
  assert.equal(rows().size, 0)
  console.log('PASS complete record ID opens the latest read-only revision without search or fallback to a previous record')
  await button('返回账号').click()
  await button('退出本机').click()
  await page.getByText(/服务器会话已撤销/).waitFor()
  account = alpha
  await button('登录').click()
  await draft.waitFor()
  await draft.getByText('光照反应观察', { exact: true }).waitFor()
  await handsetLayout(page, 'drafts')
  await tab('查找').click()
  assert.equal(await keyword.inputValue(), '')
  assert.equal(await catalog.getByRole('listitem').count(), 0)
  await keyword.fill(catalogQuery)
  await submitSearch.click()
  await catalog.getByText(/没有匹配结果/).waitFor()
  assert.equal(await page.getByText(/电脑新建笔记/).count(), 0)
  assert.equal(searches, 3)
  await button('返回账号').click()
  await button('退出本机').click()
  await page.getByText(/服务器会话已撤销/).waitFor()
  account = beta
  await button('登录').click()
  await page.getByText('此账号还没有本机草稿。').waitFor()
  assert.equal(await page.getByText('光照反应观察').count(), 0)
  await tab('查找').click()
  assert.equal(await keyword.inputValue(), '')
  assert.equal(await catalog.getByRole('listitem').count(), 0)
  await button('返回账号').click()
  await button('离线打开').click()
  await tab('查找').click()
  await catalog.getByText(/目前离线/).waitFor()
  assert(await keyword.isDisabled())
  assert(await submitSearch.isDisabled())
  await catalog.getByRole('search').dispatchEvent('submit')
  assert.equal(searches, 3)
  assert.equal(queued, 0)
  assert.equal(delivered, 0)
  assert.equal(submissions, 5)
  console.log('PASS mobile read-only catalog: desktop-only records, versioned pagination, switch isolation and offline guard')
  await tab('工作台').click()
  await button('写快记').click()
  const observation = '光照 15 分钟后，B 组表面出现少量气泡。\n保持温度不变，30 分钟后复测。'
  await body.fill(observation)
  await handsetLayout(page, 'note')
  const items = page.locator('[data-testid^="mobile-capture-select-item-"]')
  await page.getByTestId('mobile-capture-shoot-btn').click()
  await items.nth(1).waitFor()
  const viewer = page.getByRole('dialog', { name: '原件预览' })
  const photo = (i: number) => items.nth(i).locator('img')
  const originalUrl = await photo(0).getAttribute('src')
  assert(originalUrl?.startsWith('blob:'))
  await items.first().click()
  await viewer.locator('img').evaluate(image => (image as HTMLImageElement).decode())
  assert.equal(await viewer.locator('img').getAttribute('src'), originalUrl)
  await button('放大图片').click()
  await button('还原图片').waitFor()
  await button('下一项').click()
  assert.equal(await viewer.locator('img').getAttribute('src'), await photo(1).getAttribute('src'))
  await viewer.getByRole('button', { name: '移除', exact: true }).click()
  await button('确认移除').waitFor()
  assert.equal(await back(), false)
  await button('保留').waitFor()
  assert.equal(await back(), false)
  await viewer.waitFor({ state: 'hidden' })
  assert.equal(await items.count(), 2)
  assert.equal(rows().size, 0)
  assert.equal(queued, 0)
  assert.equal(delivered, 0)
  await items.first().click()
  await page.getByTestId('mobile-capture-retake-selected-btn').click()
  await page.getByText(/已完成重拍，其他原件顺序不变/).first().waitFor()
  assert.notEqual(await photo(0).getAttribute('src'), originalUrl)
  await page.getByTestId('mobile-capture-tab-attachments').click()
  await button('查看第 1 项原件预览').click()
  await button('保留').click()
  await page.getByTestId('mobile-capture-tab-note').click()
  console.log('PASS local thumbnails, full image, zoom, paging, back out of removal, retake and inspect without sending')
  await page.getByTestId('mobile-capture-album-btn').click()
  await page.getByText(/有 1 项未能导入/).waitFor()
  await items.nth(2).waitFor()
  await page.getByTestId('mobile-capture-files-btn').click()
  await page.getByTestId('mobile-capture-files-btn').waitFor()
  await save.click()
  await next.waitFor()
  assert.deepEqual(kinds, ['camera-append', 'camera-retake', 'album-pick', 'file-import'])
  assert.deepEqual(reads, originals.map(file => file.localFileId))
  assert.equal(rows().size, 1)
  const saved = [...rows().values()][0]!
  assert.equal(saved[0]!.input.text, observation)
  await page.reload()
  await button('离线打开').click()
  corrupt = true
  await draft.click()
  await page.getByText(/原件缺失或校验失败/).waitFor()
  assert.equal(await body.count(), 0)
  const safeView = page.getByRole('dialog', { name: '查看已保存版本' })
  await safeView.getByText(observation).waitFor()
  assert.equal(await safeView.getByRole('listitem').count(), 3)
  assert.equal(await back(), false)
  await safeView.waitFor({ state: 'hidden' })
  assert.equal(saved.length, 1)
  corrupt = false
  await draft.click()
  await items.nth(2).waitFor()
  await items.nth(2).click()
  await viewer.locator('img').evaluate(image => (image as HTMLImageElement).decode())
  await viewer.getByRole('button', { name: '移除', exact: true }).click()
  await button('确认移除').waitFor()
  assert.equal(await back(), false)
  await button('保留').waitFor()
  await viewer.getByText('第 3 / 3 项').waitFor()
  assert.equal(await back(), false)
  await viewer.waitFor({ state: 'hidden' })
  assert.equal(await items.count(), 3)
  assert.equal(await body.inputValue(), saved[0]!.input.text)
  assert.equal(saved.length, 1)
  assert.equal(await back(), false)
  await draft.waitFor()
  await draft.click()
  await items.nth(2).waitFor()
  assert.equal(await body.inputValue(), saved[0]!.input.text)
  console.log('PASS back leaves remove confirmation, viewer and clean editor in order, reopening keeps all three originals')
  assert.deepEqual(reads.slice(-3), saved[0]!.input.files.map(file => file.localFileId))
  await body.fill('图文续写')
  await save.click()
  await next.waitFor()
  assert.equal(saved.length, 2)
  assert.deepEqual(saved[0]!.input.files, saved[1]!.input.files)
  assert.equal(saved[1]!.input.text, '图文续写')
  assert.equal(submissions, 7)
  await button('草稿列表').click()
  await page.getByText('找回本机原件', { exact: true }).click()
  await button('扫描本机原件').click()
  const slots = page.getByRole('checkbox')
  await slots.nth(4).waitFor()
  assert(await slots.nth(4).isDisabled())
  await slots.nth(3).check()
  await slots.nth(0).check()
  await button('按选择顺序加入新稿').click()
  await items.nth(1).waitFor()
  assert.equal(await body.inputValue(), '')
  await save.click()
  await next.waitFor()
  assert.equal(rows().size, 2)
  assert.equal(saved.length, 2)
  assert.equal(submissions, 8)
  const imageOperation = randomUUID()
  pending = { operationId: imageOperation, version: 0, missing: [], input: {
    ...saved[1]!.input, expectedVersion: 2, text: '中断时的图文与原件',
  } }
  await page.reload()
  await button('离线打开').click()
  await draft.click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText('中断时的图文与原件').waitFor()
  assert.equal(await dialog.getByRole('listitem').count(), 3)
  corrupt = true
  await button('确认保存到本机').click()
  await page.getByText(/原件缺失或校验失败/).waitFor()
  assert.equal(submissions, 8)
  await safeView.getByText('图文续写').waitFor()
  assert.equal(await back(), false)
  await safeView.waitFor({ state: 'hidden' })
  assert.equal(saved.length, 2)
  corrupt = false
  await draft.click()
  await button('确认保存到本机').click()
  await items.nth(2).waitFor()
  assert.equal(await body.inputValue(), '中断时的图文与原件')
  assert.equal(saved[2]!.operationId, imageOperation)
  assert.deepEqual(saved[2]!.input.files, saved[1]!.input.files)
  assert.equal(submissions, 9)
  await button('草稿列表').click()
  await draft.waitFor()
  assert.equal(await button('发送草稿 1').count(), 0)
  assert.equal(queued, 0)
  await button('安排发送草稿 1').click()
  await dialog.getByText('中断时的图文与原件').waitFor()
  assert.equal(await dialog.getByRole('listitem').count(), 3)
  let allowGrant!: () => void
  pendingGrant = new Promise<void>(resolve => { allowGrant = resolve })
  const checking = page.getByRole('dialog', { name: '正在核验本机身份' })
  // Check the same JS turn, before the bridge can settle. A later modal
  // would leave the old send confirmation interactive for at least one frame.
  assert(await page.evaluate(() => {
    window.dispatchEvent(new Event('pageshow'))
    const shield = document.querySelector('dialog[aria-label="正在核验本机身份"]')
    return shield?.matches(':modal') && shield.contains(document.activeElement) &&
      [[1, 1], [innerWidth - 2, innerHeight - 2]].every(([x, y]) => shield.contains(document.elementFromPoint(x!, y!)))
  }))
  await page.keyboard.press('Escape')
  assert(await checking.isVisible())
  assert.equal(await button('加入待发').isVisible(), false)
  assert.equal(queued, 0)
  pendingGrant = undefined
  allowGrant()
  await checking.waitFor({ state: 'hidden' })
  await dialog.getByText('中断时的图文与原件').waitFor()
  assert.equal(await dialog.getByRole('listitem').count(), 3)
  assert.equal(queued, 0)
  console.log('PASS foreground grant read covered the pending confirmation synchronously, Escape did not reveal it')
  assert.equal(await back(), false)
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(queued, 0)
  await button('安排发送草稿 1').click()
  await button('加入待发').click()
  await page.getByText('第 3 版已加入待发', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('记录 ID').count(), 0)
  assert.equal(delivered, 0)
  assert.equal(queued, 1)
  await noOverflow()
  console.log('PASS local-only save, cancelled enqueue, explicit offline opt-in and no fabricated success')
  const localVersion = button('查看本机版本')
  const localDialog = page.getByRole('dialog', { name: '本机发送版本' })
  const statusFilter = page.getByLabel('筛选发送状态')
  await handsetLayout(page, 'pending')
  await button('查看发送记录').click()
  await localVersion.waitFor()
  await statusFilter.selectOption('pending')
  await handsetLayout(page, 'history')
  await localVersion.click()
  assert.equal(await button('核对并重试').count(), 0)
  await localDialog.getByText('中断时的图文与原件', { exact: true }).waitFor()
  assert.equal(await localDialog.getByRole('listitem').count(), 3)
  assert.deepEqual(await localDialog.locator('bdi').allTextContents(), saved[2]!.input.files.map(file => file.name))
  assert.deepEqual(await localDialog.locator('li code').allTextContents(), saved[2]!.input.files.map(file => file.sha256))
  await noOverflow()
  assert.equal(await back(), false)
  await localDialog.waitFor({ state: 'hidden' })
  assert.equal(await statusFilter.inputValue(), 'pending')
  assert(await localVersion.evaluate(element => document.activeElement === element))
  assert.equal(queued, 1)
  assert.equal(delivered, 0)
  assert.equal(submissions, 9)
  console.log('PASS offline delivery detail kept its three local originals, pending filter and focus without retrying')
  await button('返回账号').click()
  await button('登录').click()
  const retryItem = button('核对并重试')
  await button('查看发送记录').click()
  await statusFilter.selectOption('pending')
  await retryItem.click()
  await dialog.getByText('中断时的图文与原件').waitFor()
  await button('重试此版本').waitFor()
  assert.equal(await dialog.getByRole('listitem').count(), 3)
  await noOverflow()
  assert.equal(await back(), false)
  await dialog.waitFor({ state: 'hidden' })
  assert(await retryItem.evaluate(element => document.activeElement === element))
  assert.equal(await statusFilter.inputValue(), 'pending')
  assert.equal(delivered, 0)
  assert.equal(attempts.length, 0)
  await retryItem.click()
  await button('重试此版本').click()
  await page.getByRole('alert').filter({ hasText: '尚未收到完整确认' }).waitFor()
  await retryItem.waitFor()
  assert.equal(await statusFilter.inputValue(), 'pending')
  assert.deepEqual(attempts, [imageOperation])
  assert.equal(delivered, 0)
  await statusFilter.selectOption('all')
  await retryItem.waitFor()
  console.log('PASS pending retry preview pinned its version and three originals, cancelled without sending and restored focus')
  await button('发送草稿 1').click()
  await dialog.getByText('中断时的图文与原件').waitFor()
  assert.equal(await dialog.getByRole('listitem').count(), 3)
  await noOverflow()
  assert.equal(await back(), false)
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(delivered, 0)
  await button('发送草稿 1').click()
  await button('重试此版本').click()
  assert.equal(queued, 1)
  await page.getByLabel('记录 ID').waitFor()
  assert.equal(await page.getByLabel('记录 ID').inputValue(), deliveryId)
  assert.deepEqual(attempts, [imageOperation, imageOperation])
  console.log('PASS interrupted retry preserved the pending filter and reused the same original operation')
  const confirmed = page.getByRole('region', { name: '发送记录' })
  await confirmed.getByText('电脑端已确认', { exact: true }).waitFor()
  assert.equal(await retryItem.count(), 0)
  assert.equal(await confirmed.getByLabel('草稿 1 · 第 3 版的记录号').inputValue(), deliveryId)
  await confirmed.getByRole('button', { name: '刷新状态' }).click()
  await confirmed.getByText('电脑端已确认', { exact: true }).waitFor()
  assert.equal(delivered, 1)
  await noOverflow()
  console.log('PASS online manual selection, offline guard, ordered confirmation, back, bound receipt and no overflow')
  await button('查看电脑端记录').click()
  await button('编辑最新正文').click()
  const field = dialog.getByRole('textbox', { name: '新正文', exact: true })
  assert.equal(await field.inputValue(), bodies[0])
  await field.fill('本机稿待合并')
  assert.equal(await back(), false)
  await button('继续编辑').waitFor()
  assert.equal(await field.isDisabled(), true)
  assert.equal(await field.inputValue(), '本机稿待合并')
  await button('继续编辑').click()
  assert(await field.evaluate(el => document.activeElement === el))
  await field.fill(bodies[0]!)
  await button('关闭对话框').click()
  await dialog.waitFor({ state: 'hidden' })
  await button('查看电脑端记录').click()
  await button('编辑最新正文').click()
  await field.fill('本机稿待合并')
  assert.equal(await button('继续编辑').count(), 0)
  assert.equal(await back(), false)
  await button('继续编辑').click()
  assert.equal(await field.inputValue(), '本机稿待合并')
  await button('发送正文修改').click()
  await button('刷新电脑端版本后再合并').click()
  await dialog.getByText('本机稿待合并', { exact: true }).waitFor()
  assert.equal(await back(), false)
  await dialog.waitFor({ state: 'hidden' })
  await statusFilter.selectOption('edits')
  await confirmed.getByText('正文冲突，待手工合并').waitFor()
  assert.equal(await confirmed.getByText('本机稿待合并').count(), 0)
  await tab('查找').click()
  await keyword.fill(deliveryId)
  await openLatest.click()
  await versions.getByText(bodies[1]!, { exact: true }).waitFor()
  assert.equal(await recordNumber.inputValue(), deliveryId)
  await button('核对本机回执').click()
  await dialog.getByText('本机稿待合并', { exact: true }).waitFor()
  assert.equal(editCalls, 1)
  assert.equal(delivered, 1)
  await button('手工合并正文').click()
  const merge = dialog.getByRole('textbox', { name: '合并后的正文', exact: true })
  assert.equal(await merge.inputValue(), bodies[1])
  await merge.fill(bodies[2]!)
  readUnavailable = true
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  const mergeLock = page.getByRole('dialog', { name: '暂时无法核验本机身份' })
  await mergeLock.waitFor()
  await page.evaluate(() => window.dispatchEvent(new Event('eln-device-back', { cancelable: true })))
  assert.equal(await merge.isVisible(), false)
  readUnavailable = false
  await button('重新核验').click()
  await mergeLock.waitFor({ state: 'hidden' })
  assert.equal(await merge.inputValue(), bodies[2])
  assert.equal(await button('发送合并正文').isEnabled(), false)
  await dialog.getByRole('checkbox').check()
  await noOverflow()
  const readsBeforeSend = confirmedReads
  await button('发送合并正文').click()
  try {
    await dialog.getByText('正在读取电脑端记录…', { exact: true }).waitFor()
    assert.equal(await dialog.getByLabel('电脑端版本').count(), 0)
  } finally { releaseHistory() }
  for (const [index, fault] of readFaults.entries()) {
    await dialog.getByText('无法核实记录内容，已停止显示。', { exact: true }).waitFor()
    assert.equal(injected, index + 1, fault)
    assert.equal(confirmedReads, readsBeforeSend + injected, fault)
    assert.equal(await dialog.getByLabel('电脑端版本').count(), 0, fault)
    assert.equal(await dialog.getByText('替换了已核实正文').count(), 0, fault)
    assert.equal(editCalls, 2, fault)
    await button('重新读取').click()
  }
  await dialog.getByRole('option', { name: '第 3 版（最新）', exact: true }).waitFor({ state: 'attached' })
  assert.equal(confirmedReads, readsBeforeSend + readFaults.length + 1)
  console.log('PASS held save rejected eight invalid histories, recovered on explicit reread without another submission')
  await button('编辑最新正文').waitFor()
  await dialog.getByText(bodies[2]!, { exact: true }).waitFor()
  await dialog.getByLabel('电脑端版本').selectOption('0')
  await dialog.getByText(bodies[0]!, { exact: true }).waitFor()
  const countBeforeCompare = confirmedReads
  await button('编辑最新正文').click()
  const unsentBody = '不提交的手机修订'
  await field.fill(unsentBody)
  await button('对比两版正文').click()
  const before = dialog.getByRole('region', { name: '第 2 版正文' })
  const after = dialog.getByRole('region', { name: '第 3 版正文' })
  assert.equal(await before.textContent(), bodies[1])
  assert.equal(await after.textContent(), bodies[2])
  assert.equal(await field.isVisible(), false)
  assert.equal(await button('发送正文修改').count(), 0)
  await noOverflow()
  assert.equal(await back(), false)
  assert(await button('对比两版正文').evaluate(el => el === document.activeElement))
  assert.equal(await field.inputValue(), unsentBody)
  assert.equal(await dialog.getByLabel('电脑端版本').inputValue(), '0')
  assert.equal(confirmedReads, countBeforeCompare)
  assert.equal(editCalls, 2)
  assert.equal(await back(), false)
  await button('继续编辑').click()
  assert(await field.evaluate(el => el === document.activeElement))
  await field.fill(bodies[2]!)
  console.log('PASS confirmed history compared in place, kept local edits, selection and focus without another read or send')
  assert.equal(editCalls, 2)
  assert.equal(await back(), false)
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(delivered, 1)
  assert.equal(saved.length, 3)
  assert.equal(await keyword.inputValue(), deliveryId)
  assert(await openLatest.evaluate(element => document.activeElement === element))
  await tab('实验库').click()
  assert.equal(await statusFilter.inputValue(), 'edits')
  await confirmed.getByText(/没有匹配项/).waitFor()
  await statusFilter.selectOption('all')
  await confirmed.getByText('电脑端已确认', { exact: true }).waitFor()
  console.log('PASS unresolved edit filter and receipt-linked lookup reused the same conflict editor, then cleared on reconciliation')
  console.log('PASS mobile bundle protected unsent input, required explicit three-way merge and kept the first version')
  await localVersion.click()
  await localDialog.getByText('中断时的图文与原件', { exact: true }).waitFor()
  assert.equal(await localDialog.getByText(bodies[2]!, { exact: true }).count(), 0)
  assert.equal(await localDialog.getByRole('listitem').count(), 3)
  assert.equal(await back(), false)
  await localDialog.waitFor({ state: 'hidden' })
  assert.equal(editCalls, 2)
  assert.equal(delivered, 1)
  assert.equal(submissions, 9)
  console.log('PASS the local delivery snapshot survived desktop edits and conflict resolution unchanged')
  unauthorized = true
  await draft.click()
  await page.getByText(/登录已失效/).waitFor()
  assert.equal(await body.count(), 0)
  unauthorized = false
  await button('离线打开').click()
  await draft.click()
  await items.nth(2).waitFor()
  let release!: () => void
  late = new Promise<void>(resolve => { release = resolve })
  await page.getByTestId('mobile-capture-shoot-btn').click()
  await page.getByTestId('mobile-capture-cancel-pending-native-btn').click()
  assert.equal(await body.inputValue(), '中断时的图文与原件')
  release()
  await page.getByText(/登录已失效/).waitFor()
  assert.equal(await body.count(), 0)
  assert.equal(saved.length, 3)
  assert.equal(submissions, 9)
  await button('离线打开').click()
  await draft.click()
  await items.nth(2).waitFor()
  const beforeRemoval = await items.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-testid')))
  await items.nth(1).click()
  await viewer.getByRole('button', { name: '移除', exact: true }).click()
  await button('确认移除').click()
  await viewer.waitFor({ state: 'hidden' })
  assert.deepEqual(await items.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-testid'))),
    [beforeRemoval[0], beforeRemoval[2]])
  assert(await items.nth(1).evaluate(node => node === document.activeElement))
  assert.equal(await body.inputValue(), '中断时的图文与原件')
  assert.equal(saved[2]!.input.files.length, 3)
  assert.equal(submissions, 9)
  assert.equal(delivered, 1)
  console.log('PASS removing one of three originals preserved order, focus, text and the prior local version without sending')
  await body.fill('临时核验失败时保留这段未保存的输入')
  await items.first().click()
  await viewer.waitFor()
  readUnavailable = true
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  const screenLock = page.getByRole('dialog', { name: '暂时无法核验本机身份' })
  await screenLock.waitFor()
  assert.equal(await viewer.count(), 0)
  await page.keyboard.press('Escape')
  assert(await screenLock.evaluate(el => el.matches(':modal') && el.contains(document.activeElement) &&
    [[1, 1], [innerWidth - 2, innerHeight - 2]].every(([x, y]) => el.contains(document.elementFromPoint(x!, y!)))))
  assert.equal(await body.isVisible(), false)
  readUnavailable = false
  await button('重新核验').click()
  await screenLock.waitFor({ state: 'hidden' })
  assert.equal(await body.inputValue(), '临时核验失败时保留这段未保存的输入')
  console.log('PASS transient credential read shields unsaved text, blocks Escape and restores only after verification')
  generation = randomUUID()
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await page.getByText(/登录已失效/).waitFor()
  assert.equal(await body.count(), 0)
  assert.equal(delivered, 1)
  assert.equal(submissions, 9)
  console.log('PASS stale native session closes the idle editor on foreground return without another submission')
  assert.equal(searches, 3)
  assert.equal(catalogReads, 1)
  assert.equal(latestReads.length, 2)
  assert.deepEqual(problems, [])
  console.log('PASS synthetic camera, retake, partial picker, cancel, ordered native IDs, damaged bytes blocked, reopen and v2')
  console.log('PASS Edge Android bundle with synthetic native methods: offline text, two drafts, cold reopen, v2, interrupted v3, back, account switch and stale save')
} finally { await browser.close() }
