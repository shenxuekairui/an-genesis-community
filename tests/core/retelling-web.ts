// node tests/core/retelling-web.ts — exclusive synthetic PG host, mounted Web in Edge.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { expect, type Locator, type Page, type Response } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { sourceReceipt, type CreateSource } from '../../contracts/core.ts'
import { id } from '../../contracts/identity.ts'
import { isPinnedSource, isSourcePage } from '../../contracts/source-catalog.ts'
import { withHandoffDesk } from './handoff-web-fixture.ts'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (root: Page | Locator, name: string) => root.getByRole('region', { name, exact: true })
const endpoint = '/api/v1/sources'
const prefix = '合成🧪📄记录\r\n'
const excerpt = 'B 组🧪电位 −1.40 V'
const suffix = '\r\n其余合成文字不在引用范围内'
const parent = { kind: 'text', title: '合成电位原始记录', text: prefix + excerpt + suffix } as const
const text = '合成讨论摘要，B 组电位为 −1.40 V。'
const start = Array.from(prefix).length
const end = start + Array.from(excerpt).length

async function pageOfSources(response: Response) {
  assert.equal(response.status(), 200)
  const data: unknown = await response.json()
  assert(isSourcePage(data, { limit: 20 }) && data.nextCursor === null)
  return data.items
}

async function detail(response: Response, sourceId: string, source: CreateSource) {
  assert.equal(response.status(), 200)
  assert.equal(response.request().method(), 'GET')
  const url = new URL(response.url())
  assert.equal(url.pathname + url.search, endpoint + '/' + sourceId + '?version=1')
  const row: unknown = await response.json()
  assert(isPinnedSource(row, { sourceId, version: 1 }))
  assert.deepEqual(row.source, source)
  assert.deepEqual(row.files, [])
  assert.equal(row.note, null)
  return row
}

