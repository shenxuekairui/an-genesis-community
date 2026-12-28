import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { Check } from '@sinclair/typebox/value'
import { expect, type Locator, type Page } from '@playwright/test'
import { sourceReceipt } from '../../contracts/core.ts'
import { isPinnedSource } from '../../contracts/source-catalog.ts'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const shelf = (page: Page) => page.getByRole('region', { name: '来源库' })

// Only a directory made inside the live test's own temporary root may be selected.
export async function directoryChecks(root: string, first: Page, peer: Page, other: Page) {
  const folder = 'NMR_L18'
  const originals = new Map([['NMR_L18/1/fid', 'synthetic-A'], ['NMR_L18/2/fid', 'synthetic-B']])
  await mkdir(join(root, folder))
  for (const [relative, text] of originals) {
    await mkdir(join(root, folder, relative.split('/')[1]!))
    await writeFile(join(root, relative), text, { flag: 'wx' })
  }
  await first.context().setOffline(true)
  await first.getByText('离线 · 请先保存本机', { exact: true }).waitFor()
  await first.locator('[data-capture-action="file"]').click()
  const input = first.getByTestId('capture-directory-input')
  await expect(input).toHaveJSProperty('webkitdirectory', true)
  await expect(button(first, '选择文件夹')).toBeEnabled()
  const [picker] = await Promise.all([first.waitForEvent('filechooser'), button(first, '选择文件夹').click()])
  await expect(input).toHaveAttribute('data-pick-token', /[0-9]+/)
  await picker.setFiles(join(root, folder))
  async function checkDraft() {
    for (const path of originals.keys()) await expect(first.getByText(path, { exact: false }).first()).toBeVisible()
  }
  async function save() {
    await button(first, '保存草稿').click()
    await first.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  }
  async function reopen() {
    await button(first, '本机草稿').click()
    await first.getByRole('button', { name: /草稿 .*版本/ }).click()
    await checkDraft()
  }
  await checkDraft()
  await save()
  assert((await first.reload())?.fromServiceWorker())
  await reopen()
  await first.getByLabel('文字说明或粘贴内容').fill('同名原件目录 · 合成记录')
  await save()
  await first.context().setOffline(false)
  await button(first, '重新验证登录').click()
  await first.getByText('已准备离线页面', { exact: true }).waitFor()
  await reopen()
  await button(first, '新建手记并同步').click()
  const [reply] = await Promise.all([
    first.waitForResponse(r => r.url().endsWith('/api/v1/sources') && r.request().method() === 'POST' &&
      r.request().postDataJSON().kind === 'managed'),
    button(first, '确认同步').click(),
  ])
  assert.equal(reply.status(), 201)
  const receipt: unknown = await reply.json()
  assert(Check(sourceReceipt, receipt) && receipt.files.length === 2)
  await first.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
  await button(peer, '来源库').click()
  const [response] = await Promise.all([
    peer.waitForResponse(r => r.url().endsWith('/sources/' + receipt.sourceId + '?version=1')),
    shelf(peer).getByRole('button', { name: /fid.*2 份原件/ }).click(),
  ])
  const row: unknown = await response.json()
  assert(isPinnedSource(row, { sourceId: receipt.sourceId, version: 1 }) && row.source.kind === 'managed')
  assert.equal(row.files.length, 2)
  const detail = peer.getByRole('dialog', { name: '来源详情' })
  const seen = new Set<string>()
  for (const [index, file] of row.source.files.entries()) {
    const path = file.relativePath
    assert(path && originals.has(path) && !seen.has(path))
    seen.add(path)
    assert.equal(file.name, 'fid')
    assert.equal(file.capturedAt, undefined)
    const hash = createHash('sha256').update(originals.get(path)!).digest('hex')
    assert.equal(file.sha256, hash)
    assert.equal(row.files[index]!.state, 'verified')
    const item = detail.getByRole('listitem').filter({ hasText: path })
    await expect(item).toContainText(hash)
    await expect(item).toContainText(row.files[index]!.fileId)
  }
  await button(detail, '查看来源追溯').click()
  const targets = detail.getByRole('navigation', { name: '可切换追溯目标' })
  for (const path of originals.keys()) await expect(targets).toContainText(path)
  await button(detail, '关闭对话框').click()
  await shelf(peer).locator('summary').filter({ hasText: '粘贴路径核对原件' }).click()
  const paste = shelf(peer).getByLabel('待核对路径')
  await paste.fill('fid\n"NMR_L18\\2\\fid"\nNMR_L18/3/fid\n../fid')
  await button(shelf(peer), '核对路径').click()
  const byLine = (n: number) => shelf(peer).getByRole('group', { name: new RegExp('^第 ' + n + ' 行') })
  await expect(byLine(1).getByRole('radio')).toHaveCount(2)
  await expect(button(byLine(1), '确认并打开来源')).toBeDisabled()
  await expect(byLine(2).getByRole('radio')).toHaveCount(1)
  await expect(byLine(3)).toContainText('没有对应')
  await expect(byLine(4)).toContainText('路径不可用')
  await button(byLine(1), '暂存待核对').click()
  await expect(byLine(1)).toContainText('已暂存，尚未关联')
  await button(byLine(1), '继续核对').click()
  await byLine(1).getByRole('radio', { name: /NMR_L18\/2\/fid/ }).check()
  await button(byLine(1), '确认并打开来源').click()
  const chosen = row.source.files.findIndex(f => f.relativePath === 'NMR_L18/2/fid')
  const id = row.files[chosen]!.fileId
  await expect(detail.locator('li[aria-current="true"]')).toContainText(id)
  await expect(detail.locator('li[aria-current="true"]')).toContainText(row.source.files[chosen]!.sha256)
  const [fileTrace] = await Promise.all([
    peer.waitForResponse(r => r.url().endsWith('/api/v1/trace/file/' + id + '?version=1')),
    button(detail, '查看来源追溯').click(),
  ])
  assert.equal(fileTrace.status(), 200)
  assert.deepEqual((await fileTrace.json()).root, { kind: 'file', id, version: 1 })
  await button(detail, '关闭对话框').click()
  await button(shelf(peer), '清空核对').click()
  await expect(paste).toHaveValue('')
  await stageExternal(peer, paste)
  await orderedPhotos(first, peer)
  await button(other, '来源库').click()
  await expect(shelf(other)).toContainText('本页暂无来源')
  console.log('目录回放通过 · 离线重开、同名原件、逐行暂存、文件追溯、多图重排与登记时间、换号隔离')
}

