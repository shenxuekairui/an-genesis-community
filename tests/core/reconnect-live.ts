import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { buffer } from 'node:stream/consumers'
import { Check } from '@sinclair/typebox/value'
import { expect, type Download, type Locator, type Page, type Request, type Response } from '@playwright/test'
import { sourceReceipt, type SourceReceipt } from '../../contracts/core.ts'
import { recordDetail, recordReceipt, type RecordReceipt } from '../../contracts/records.ts'
import { isPinnedSource, isSourcePage } from '../../contracts/source-catalog.ts'

const caption = '合成手记 · 三份附件断网续传'
const filename = 'reconnect.txt'
const originals = ['A', 'B', 'C'].map(slot => Buffer.from('synthetic original ' + slot + '\n'))
const hashes = originals.map(bytes => createHash('sha256').update(bytes).digest('hex'))
const sources = '/api/v1/sources'
const records = '/api/v1/records'
const upload = /^\/api\/v1\/sources\/[0-9a-f-]{36}\/files\/[0-9a-f-]{36}$/
const ready = '已准备离线页面'
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const tab = (page: Page, name: string) => button(page.getByRole('navigation', { name: '实验手记' }), name)
const queue = (page: Page) => page.getByRole('region', { name: '待续传', exact: true })

// Install before the session client captures fetch. Let the second PUT finish
// on the real server, consume its body, then lose just that reply when the
// browser goes offline. No response is fabricated or sent through a test API.
async function interrupt(first: Page) {
  await first.addInitScript((pattern: string) => {
    const slot = new RegExp(pattern)
    const send = window.fetch.bind(window)
    let successes = 0
    window.fetch = async (input, init) => {
      const response = await send(input, init)
      if (init?.method === 'PUT' && response.status === 200 &&
          slot.test(new URL(response.url).pathname) && ++successes === 2) {
        window.fetch = send
        await response.arrayBuffer()
        if (navigator.onLine) await new Promise<void>(resolve =>
          window.addEventListener('offline', () => resolve(), { once: true }))
        throw new TypeError('Network interrupted')
      }
      return response
    }
  }, upload.source)
  await first.reload()
  await first.getByText(ready, { exact: true }).waitFor()
  await first.locator('[data-capture-action="file"]').click()
  await first.getByLabel('文字说明或粘贴内容').fill(caption)
  await first.getByTestId('capture-files-input').setInputFiles(originals.map(bytes => ({
    name: filename, mimeType: 'text/plain', buffer: bytes,
  })))
  await expect(first.locator('[data-capture-item-id]')).toHaveCount(3)
  await button(first, '保存草稿').click()
  await first.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  await button(first, '新建手记并同步').click()

  let uploads = 0
  const [second] = await Promise.all([
    first.waitForResponse(r => r.request().method() === 'PUT' && upload.test(new URL(r.url()).pathname) && ++uploads === 2),
    button(first, '确认同步').click(),
  ])
  assert.equal(second.status(), 200)
  const receipt: unknown = await second.json()
  assert(Check(sourceReceipt, receipt) && receipt.version === 1)
  assert.deepEqual(receipt.files.map(f => f.state), ['verified', 'verified', 'pending'])
  assert(second.url().endsWith(sources + '/' + receipt.sourceId + '/files/' + receipt.files[1]!.fileId))
  await first.context().setOffline(true)
  await first.getByText('离线 · 请先保存本机', { exact: true }).waitFor()
  // Stop foreground retries through the visible control before unloading.
  // Local knowledge is still one of three, while the server has two of three.
  await button(first, '取消本次发送').click()
  await first.getByText('当前仍有 2 项附件等待上传核验，可手动触发重试同步。', { exact: true }).waitFor()
  assert((await first.reload())?.fromServiceWorker())
  return receipt
}