await withHandoffDesk(async (page, _data, peer, track) => {
  // Seed just the original through the ordinary API. The signed-in page owns
  // selection, preview, cancellation, creation and every subsequent read.
  const seedKey = randomUUID()
  track(seedKey)
  const seed = await peer.app.inject({
    method: 'POST', url: endpoint, payload: parent,
    headers: { origin: peer.origin, cookie: peer.alpha.cookie, 'x-csrf-token': peer.alpha.csrf,
      'idempotency-key': seedKey },
  })
  assert.equal(seed.statusCode, 201)
  const original: unknown = seed.json()
  assert(Check(sourceReceipt, original) && original.version === 1 && !original.files.length)
  const parentId = original.sourceId
  const expected = { kind: 'text', text, derivedFrom: { sourceId: parentId, version: 1,
    locator: { kind: 'text', start, end } } } as const
  const origin = new URL(page.url()).origin
  const list = () => page.waitForResponse(r => r.request().method() === 'GET' &&
    new URL(r.url()).pathname === endpoint)
  const read = (sourceId: string) => page.waitForResponse(r => r.request().method() === 'GET' &&
    new URL(r.url()).pathname === endpoint + '/' + sourceId)

  // The paged catalog contains source rows. Count individual detail reads
  // separately so an unsolicited parent fetch cannot hide behind a refresh.
  const reads: string[] = []
  const writes: string[] = []
  let modelRequests = 0
  page.on('request', request => {
    const url = new URL(request.url())
    if (/^\/api\/v1\/(ai|jobs)(\/|$)/.test(url.pathname)) modelRequests++
    if (request.method() === 'GET') {
      if (url.pathname.startsWith(endpoint + '/')) reads.push(url.pathname.slice(endpoint.length + 1))
      return
    }
    if (!url.pathname.startsWith('/api/v1/')) return
    writes.push(request.method() + ' ' + url.pathname)
    if (request.method() === 'POST' && url.pathname === endpoint) {
      const key = request.headers()['idempotency-key']
      if (Check(id, key)) track(key)
    }
  })
  const shelf = region(page, '来源库')
  const dialog = page.getByRole('dialog', { name: '来源详情', exact: true })
  const editor = region(dialog, '人工整理')
  const area = editor.getByRole('textbox', { name: '选择原文片段', exact: true })
  const draft = editor.getByRole('textbox', { name: '整理后的文字', exact: true })
  const attribution = region(dialog, '整理自')
  const [listed] = await Promise.all([
    list(), button(page.getByRole('navigation', { name: '实验手记' }), '来源库').click(),
  ])
  const before = await pageOfSources(listed)
  assert.deepEqual(before.find(row => row.sourceId === parentId)?.source, parent)
  const [opened] = await Promise.all([
    read(parentId), shelf.getByRole('button', { name: parent.title }).click(),
  ])
  const first = await detail(opened, parentId, parent)
  await button(editor, '整理为新来源').click()
  await expect(area).toHaveValue(parent.text.replaceAll('\r\n', '\n'))
  await expect(area).toHaveAttribute('aria-readonly', 'true')
  // Native keyboard selection on line two. The textarea normalizes CRLF and
  // its offsets count UTF-16, while the API pins original Unicode code points.
  await area.press('Control+Home')
  await area.press('ArrowDown')
  await area.press('Shift+End')
  await area.press('Delete')
  await area.press('x')
  await expect(area).toHaveValue(parent.text.replaceAll('\r\n', '\n'))
  async function checkEdit() {
    await expect(draft).toHaveValue(text)
    assert.equal(await area.evaluate(el => {
      if (!(el instanceof HTMLTextAreaElement)) throw new Error('Expected a text selection')
      return el.value.slice(el.selectionStart, el.selectionEnd)
    }), excerpt)
  }
  async function preview() {
    await checkEdit()
    await button(editor, '预览整理').click()
    await expect(editor.getByRole('heading', { name: '核对引用与新来源' })).toBeVisible()
    await expect(editor).toContainText('固定引用第 1 版的第 ' + (start + 1) + ' 至 ' + end + ' 个字符')
    await expect(editor.getByRole('group', { name: '引用片段' })).toHaveText(excerpt)
    await expect(editor.getByRole('group', { name: '新来源正文' })).toHaveText(text)
    assert.deepEqual(writes, [])
    assert.deepEqual(reads, [parentId])
  }
  await draft.fill(text)
  await preview()
  await page.context().setOffline(true)
  await expect(button(editor, '确认新建文字来源')).toBeDisabled()
  await expect(editor).toContainText('联网后再确认')
  await button(editor, '返回修改').click()
  await preview()
  await page.context().setOffline(false)
  await expect(button(editor, '确认新建文字来源')).toBeEnabled()
  assert.deepEqual(writes, [])
  await button(editor, '取消整理').click()
  await expect(editor).toContainText('未提交')
  await expect(button(editor, '确认新建文字来源')).toHaveCount(0)
  assert.deepEqual(writes, [])
  await button(editor, '继续整理').click()
  await preview()

  const [created, verified, refreshed] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url() === origin + endpoint),
    page.waitForResponse(r => r.request().method() === 'GET' && new URL(r.url()).pathname.startsWith(endpoint + '/') &&
      new URL(r.url()).pathname !== endpoint + '/' + parentId),
    list(),
    button(editor, '确认新建文字来源').click(),
  ])
  assert.equal(created.status(), 201)
  assert.deepEqual(created.request().postDataJSON(), expected)
  const key = created.request().headers()['idempotency-key']
  assert(Check(id, key) && key !== seedKey, 'Expected a new operation key')
  const receipt: unknown = await created.json()
  assert(Check(sourceReceipt, receipt) && receipt.version === 1 && !receipt.files.length)
  const childId = receipt.sourceId
  assert(!before.some(row => row.sourceId === childId))
  const saved = await detail(verified, childId, expected)
  const after = await pageOfSources(refreshed)
  assert.deepEqual(after.filter(row => row.sourceId !== childId), before)
  assert.deepEqual(after.find(row => row.sourceId === childId)?.source, expected)
  await expect(dialog).toContainText('已新建并核对整理文字')
  await expect(attribution).toContainText('仅作引用，不算独立佐证')
  await expect(button(attribution, '查看引用原文')).toHaveAttribute('aria-expanded', 'false')
  assert.deepEqual(reads, [parentId, childId])
  await button(dialog, '关闭对话框').click()
  await expect(dialog).toBeHidden()

  const child = shelf.getByRole('button', { name: text })
  await expect(child).toContainText('整理文字 · 版本 1')
  const [reopened] = await Promise.all([read(childId), child.click()])
  assert.deepEqual(await detail(reopened, childId, expected), saved)
  await expect(dialog.getByText(text, { exact: true })).toBeVisible()
  await expect(attribution).toContainText('整理自第 1 版原文的第 ' + (start + 1) + ' 至 ' + end + ' 字')
  await expect(dialog).not.toContainText(excerpt)
  await expect(button(attribution, '查看引用原文')).toHaveAttribute('aria-expanded', 'false')
  assert.deepEqual(reads, [parentId, childId, childId])
  const [quoted] = await Promise.all([read(parentId), button(attribution, '查看引用原文').click()])
  assert.deepEqual(await detail(quoted, parentId, parent), first)
  const quote = attribution.locator('blockquote')
  await expect(quote).toBeVisible()
  assert.equal(await quote.textContent(), excerpt)
  await expect(dialog).not.toContainText('其余合成文字')
  await button(attribution, '收起引用原文').click()
  await expect(quote).toHaveCount(0)
  assert.deepEqual(reads, [parentId, childId, childId, parentId])
  assert.deepEqual(writes, ['POST ' + endpoint])
  assert.equal(modelRequests, 0)
})
console.log('PASS synthetic Web — manual retelling, cancellation, fixed Unicode excerpt and on-demand original')