export async function orderedPhotos(first: Page, peer: Page) {
  // A fresh editor, distinct from the directory draft already saved twice.
  await first.reload()
  await first.getByText('已准备离线页面', { exact: true }).waitFor()
  const name = 'station.png'
  const originals = await Promise.all(['#3355aa', '#229955'].map(background =>
    sharp({ create: { width: 2, height: 2, channels: 3, background } }).png().toBuffer()))
  await first.context().setOffline(true)
  await first.getByText('离线 · 请先保存本机', { exact: true }).waitFor()
  await first.locator('[data-capture-action="file"]').click()
  await first.getByTestId('capture-files-input').setInputFiles(originals.map(buffer => ({
    name, buffer, mimeType: 'image/png',
  })))
  const cards = first.locator('[data-capture-item-id]')
  await expect(cards).toHaveCount(2)
  // The time follows the bytes through a reorder and a second offline edit.
  const captures = ['2025-12-20T23:59:45', '2025-12-21T00:01:05']
  for (const [i, stamp] of captures.entries()) {
    const prefix = '第 ' + (i + 1) + ' 项'
    await button(first, prefix + '采集时间').click()
    await first.getByLabel(prefix + '采集日期和时间', { exact: true }).fill(stamp)
    await first.getByLabel(prefix + '采集时区', { exact: true }).selectOption('+08:00')
    await expect(cards.nth(i).locator('time')).toHaveAttribute('datetime', stamp + '+08:00')
    await button(first, prefix + '采集时间').click()
  }
  const reordered = captures.reverse().map(stamp => stamp + '+08:00')
  async function checkTimes() {
    await expect(cards).toHaveCount(2)
    for (const [i, expected] of reordered.entries()) {
      await expect(cards.nth(i).locator('time')).toHaveAttribute('datetime', expected)
    }
  }
  const second = await cards.nth(1).getAttribute('data-capture-item-id')
  assert(second)
  await button(first, '上移第 2 项：' + name).click()
  await expect(cards.first()).toHaveAttribute('data-capture-item-id', second)
  await checkTimes()
  await button(first, '保存草稿').click()
  await first.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  assert((await first.reload())?.fromServiceWorker())
  await button(first, '本机草稿').click()
  const draft = first.getByRole('button', { name: /草稿 .*版本 1$/ })
  const id = await draft.locator('bdi').innerText()
  assert(id)
  await draft.click()
  await checkTimes()
  await first.getByLabel('文字说明或粘贴内容').fill('合成站点 · 观测跨午夜')
  await button(first, '保存草稿').click()
  await first.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  await first.context().setOffline(false)
  await button(first, '重新验证登录').click()
  await first.getByText('已准备离线页面', { exact: true }).waitFor()
  await button(first, '本机草稿').click()
  const edited = first.getByRole('button', { name: /草稿 .*版本 2$/ }).filter({ hasText: id })
  await edited.click()
  await checkTimes()
  await button(first, '新建手记并同步').click()
  const [reply] = await Promise.all([
    first.waitForResponse(r => r.url().endsWith('/api/v1/sources') && r.request().method() === 'POST' &&
      r.request().postDataJSON().kind === 'managed'),
    button(first, '确认同步').click(),
  ])
  const receipt: unknown = await reply.json()
  assert(Check(sourceReceipt, receipt) && receipt.files.length === 2 && receipt.version === 1)
  await first.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
  await button(peer, '来源库').click()
  const [read] = await Promise.all([
    peer.waitForResponse(r => r.url().endsWith('/sources/' + receipt.sourceId + '?version=1')),
    shelf(peer).getByRole('button', { name: /station\.png.*2 份原件/ }).click(),
  ])
  const detail: unknown = await read.json()
  assert(isPinnedSource(detail, { sourceId: receipt.sourceId, version: 1 }) && detail.source.kind === 'managed')
  const dialog = peer.getByRole('dialog', { name: '来源详情' })
  await expect(dialog).toContainText('来源登记时间')
  await expect(dialog.locator('time')).toHaveCount(3)
  await expect(dialog.locator('time').first()).toHaveAttribute('datetime', detail.createdAt)
  const items = dialog.getByRole('listitem')
  await expect(items).toHaveCount(2)
  for (const [position, file] of detail.source.files.entries()) {
    const bytes = originals[1 - position]!
    const id: string = receipt.files[position]!.fileId
    assert.equal(file.capturedAt, reordered[position])
    assert.equal(file.sha256, createHash('sha256').update(bytes).digest('hex'))
    assert.equal(detail.files[position]!.fileId, id)
    const item = items.nth(position)
    await expect(item).toContainText('原件顺序 ' + (position + 1) + ' / 2')
    await expect(item.locator('time')).toHaveAttribute('datetime', reordered[position]!)
    await expect(item).toContainText(id)
    const [content] = await Promise.all([
      peer.waitForResponse(r => r.url().endsWith('/files/' + id + '/content')),
      button(item, '查看原图').click(),
    ])
    assert.deepEqual(await content.body(), bytes)
    await expect(item.getByRole('link', { name: '下载原图' })).toBeVisible()
    await button(item, '关闭原图').click()
  }
  await button(dialog, '关闭对话框').click()
  return detail
}