async function pending(first: Page) {
  await tab(first, '待续传').click()
  const row = queue(first).getByRole('listitem')
  await expect(row).toHaveCount(1)
  await expect(row).toContainText('实验手记 · 版本 1（最新版 1）')
  await expect(row).toContainText(caption)
  await expect(row).toContainText('3 份原件 · 0 个外部位置')
  await expect(row).toContainText('已收到部分来源回执，完整同步尚未确认。')
  const draft = await row.locator('bdi').innerText()
  assert(draft)
  return draft
}

async function resume(first: Page, draft: string, lost: SourceReceipt) {
  await first.context().setOffline(false)
  await button(first, '重新验证登录').click()
  await first.getByText(ready, { exact: true }).waitFor()
  assert.equal(await pending(first), draft)
  await button(queue(first), '核实并续传').click()
  const dialog = first.getByRole('dialog', { name: '核实并续传' })
  await expect(dialog).toContainText(draft)
  await expect(dialog).toContainText(caption)
  const [checked, created] = await Promise.all([
    first.waitForResponse(r => r.url().endsWith(sources + '/' + lost.sourceId + '/receipt?version=1')),
    first.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(records)),
    button(dialog, '确认续传').click(),
  ])
  assert.equal(checked.status(), 200)
  assert.deepEqual(await checked.json(), lost)
  assert.equal(created.status(), 201)
  const note: unknown = await created.json()
  assert(Check(recordReceipt, note) && note.version === 1 && !note.runId)
  await queue(first).getByText('已核实同步，其他版本未改动。').waitFor()
  await queue(first).getByText('暂无待续传版本。').waitFor()
  await first.reload()
  await first.getByText(ready, { exact: true }).waitFor()
  await tab(first, '待续传').click()
  await queue(first).getByText('暂无待续传版本。').waitFor()
  return note
}

async function read(page: Page, path: string, control: Locator): Promise<Response> {
  const [result] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'GET' && r.url().endsWith(path)),
    control.click(),
  ])
  assert.equal(result.status(), 200)
  return result
}

async function openSources(page: Page) {
  const reply = await read(page, sources + '?limit=20', tab(page, '来源库'))
  const listing: unknown = await reply.json()
  assert(isSourcePage(listing, { limit: 20 }) && listing.nextCursor === null)
  return listing.items
}

async function checkRecords(page: Page, saved?: { note: RecordReceipt, sourceIds: string[] }) {
  const reply = await read(page, '/api/v1/catalog/records?limit=20', tab(page, '记录与日历'))
  const { items, nextCursor, totalMatched, distinctRunCount } = await reply.json()
  assert.equal(nextCursor, null)
  assert.equal(distinctRunCount, 0)
  assert.equal(totalMatched, saved ? 1 : 0)
  assert.equal(items.length, totalMatched)
  const catalog = page.getByTestId('catalog-workspace')
  await expect(catalog).toBeVisible()
  const rows = catalog.getByRole('button', { name: /打开详情/ })
  await expect(rows).toHaveCount(totalMatched)
  if (!saved) return
  const row: unknown = items[0].record
  assert(Check(recordDetail, row) && row.kind === 'note' && row.body === caption)
  const { recordId, revisionId, version } = row
  assert.deepEqual({ recordId, revisionId, version }, saved.note)
  assert.deepEqual(row.sourceRefs, saved.sourceIds.map(sourceId => ({ sourceId, version: 1 })))
  await expect(rows).toHaveAccessibleName(new RegExp(caption))
  await rows.click()
  await expect(catalog.getByLabel('自由正文', { exact: true })).toHaveValue(caption)
}

