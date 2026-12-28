import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, type Locator, type Page } from '@playwright/test'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'

const photo = 'S2-08-光照与纸面观察.png'
const remainder = '右下角铅笔编号尚未确认归属'
const note = 'S2 第 08 页 光照与纸面观察\n待核对余段　' + remainder
const projects = ['台灯照度', '纸面反光'] as const
const items = [
  { project: projects[0], kind: 'experiment', date: '2026-12-22', body: '固定高度测量台灯正下方照度为四百勒克斯' },
  { project: projects[0], kind: 'discussion', date: '2026-12-22', body: '讨论决定下次保留窗帘开合状态' },
  { project: projects[1], kind: 'experiment', date: '2026-12-22', body: '同一角度观察两张纸样仅亮面纸出现光斑' },
  { project: projects[1], kind: 'reservation', date: '2026-12-29', body: '预约二号摄影台复核纸面反光' },
] as const

type Entry = { record: RecordDetail, folderIds: string[], countsAsRun: boolean }
type Catalog = { items: Entry[], nextCursor: string | null, distinctRunCount: number, scope: { folderId: string | null } }
const catalog = (page: Page) => page.getByTestId('catalog-workspace')
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const tab = (page: Page, name: string) => catalog(page).getByRole('tab', { name, exact: true })
const row = (page: Page, body: string) => catalog(page).getByTestId('library-record-scroll')
  .locator('[data-record-id]').filter({ hasText: body.slice(0, 10) })