async function stageExternal(peer: Page, paste: Locator) {
  const locator = '合成目录/2/fid'
  const device = '合成仪器乙'
  const writes: string[] = []
  const watch = (request: import('@playwright/test').Request) => {
    if (request.method() === 'POST' && /\/api\/v1\/(?:sources|record-commands)$/.test(request.url())) {
      writes.push(new URL(request.url()).pathname)
    }
  }
  peer.on('request', watch)
  await paste.fill('合成仪器甲::合成目录/1/fid\n' + device + '::' + locator + '\n../fid')
  await button(shelf(peer), '核对路径').click()
  const row = shelf(peer).getByRole('group', { name: /^第 2 行/ })
  await button(row, '暂存为未关联的本机草稿').click()
  await expect(row).toContainText('未上传或关联')
  const localId = await row.getByRole('status').locator('code').textContent()
  assert(localId)
  await button(peer, '本机草稿').click()
  await peer.getByRole('button', { name: new RegExp(localId) }).click()
  await expect(peer.getByText(locator, { exact: true })).toBeVisible()
  await expect(peer.getByText('合成目录/1/fid', { exact: true })).toHaveCount(0)
  await button(peer, '关联已有记录').click()
  const picker = peer.getByRole('dialog', { name: '关联已有记录' })
  await picker.getByRole('checkbox', { name: /同名原件目录/ }).check()
  await button(picker, '核对已选记录').click()
  await expect(picker).toContainText('手记 · 版本 1')
  assert.deepEqual(writes, [])
  peer.off('request', watch)
  const post = (path: string) => peer.waitForResponse(r =>
    r.request().method() === 'POST' && r.url().endsWith('/api/v1/' + path))
  const [source, linked] = await Promise.all([post('sources'), post('record-commands'),
    button(picker, '确认关联并同步').click()])
  assert.equal(source.status(), 201)
  assert.deepEqual(source.request().postDataJSON(), { kind: 'external', locator, device })
  const receipt: unknown = await source.json()
  assert(Check(sourceReceipt, receipt) && !receipt.files.length)
  assert.equal(linked.status(), 200)
  const command = linked.request().postDataJSON()
  assert.equal(command.action, 'reference')
  assert.equal(command.targets.length, 1)
  assert.equal(command.targets[0].baseVersion, 1)
  assert.deepEqual(command.sourceRefs, [{ sourceId: receipt.sourceId, version: 1 }])
  await peer.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
}