async function checkPeer(peer: Page, lost: SourceReceipt, note?: RecordReceipt) {
  const items = await openSources(peer)
  assert.equal(items.length, 2)
  const text = items.find(row => row.source.kind === 'text')
  assert(text?.source.kind === 'text' && text.source.text === caption && text.version === 1)
  const managed = items.find(row => row.sourceId === lost.sourceId)
  assert(managed?.source.kind === 'managed' && managed.version === 1)
  assert.deepEqual(managed.files, note ? lost.files.map(file => ({ ...file, state: 'verified' })) : lost.files)
  const shelf = peer.getByRole('region', { name: '来源库', exact: true })
  const reply = await read(peer, sources + '/' + lost.sourceId + '?version=1',
    shelf.getByRole('button', { name: /reconnect\.txt.*3 份原件/ }))
  const row: unknown = await reply.json()
  assert(isPinnedSource(row, { sourceId: lost.sourceId, version: 1 }) && row.source.kind === 'managed')
  assert.deepEqual(row.files, managed.files)
  assert.deepEqual(row.source.files.map(file => [file.name, file.bytes, file.sha256]),
    originals.map((bytes, i) => [filename, bytes.length, hashes[i]]))

  const detail = peer.getByRole('dialog', { name: '来源详情' })
  const slots = detail.getByRole('listitem').filter({ hasText: filename })
  await expect(slots).toHaveCount(3)
  for (const i of [2, 0, 1]) {
    const slot = slots.nth(i)
    const sha = hashes[i]!
    const verified = row.files[i]!.state === 'verified'
    await expect(slot).toContainText(sha)
    await expect(slot).toContainText(verified ? '已核验' : '待上传')
    const get = button(slot, '下载附件 ' + (i + 1))
    await expect(get).toHaveCount(verified ? 1 : 0)
    if (!note) continue
    const [download]: [Download, Response] = await Promise.all([
      peer.waitForEvent('download'), read(peer, '/api/v1/files/' + row.files[i]!.fileId + '/content', get),
    ])
    try {
      assert.equal(download.suggestedFilename(), 'an-genesis-' + (i + 1) + '-' + sha.slice(0, 12) + '.txt')
      assert.deepEqual(await buffer(await download.createReadStream()), originals[i])
    } finally { await download.delete() }
  }
  await button(detail, '关闭对话框').click()
  await checkRecords(peer, note && { note, sourceIds: [text.sourceId, lost.sourceId] })
  return text.sourceId
}

export async function reconnectChecks(first: Page, peer: Page, other: Page) {
  const trail: string[] = []
  function observe(request: Request) {
    const { pathname, search } = new URL(request.url())
    const method = request.method()
    if ((method === 'POST' && (pathname === sources || pathname === records)) ||
        (method === 'PUT' && upload.test(pathname)) ||
        (method === 'GET' && pathname.startsWith(sources + '/') && pathname.endsWith('/receipt'))) {
      trail.push(method + ' ' + pathname + search)
    }
  }
  first.on('request', observe)
  try {
    const lost = await interrupt(first)
    const draft = await pending(first)
    await expect(button(queue(first), '核实并续传')).toBeDisabled()
    const textId = await checkPeer(peer, lost)
    const puts = lost.files.map(file => 'PUT ' + sources + '/' + lost.sourceId + '/files/' + file.fileId)
    const initial = ['POST ' + sources, 'POST ' + sources, puts[0], puts[1]]
    assert.deepEqual(trail, initial)

    const note = await resume(first, draft, lost)
    assert.deepEqual(trail, [...initial, 'GET ' + sources + '/' + textId + '/receipt?version=1',
      'GET ' + sources + '/' + lost.sourceId + '/receipt?version=1', puts[2], 'POST ' + records])
    await peer.reload()
    await peer.getByText(ready, { exact: true }).waitFor()
    assert.equal(await checkPeer(peer, lost, note), textId)

    assert.deepEqual(await openSources(other), [])
    await other.getByText('本页暂无来源。', { exact: true }).waitFor()
    await checkRecords(other)
    await tab(other, '待续传').click()
    await queue(other).getByText('暂无待续传版本。').waitFor()
    console.log('PASS lost second reply, offline reload, only third slot uploaded on resume, one note, ordered bytes and isolation')
  } finally {
    first.off('request', observe)
    await first.context().setOffline(false)
  }
}