async function choose(control: Locator, text: string) {
  const option = control.getByRole('option').filter({ hasText: text })
  await control.selectOption({ label: (await option.textContent())!.trim() })
}
const post = (page: Page, path: string) => page.waitForResponse(r =>
  r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/' + path)

// Observe only the list fetched by the product as a result of the user's action.
async function observe(page: Page, action: () => Promise<unknown>, folderId: string | null = null) {
  const [response] = await Promise.all([
    page.waitForResponse(r => {
      const url = new URL(r.url())
      // CatalogHost concurrently requests a separate 20-row sidebar.
      return r.request().method() === 'GET' && url.pathname === '/api/v1/catalog/records' && url.searchParams.get('limit') === '50' &&
        url.searchParams.get('folderId') === folderId && !url.searchParams.has('cursor')
    }),
    action(),
  ])
  assert.equal(response.status(), 200)
  const data: Catalog = await response.json()
  assert.equal(data.scope.folderId, folderId)
  assert.equal(data.nextCursor, null)
  assert.equal(new Set(data.items.map(item => item.record.recordId)).size, data.items.length)
  return data
}

async function paper(page: Page) {
  const sheet = await page.context().newPage()
  try {
    await sheet.setViewportSize({ width: 784, height: 1150 })
    await sheet.setContent(await readFile(new URL('../device/S2.html', import.meta.url), 'utf8'))
    for (const { body, project, date } of items) {
      const section = sheet.locator('section').filter({ hasText: project })
      await expect(section.getByText(body, { exact: true })).toBeVisible()
      await expect(section.locator('small').filter({ hasText: date }).first()).toBeVisible()
    }
    await expect(sheet.getByText(remainder, { exact: true })).toBeVisible()
    return await sheet.locator('main').screenshot({ type: 'png' })
  } finally { await sheet.close() }
}

async function capture(page: Page, original: Buffer) {
  await page.locator('[data-capture-action="camera"]').click()
  await page.getByLabel('文字说明或粘贴内容').fill(note)
  await page.getByTestId('capture-files-input').setInputFiles({ name: photo, mimeType: 'image/png', buffer: original })
  await page.getByText(photo, { exact: true }).first().waitFor()
  await button(page, '保存草稿').click()
  await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  await button(page, '新建手记并同步').click()
  const [reply] = await Promise.all([post(page, 'records'), button(page, '确认同步').click()])
  assert.equal(reply.status(), 201)
  const saved: RecordReceipt = await reply.json()
  await page.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
  const initial = await observe(page, () => button(page, '待整理').click())
  assert.equal(initial.items.length, 1)
  const parent = initial.items[0]!.record
  assert.equal(parent.recordId, saved.recordId)
  assert.equal(parent.version, 1)
  assert.equal(parent.body, note)
  assert.equal(initial.distinctRunCount, 0)
  return parent
}

async function split(page: Page, parent: RecordDetail) {
  const view = catalog(page)
  const source = view.getByTestId('organize-source-select')
  const option = source.getByRole('option').filter({ hasText: photo })
  await source.selectOption({ label: (await option.textContent())!.trim() })
  const key = await source.inputValue()
  const pin = parent.sourceRefs.find(ref => ref.sourceId + '@1' === key && ref.version === 1)
  assert(pin)
  const mother = view.getByLabel('来源母记录（拆分目标）')
  await choose(mother, 'S2 第 08 页')
  assert.equal(await mother.inputValue(), parent.recordId)
  for (let i = 1; i < items.length; i++) await button(view, '添加拆分条目').click()
  for (const [i, item] of items.entries()) {
    const suffix = '（条目 #' + (i + 1) + '）'
    const part = view.getByTestId('split-part-' + i)
    await part.getByRole('checkbox', { name: /第 1 页 · S2-08/ }).check()
    await view.getByLabel('记录类型' + suffix).selectOption(item.kind)
    const state = view.getByLabel('执行状态' + suffix)
    if (item.kind === 'experiment') {
      await state.selectOption('ended')
      await part.getByText('确认条目 #' + (i + 1) + ' 已实际执行（计入运行次数）').click()
    } else {
      await expect(state).toBeDisabled()
      await expect(state).toHaveValue('draft')
    }
    await part.locator('textarea').fill(item.body)
    await view.getByLabel('发生时间精度' + suffix).selectOption('day')
    await view.getByLabel('发生日期 YYYY-MM-DD' + suffix).fill(item.date)
  }
  await expect(view.getByTestId('split-total-count')).toHaveText('4')
  await expect(view.getByTestId('split-counted-runs')).toHaveText('2')
  const [reply, data] = await Promise.all([
    post(page, 'record-commands'), observe(page, () => button(view, '执行拆分').click()),
  ])
  assert.equal(reply.status(), 200)
  assert.equal(reply.request().postDataJSON().action, 'split')
  const receipts: RecordReceipt[] = (await reply.json()).items
  assert.equal(receipts.length, 5)
  await view.getByText(/已拆分新建 4 条记录/).first().waitFor()
  const children = items.map(item => {
    const entry = data.items.find(entry => entry.record.body === item.body)
    assert(entry)
    const { record, countsAsRun } = entry
    assert.equal(record.version, 1)
    assert.equal(record.kind, item.kind)
    assert.equal(record.occurred.localDate, item.date)
    assert.equal(record.execution, item.kind === 'experiment' ? 'ended' : 'draft')
    assert.equal(countsAsRun, item.kind === 'experiment')
    assert.equal(Boolean(record.runId), countsAsRun)
    assert(record.relatedIds.includes(parent.recordId))
    assert.deepEqual(record.sourceRefs, [{ sourceId: pin.sourceId, version: 1, locator: { kind: 'page', page: 1 } }])
    return record
  })
  assert.equal(new Set(children.flatMap(row => row.runId ? [row.runId] : [])).size, 2)
  return { children, data }
}

// Check the persisted snapshots as well as the UI counter. Merging two
// experiments must preserve both run identities and the untouched page margin.
async function verify(page: Page, data: Catalog, parent: RecordDetail, children: RecordDetail[],
  stage: 'split' | 'merged' | 'undone') {
  const view = catalog(page)
  await expect(view.getByTestId('catalog-run-count')).toHaveText('独立运行：2')
  assert.equal(data.distinctRunCount, 2)
  assert.equal(data.items.length, 5)
  const records = new Map(data.items.map(({ record }) => [record.recordId, record]))
  const mother = records.get(parent.recordId)!
  assert.equal(mother.version, 2)
  assert.equal(mother.filing, 'partial')
  assert.equal(mother.body, note)
  assert.deepEqual(mother.sourceRefs, parent.sourceRefs)
  const [first, second] = children.filter(item => item.kind === 'experiment')
  assert(first && second)
  for (const original of children) {
    const current = records.get(original.recordId)!
    const experiment = current.kind === 'experiment'
    assert.equal(current.version, experiment && stage !== 'split' ? stage === 'merged' ? 2 : 3 : 1)
    assert.deepEqual(current, {
      ...original, version: current.version, revisionId: current.revisionId, modifiedAt: current.modifiedAt,
      mergedIds: stage === 'merged' && current.recordId === first.recordId ? [second.recordId] : [],
      mergedInto: stage === 'merged' && current.recordId === second.recordId ? first.recordId : null,
    })
  }
}

async function mergeAndUndo(page: Page, parent: RecordDetail, children: RecordDetail[]) {
  const view = catalog(page)
  const experiments = children.filter(row => row.kind === 'experiment')
  await tab(page, '合并记录').click()
  const panel = view.getByRole('tabpanel', { name: '合并记录', exact: true })
  const targets = panel.locator('input[id*="-merge-target-"]')
  for (const item of experiments) {
    await panel.getByRole('checkbox', { name: new RegExp(item.body.slice(0, 10)) }).check()
  }
  const reason = '一起核对两次光照观察，保留独立实验'
  await panel.getByLabel('合并原因（必填）').fill(reason)
  const [merge, merged] = await Promise.all([
    post(page, 'record-commands'), observe(page, () => button(panel, '执行合并').click()),
  ])
  assert.equal(merge.status(), 200)
  assert.equal(merge.request().postDataJSON().action, 'merge')
  await view.getByText(/已提交合并命令/).first().waitFor()
  await verify(page, merged, parent, children, 'merged')
  // The two revision rows represent the same group operation.
  const undo = view.getByRole('button', { name: '查看撤销影响：合并 · ' + reason, exact: true })
  await expect(undo).toHaveCount(2)
  const [preview] = await Promise.all([
    page.waitForResponse(r => /\/api\/v1\/revisions\/[\da-f-]+\/impact$/.test(r.url())),
    undo.first().click(),
  ])
  assert.equal(preview.status(), 200)
  const impact = await preview.json()
  assert.equal(impact.blocked, null)
  assert.equal(impact.compensationRequired, false)
  assert.deepEqual(impact.targets, experiments.map(r => ({ id: r.recordId, baseVersion: 2 }))
    .sort((a, b) => a.id.localeCompare(b.id)))
  const dialog = page.getByRole('dialog', { name: '撤销影响预览与确认' })
  await dialog.getByLabel('撤销原因（必填）').fill('恢复两次实验各自的归属')
  const path = new URL(preview.url()).pathname.replace('/api/v1/', '').replace('/impact', '/undo')
  const [reply, undone] = await Promise.all([
    post(page, path), observe(page, () => button(dialog, '确认撤销').click()),
  ])
  assert.equal(reply.status(), 200)
  assert.equal(reply.request().postDataJSON().preview, impact.preview)
  await expect(dialog).toBeHidden()
  await expect(undo).toHaveCount(0)
  await verify(page, undone, parent, children, 'undone')
  for (const checkbox of await targets.all()) if (await checkbox.isChecked()) await checkbox.uncheck()
}

async function organize(page: Page, children: RecordDetail[]) {
  const view = catalog(page)
  await tab(page, '实验库与目录').click()
  const folders = []
  for (const label of projects) {
    await button(view, '新建目录').click()
    await view.getByLabel('目录类型', { exact: true }).selectOption('project')
    await view.getByLabel('目录名称', { exact: true }).fill(label)
    const [created] = await Promise.all([post(page, 'folders'), button(view, '创建目录').click()])
    assert.equal(created.status(), 200)
    const folder = await created.json()
    assert.equal(folder.kind, 'project')
    assert.equal(folder.label, label)
    const id: string = folder.id
    await expect(view.getByTestId('catalog-status-notice')).toContainText('已创建目录「' + label + '」')
    const members: string[] = []
    for (const [i, item] of items.entries()) {
      if (item.project !== label) continue
      const child = children[i]!
      await row(page, child.body).getByRole('button', { name: /^添加到目录：/ }).click()
      const dialog = page.getByRole('dialog', { name: '添加到其他目录' })
      await choose(dialog.getByLabel('选择目标目录'), label)
      const [link] = await Promise.all([post(page, 'folders'), button(dialog, '确认添加到目录').click()])
      assert.equal(link.status(), 200)
      members.push(child.recordId)
      const linked = await link.json()
      assert.equal(linked.id, id)
      assert.deepEqual(linked.recordIds.sort(), [...members].sort())
      await expect(dialog).toBeHidden()
    }
    folders.push({ id, label, members })
  }
  assert.notEqual(folders[0]!.id, folders[1]!.id)
  return folders
}

async function verifyOriginal(page: Page, sourceId: string, original: Buffer) {
  await button(page, '来源库').click()
  const shelf = page.getByRole('region', { name: '来源库' })
  const [reply] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/sources/' + sourceId),
    shelf.getByRole('button', { name: /S2-08-光照与纸面观察/ }).click(),
  ])
  assert.equal(reply.status(), 200)
  const detail = await reply.json()
  assert.equal(detail.version, 1)
  assert.equal(detail.files.length, 1)
  const [download] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/files/' + detail.files[0].fileId + '/content'),
    button(page, '查看原图').click(),
  ])
  assert.equal(download.status(), 200)
  const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
  assert.equal(digest(await download.body()), digest(original))
  const picture = page.getByRole('img', { name: photo, exact: true })
  await expect(picture).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(picture).toHaveCount(0)
}

async function inspectPhoto(page: Page, child: RecordDetail, original: Buffer) {
  const view = catalog(page)
  await row(page, child.body).getByRole('button', { name: /^打开详情：/ }).click()
  await expect(view.getByLabel('自由正文', { exact: true })).toHaveValue(child.body)
  // Each child has exactly one pinned source from S2, selected by the visible action.
  await view.getByRole('button', { name: /^查看原文：/ }).click()
  const image = view.getByTestId('evidence-image-stage-0').getByRole('img', { name: photo, exact: true })
  await expect(image).toBeVisible()
  const samePixels = await image.evaluate(async (el, encoded) => {
    const picture = el as HTMLImageElement
    const reference = new Image()
    reference.src = 'data:image/png;base64,' + encoded
    await Promise.all([picture.decode(), reference.decode()])
    const url = new URL(picture.currentSrc)
    if (url.protocol !== 'blob:' || url.origin !== location.origin) throw new Error('Expected a local picture')
    // The evidence panel can reuse a cached preview. Compare its actual pixels.
    function pixels(img: HTMLImageElement) {
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth
      canvas.height = img.naturalHeight
      const context = canvas.getContext('2d')!
      context.drawImage(img, 0, 0)
      return context.getImageData(0, 0, canvas.width, canvas.height).data
    }
    if (picture.naturalWidth !== reference.naturalWidth || picture.naturalHeight !== reference.naturalHeight) return false
    const expected = pixels(reference)
    return pixels(picture).every((value, index) => value === expected[index])
  }, original.toString('base64'))
  assert(samePixels)
  await view.getByTestId('detail-back-origin-btn').click()
}

// Start on the desktop workbench immediately after a fresh member signs in.
export async function fourItems(page: Page) {
  await page.setViewportSize({ width: 1366, height: 900 })
  const original = await paper(page)
  const parent = await capture(page, original)
  const { children, data } = await split(page, parent)
  await verify(page, data, parent, children, 'split')
  await mergeAndUndo(page, parent, children)
  const folders = await organize(page, children)

  // Discard in-memory state before rechecking memberships and opening evidence.
  await page.reload()
  await page.getByText('已准备离线页面', { exact: true }).waitFor()
  await verifyOriginal(page, children[0]!.sourceRefs[0]!.sourceId, original)
  const all = await observe(page, () => button(page, '实验库').click())
  await verify(page, all, parent, children, 'undone')
  const view = catalog(page)
  await expect(view.getByTestId('catalog-folder-count')).toHaveText('目录：2')
  await row(page, note).getByRole('button', { name: /^打开详情：/ }).click()
  await expect(view.getByLabel('自由正文', { exact: true })).toHaveValue(note)
  await view.getByTestId('detail-back-origin-btn').click()
  for (const child of children) await inspectPhoto(page, child, original)
  for (const { id, label, members } of folders) {
    const folder = view.getByRole('complementary', { name: '目录、固定入口与最近位置' })
      .getByRole('button', { name: new RegExp('^' + label) })
    const scope = await observe(page, () => folder.click(), id)
    assert.deepEqual(scope.items.map(r => r.record.recordId).sort(), [...members].sort())
    assert.equal(scope.distinctRunCount, 1)
    for (const entry of scope.items) {
      assert.deepEqual(entry.folderIds, [id])
      await expect(row(page, entry.record.body)).toBeVisible()
    }
    await expect(view.getByTestId('catalog-run-count')).toHaveText('独立运行：1')
  }
  console.log('PASS AC06 four items, merge and undo, partial parent, four original images and two projects with one run each')
}
