import assert from 'node:assert/strict'
import sharp from 'sharp'
import { expect, type Locator, type Page, type Route } from '@playwright/test'
import type { Folder } from '../../contracts/catalog.ts'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { CatalogCalendarResponse, CatalogRecordListResponse, CatalogSearchResponse } from '../../server/src/features/catalog/types.ts'

const historyTitle = '合成旧手稿摘录'
const phrase = '薄荷色索引签'
const historyText = historyTitle + '\n纸边保留一枚' + phrase + '，日期不详'
type Upload = { name: string, mimeType: string, buffer: Buffer }
const photoName = 'bluecorner.png'
const experiment = '合成灯箱连续观测'
const returnText = '次日回传灯箱记录文件'
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const view = (page: Page) => page.getByTestId('catalog-workspace')
const tab = (page: Page, name: string) => view(page).getByRole('tab', { name, exact: true })
const card = (page: Page, id: string) => view(page).getByTestId('library-record-scroll')
  .locator('[data-record-id="' + id + '"]')

// Only observe responses to actions in the signed-in application. No test
// requests, injected records, time overrides or substituted responses.
const reply = (page: Page, path: string, method = 'POST') => page.waitForResponse(r =>
  r.request().method() === method && new URL(r.url()).pathname === '/api/v1/' + path)
async function reload(page: Page) {
  await page.reload()
  await page.getByText('已准备离线页面', { exact: true }).waitFor()
}

async function draft(page: Page, input: string | Upload) {
  await page.locator(typeof input === 'string' ? '[data-capture-action="camera"]' : '[data-capture-action="file"]').click()
  const body = page.getByLabel('文字说明或粘贴内容')
  await expect(body).toHaveValue('')
  if (typeof input === 'string') await body.fill(input)
  else {
    await page.getByTestId('capture-files-input').setInputFiles(input)
    await page.getByText(input.name, { exact: true }).first().waitFor()
  }
  await button(page, '保存草稿').click()
  await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
}

async function note(page: Page, input: string | Upload) {
  await draft(page, input)
  await button(page, '新建手记并同步').click()
  const [source, saved] = await Promise.all([reply(page, 'sources'), reply(page, 'records'), button(page, '确认同步').click()])
  assert.equal(source.status(), 201)
  assert.equal(saved.status(), 201)
  const receipt: SourceReceipt = await source.json()
  const record: RecordReceipt = await saved.json()
  assert.deepEqual(saved.request().postDataJSON().sourceRefs, [{ sourceId: receipt.sourceId, version: 1 }])
  assert.equal(saved.request().postDataJSON().body, typeof input === 'string' ? input : '')
  assert.equal(record.version, 1)
  await page.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
  return { id: record.recordId, source: receipt }
}
type Note = Awaited<ReturnType<typeof note>>

// The 20-row sidebar has a separate request. Inspect the actual library
// scope and wait for the calendar that follows the same catalog refresh.
async function browse(page: Page, action: Locator, folderId: string | null = null) {
  const [list, calendar] = await Promise.all([
    page.waitForResponse(r => {
      const url = new URL(r.url())
      return r.request().method() === 'GET' && url.pathname === '/api/v1/catalog/records' &&
        url.searchParams.get('limit') === '50' && url.searchParams.get('folderId') === folderId
    }),
    reply(page, 'calendar', 'GET'), action.click(),
  ])
  assert.equal(list.status(), 200)
  assert.equal(calendar.status(), 200)
  const data: CatalogRecordListResponse = await list.json()
  const month: CatalogCalendarResponse = await calendar.json()
  assert.equal(data.scope.folderId, folderId)
  assert.equal(data.nextCursor, null)
  assert.equal(new Set(data.items.map(item => item.record.recordId)).size, data.items.length)
  return { data, month }
}
const open = (page: Page) => browse(page, button(page, '记录与日历'))
const selectFolder = (page: Page, folder: Folder) => browse(page,
  view(page).getByRole('navigation', { name: '实验库目录树' }).getByRole('button', { name: new RegExp('^' + folder.label) }),
  folder.id)

async function link(page: Page, label: string, id: string) {
  const workspace = view(page)
  await button(workspace, '新建目录').click()
  await workspace.getByLabel('目录类型', { exact: true }).selectOption('folder')
  await workspace.getByLabel('目录名称', { exact: true }).fill(label)
  const [created] = await Promise.all([reply(page, 'folders'), browse(page, button(workspace, '创建目录'))])
  assert.equal(created.status(), 200)
  const initial: Folder = await created.json()
  assert.equal(initial.label, label)
  assert.deepEqual(initial.recordIds, [])
  await card(page, id).getByRole('button', { name: /^添加到目录：/ }).click()
  const dialog = page.getByRole('dialog', { name: '添加到其他目录' })
  await dialog.getByLabel('选择目标目录').selectOption(initial.id)
  const [linked] = await Promise.all([reply(page, 'folders'), browse(page, button(dialog, '确认添加到目录'))])
  assert.equal(linked.status(), 200)
  assert.deepEqual(linked.request().postDataJSON(), { action: 'link', id: initial.id, baseVersion: 1, recordIds: [id] })
  const folder: Folder = await linked.json()
  assert.deepEqual(folder, { ...initial, version: 2, recordIds: [id] })
  await expect(dialog).toBeHidden()
  await expect(card(page, id).locator('[aria-label="所属目录列表"]')).toContainText(label)
  return folder
}

async function membership(first: Page, peer: Page, historical: Note, picture: Note) {
  const { data } = await open(first)
  assert.equal(data.distinctRunCount, 0)
  assert.equal(data.items.length, 2)
  const old = data.items.find(item => item.record.recordId === historical.id)!.record
  assert.equal(old.body, historyText)
  assert.equal(old.filing, 'unfiled')
  assert.deepEqual(old.occurred, { precision: 'unknown', localDate: null })
  const image = data.items.find(item => item.record.recordId === picture.id)!
  assert.equal(image.record.body, '')
  assert.equal(image.hasUntranscribedImage, true)
  const remove = await link(first, '暂存摘录', historical.id)
  const keep = await link(first, '纸本复核', historical.id)
  assert.notEqual(remove.id, keep.id)
  await expect(card(first, historical.id)).toContainText('多目录引用 ×2')
  const { data: shared } = await selectFolder(first, remove)
  assert.deepEqual(shared.items.map(item => item.record), [old])
  assert.deepEqual([...shared.items[0]!.folderIds].sort(), [remove.id, keep.id].sort())
  const unlink = card(first, historical.id).getByRole('button', { name: /^移出目录：/ })
  const dialog = first.getByRole('dialog', { name: '确认移出目录（不会删除记录）' })
  await unlink.click()
  await expect(dialog).toContainText('仍保留在实验库及「' + keep.label + '」')
  await expect(dialog.getByRole('listitem')).toContainText(keep.label)
  await button(dialog, '取消').click()
  await expect(dialog).toBeHidden()
  await expect(card(first, historical.id)).toContainText('多目录引用 ×2')
  await unlink.click()
  const [response, empty] = await Promise.all([reply(first, 'folders'),
    browse(first, button(dialog, '确认移出目录'), remove.id)])
  assert.equal(response.status(), 200)
  assert.deepEqual(response.request().postDataJSON(), {
    action: 'unlink', id: remove.id, baseVersion: remove.version, recordIds: [historical.id],
  })
  assert.deepEqual(await response.json(), { ...remove, version: 3, recordIds: [] })
  assert.deepEqual(empty.data.items, [])
  await expect(view(first)).toContainText('目录「' + remove.label + '」暂时没有成员记录')

  const { data: refreshed } = await open(peer)
  assert.deepEqual(refreshed.items.filter(item => item.record.recordId === historical.id).map(item => item.record), [old])
  const remaining = card(peer, historical.id).locator('[aria-label="所属目录列表"]')
  await expect(remaining).toContainText(keep.label)
  await expect(remaining).not.toContainText(remove.label)
  assert.deepEqual((await selectFolder(peer, remove)).data.items, [])
  const { data: retained } = await selectFolder(peer, keep)
  assert.deepEqual(retained.items.map(item => item.record), [old])
  assert.deepEqual(retained.items[0]!.folderIds, [keep.id])
  await card(peer, historical.id).getByRole('button', { name: /^打开详情：/ }).click()
  await expect(view(peer).getByLabel('自由正文', { exact: true })).toHaveValue(historyText)
  await view(peer).getByTestId('detail-back-origin-btn').click()
  return keep.id
}

async function search(page: Page, query: string, filter?: string) {
  const find = view(page).getByTestId('find-view')
  const input = find.getByRole('searchbox')
  if (!filter) await input.fill(query)
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/search' &&
      r.request().postDataJSON().query === query),
    filter ? button(find, filter).click() : input.press('Enter'),
  ])
  assert.equal(response.status(), 200)
  const data: CatalogSearchResponse = await response.json()
  assert.equal(data.scope.query, query)
  assert.equal(data.nextCursor, null)
  if (filter) await expect(button(find, filter)).toHaveAttribute('aria-pressed', 'true')
  await expect(find.locator('[data-result-id]')).toHaveCount(data.items.length)
  return data
}

// Delay only the outgoing GET. Let the browser report whether the application
// actually cancels it when the user changes the calendar view.
async function leavePendingEntry(page: Page, daily: Locator, entry: Locator, id: string) {
  const url = new URL('/api/v1/records/' + id, page.url()).href
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  async function hold(route: Route) {
    await gate
    await route.continue()
  }
  await page.route(url, hold, { times: 1 })
  try {
    const [request] = await Promise.all([
      page.waitForRequest(r => r.url() === url && r.method() === 'GET'),
      entry.getByRole('button', { name: /^打开记录/ }).click(),
    ])
    const browse = daily.getByRole('tab', { name: /按日浏览/ })
    await Promise.all([
      page.waitForEvent('requestfailed', r => r === request),
      browse.click().finally(release),
    ])
    assert(request.failure())
    await expect(browse).toHaveAttribute('aria-selected', 'true')
    await daily.getByRole('tab', { name: /日期待补/ }).click()
    await expect(entry).toBeVisible()
  } finally {
    release()
    await page.unroute(url, hold)
  }
}

async function checkImage(displayed: Locator) {
  await expect(displayed).toBeVisible()
  assert.deepEqual(await displayed.evaluate(async el => {
    const img = el as HTMLImageElement
    await img.decode()
    return [img.naturalWidth, img.naturalHeight]
  }), [23, 17])
}

async function findOriginals(peer: Page, other: Page, historical: Note, picture: Note, image: Upload, kept: string) {
  await tab(peer, '全局查找').click()
  await search(peer, phrase)
  const text = await search(peer, phrase, '未整理原件')
  assert.equal(text.scope.unfiledOnly, true)
  const hit = text.items.find(item => item.id === historical.id)
  assert(hit && hit.filing === 'unfiled' && hit.matchKind === 'body')
  assert.deepEqual(hit.folderIds, [kept])
  assert(hit.snippet?.includes(phrase))
  const results = view(peer).getByTestId('find-results-scroll')
  const word = results.locator('[data-result-id="' + historical.id + '"]')
  await expect(word).toContainText(phrase)
  await expect(word).toHaveAttribute('data-match-kind', 'body')
  await search(peer, image.name)
  const photos = await search(peer, image.name, '无转写图片')
  assert.equal(photos.scope.untranscribedImagesOnly, true)
  const found = photos.items.find(item => item.id === picture.id)
  assert(found && found.unTranscribed && found.matchKind === 'filename')
  assert.equal(found.filename, image.name)
  assert.deepEqual(found.sourceRefs, [{ sourceId: picture.source.sourceId, version: 1 }])
  const match = results.locator('[data-result-id="' + picture.id + '"]')
  await expect(match).toContainText(image.name)
  await expect(match).toHaveAttribute('data-match-kind', 'filename')
  const content = 'files/' + picture.source.files[0]!.fileId + '/content'
  const [record, preview] = await Promise.all([reply(peer, 'records/' + picture.id, 'GET'),
    reply(peer, content, 'GET'),
    button(match, '查看原图：' + image.name).click()])
  assert.equal(record.status(), 200)
  assert.deepEqual((await record.json()).sourceRefs, found.sourceRefs)
  assert.equal(preview.status(), 200)
  assert.deepEqual(await preview.body(), image.buffer)
  // Preview the verified image without silently adding a page locator to the saved evidence.
  const evidence = view(peer).locator('[data-evidence-card="0"]')
  await expect(evidence).toBeVisible()
  await expect(evidence).toHaveAttribute('data-pinned-version', '1')
  await expect(evidence).toHaveAttribute('data-precision', 'none')
  await checkImage(evidence.getByRole('img', { name: image.name, exact: true }))
  await button(peer, '来源库').click()
  const shelf = peer.getByRole('region', { name: '来源库' })
  const [detail] = await Promise.all([reply(peer, 'sources/' + picture.source.sourceId, 'GET'),
    shelf.getByRole('button', { name: /bluecorner\.png/ }).click()])
  assert.equal(detail.status(), 200)
  assert.equal((await detail.json()).version, 1)
  const dialog = peer.getByRole('dialog', { name: '来源详情' })
  const [original] = await Promise.all([reply(peer, content, 'GET'),
    button(dialog, '查看原图').click()])
  assert.equal(original.status(), 200)
  assert.deepEqual(await original.body(), image.buffer)
  const displayed = peer.getByRole('img', { name: image.name, exact: true })
  await expect(evidence).toBeHidden()
  await checkImage(displayed)
  await peer.keyboard.press('Escape')
  await expect(displayed).toHaveCount(0)

  const { data, month } = await open(other)
  assert.deepEqual(data.items, [])
  assert.deepEqual(month.undatedItems, [])
  await expect(view(other).getByTestId('catalog-folder-count')).toHaveText('目录：0')
  await tab(other, '全局查找').click()
  for (const query of [phrase, image.name]) {
    assert.deepEqual((await search(other, query)).items, [])
    await expect(view(other).getByTestId('find-empty-state')).toBeVisible()
  }
  console.log('PASS AC08 two folder links, cancel and unlink one, retained note, unfiled text, filename and original, account isolation')
}

const zone = 'Asia/Shanghai'
const minute = (localDate: string, localTime: string) => ({ localDate, localTime, precision: 'minute', zone })
const observation = '合成观测室当日照度巡检'

async function startRun(page: Page) {
  await reload(page)
  const parent = await note(page, '合成灯箱观测与巡检底稿')
  const { month } = await open(page)
  // Use the month actually shown by the product, independent of machine date.
  const start = minute(month.from.slice(0, 7) + '-12', '23:48')
  const end = minute(month.from.slice(0, 7) + '-13', '00:12')
  const workspace = view(page)
  await tab(page, '待整理与拆合').click()
  const picker = workspace.getByTestId('organize-source-select')
  await picker.selectOption(parent.source.sourceId + '@1')
  await expect(picker.locator('option:checked')).toContainText('合成灯箱观测与巡检底稿')
  await workspace.getByLabel('来源母记录（拆分目标）').selectOption(parent.id)
  await button(workspace, '添加拆分条目').click()
  await workspace.getByLabel('记录类型（条目 #1）').selectOption('experiment')
  await workspace.getByLabel('执行状态（条目 #1）').selectOption('ended')
  await workspace.getByText('确认条目 #1 已实际执行（计入运行次数）').click()
  await workspace.getByTestId('split-part-0').locator('textarea').fill(experiment)
  await workspace.getByLabel('发生时间精度（条目 #1）').selectOption('minute')
  await workspace.getByLabel('发生日期 YYYY-MM-DD（条目 #1）').fill(start.localDate)
  await workspace.getByLabel('发生时间（条目 #1）').fill(start.localTime)
  await workspace.getByLabel('时区（条目 #1，选填）').fill(zone)
  await workspace.getByLabel('记录类型（条目 #2）').selectOption('observation')
  await workspace.getByTestId('split-part-1').locator('textarea').fill(observation)
  await workspace.getByLabel('发生时间精度（条目 #2）').selectOption('day')
  await workspace.getByLabel('发生日期 YYYY-MM-DD（条目 #2）').fill(start.localDate)
  await expect(workspace.getByTestId('split-counted-runs')).toHaveText('1')
  const [split, refreshed] = await Promise.all([reply(page, 'record-commands'), browse(page, button(workspace, '执行拆分'))])
  assert.equal(split.status(), 200)
  assert.equal(split.request().postDataJSON().action, 'split')
  assert.deepEqual(split.request().postDataJSON().targets, [{ id: parent.id, baseVersion: 1 }])
  await workspace.getByText(/已拆分新建 2 条记录/).first().waitFor()
  const runs = refreshed.data.items.filter(item => item.countsAsRun)
  assert.equal(runs.length, 1)
  const record = runs[0]!.record
  assert(record.runId && record.kind === 'experiment' && record.execution === 'ended')
  assert.equal(record.body, experiment)
  assert.equal(record.version, 1)
  assert(record.relatedIds.includes(parent.id))
  assert.deepEqual(record.occurred, start)
  assert.deepEqual(record.events, [])
  await expect(workspace.getByTestId('catalog-run-count')).toHaveText('独立运行：1')
  return { record, start, end }
}
type Run = Awaited<ReturnType<typeof startRun>>

async function attachAndReturn(page: Page, run: Run) {
  await reload(page)
  const file = { name: 'lamp-return.txt', mimeType: 'text/plain', buffer: Buffer.from('synthetic observation 00:12') }
  await draft(page, file)
  await button(page, '关联已有记录').click()
  const dialog = page.getByRole('dialog', { name: '关联已有记录' })
  await dialog.getByRole('checkbox', { name: new RegExp(experiment) }).check()
  await button(dialog, '核对已选记录').click()
  const [upload, linked] = await Promise.all([reply(page, 'sources'), reply(page, 'record-commands'),
    button(dialog, '确认关联并同步').click()])
  assert.equal(upload.status(), 201)
  assert.equal(linked.status(), 200)
  const source: SourceReceipt = await upload.json()
  assert.equal(source.files.length, 1)
  const pin = { sourceId: source.sourceId, version: 1 }
  const command = linked.request().postDataJSON()
  assert.equal(command.action, 'reference')
  assert.deepEqual(command.targets, [{ id: run.record.recordId, baseVersion: 1 }])
  assert.deepEqual(command.sourceRefs, [pin])
  await page.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
  const { data } = await open(page)
  const current = data.items.find(item => item.record.recordId === run.record.recordId)!.record
  assert.equal(current.version, 2)
  assert.equal(current.runId, run.record.runId)
  assert.deepEqual(current.sourceRefs, [...run.record.sourceRefs, pin])
  assert.deepEqual(current.events, [])
  await card(page, current.recordId).getByRole('button', { name: /^打开详情：/ }).click()
  const workspace = view(page)
  await expect(workspace.getByLabel('自由正文', { exact: true })).toHaveValue(experiment)
  await button(workspace, '追加事件').click()
  const form = workspace.getByRole('form', { name: '追加事件表单' })
  await form.getByRole('radio', { name: '回传', exact: true }).check()
  await form.getByRole('radio', { name: '精确到分', exact: true }).check()
  await form.getByLabel('事件日期（YYYY-MM-DD）').fill(run.end.localDate)
  await form.getByLabel('事件时间（HH:MM）').fill(run.end.localTime)
  await form.getByLabel('事件时区（可选）').fill(zone)
  await form.getByLabel('事件内容（必填）').fill(returnText)
  await form.getByRole('checkbox', { name: /托管原件/ }).check()
  const [saved, calendar] = await Promise.all([reply(page, 'records/' + current.recordId, 'PATCH'),
    reply(page, 'calendar', 'GET'), button(form, '提交追加事件').click()])
  assert.equal(saved.status(), 200)
  assert.equal(calendar.status(), 200)
  assert.equal((await calendar.json()).distinctRunCount, 1)
  const patch = saved.request().postDataJSON()
  assert.equal(patch.baseVersion, 2)
  const event = { kind: 'return', occurred: run.end, body: returnText, sourceRefs: [pin] }
  assert.deepEqual(patch.changes, { event })
  const receipt: RecordReceipt = await saved.json()
  assert.equal(receipt.version, 3)
  assert.equal(receipt.recordId, current.recordId)
  assert.equal(receipt.runId, run.record.runId)
  await expect(workspace.getByTestId('detail-events-section').locator('[data-event-id]')).toContainText(returnText)
  await expect(workspace.getByTestId('catalog-run-count')).toHaveText('独立运行：1')
  return { event, file, source }
}
type Attachment = Awaited<ReturnType<typeof attachAndReturn>>

async function calendar(page: Page, historical: Note, run: Run, attachment: Attachment) {
  await reload(page)
  const { data, month } = await open(page)
  const workspace = view(page)
  const id = run.record.recordId
  assert.equal(data.distinctRunCount, 1)
  assert.equal(month.distinctRunCount, 1)
  assert.equal(data.items.length, 5) // two notes, one split parent, experiment and observation
  assert.deepEqual(data.items.filter(row => row.countsAsRun).map(row => row.record.recordId), [id])
  const experimentRow = data.items.find(row => row.record.recordId === id)!.record
  assert.equal(experimentRow.version, 3)
  assert.deepEqual(experimentRow.occurred, run.start)
  assert.equal(experimentRow.runId, run.record.runId)
  assert.equal(experimentRow.events.length, 1)
  const event = experimentRow.events[0]!
  assert.deepEqual(event, { ...attachment.event, id: event.id, recordedAt: event.recordedAt })
  await expect(workspace.getByTestId('catalog-run-count')).toHaveText('独立运行：1')
  const firstDate = run.start.localDate
  const nextDate = run.end.localDate
  const firstDay = month.entriesByDate[firstDate]!
  const nextDay = month.entriesByDate[nextDate]!
  const dayOnly = firstDay.find(entry => entry.entryKind === 'observation')!
  assert.deepEqual(dayOnly.occurred, { precision: 'day', localDate: firstDate })
  assert.equal(firstDay.length, 2)
  assert.equal(nextDay.length, 1)
  const original = firstDay.find(entry => entry.recordId === id)!
  const returned = nextDay.find(entry => entry.recordId === id)!
  assert.equal(original.entryKind, 'experiment')
  assert.equal(original.countsAsRun, true)
  assert.equal(returned.entryKind, 'return_event')
  assert.equal(returned.countsAsRun, false)
  assert.equal(returned.originRecordId, id)
  assert.equal(returned.originDate, firstDate)
  assert.deepEqual(original.occurred, run.start)
  assert.deepEqual(returned.occurred, run.end)
  assert.equal(month.daySummaries[firstDate]!.distinctRunCount, 1)
  assert.equal(month.daySummaries[nextDate]!.distinctRunCount, 0)
  assert.equal(month.daySummaries[nextDate]!.crossDayReturnCount, 1)
  const undated = month.undatedItems.filter(entry => entry.recordId === historical.id)
  assert.equal(undated.length, 1)
  assert.deepEqual(undated[0]!.occurred, { precision: 'unknown', localDate: null })
  assert(!Object.values(month.entriesByDate).flat().some(entry => entry.recordId === historical.id))

  await tab(page, '每日记录').click()
  const daily = workspace.getByTestId('calendar-view')
  for (const entry of [original, returned]) {
    const isReturn = entry === returned
    const time = isReturn ? run.end : run.start
    assert.equal(entry.runId, run.record.runId)
    await daily.locator('button[data-date="' + time.localDate + '"]').click()
    await expect(daily.getByTestId('distinct-run-banner')).toContainText(isReturn ? '当日 0 次' : '当日 1 次')
    const item = daily.getByTestId('calendar-entry-' + entry.entryId)
    await expect(item).toHaveAttribute('data-cross-day', String(isReturn))
    await expect(item).toContainText(isReturn ? returnText : experiment)
    await expect(item).toContainText(time.localTime + ' · ' + zone)
    if (isReturn) {
      await expect(item.getByTestId('cross-day-note-' + entry.entryId)).toContainText('原实验日期仍为 ' + firstDate)
    } else {
      const observationRow = daily.getByTestId('calendar-entry-' + dayOnly.entryId)
      await expect(observationRow).toContainText(observation)
      await expect(observationRow).toContainText('仅记录日期（未记具体时刻）')
    }
    const [read] = await Promise.all([reply(page, 'records/' + id, 'GET'),
      item.getByRole('button', { name: isReturn ? /^打开原实验/ : /^查看记录/ }).click()])
    assert.equal(read.status(), 200)
    const detail: RecordDetail = await read.json()
    assert.deepEqual(detail, experimentRow)
    await expect(workspace.getByLabel('自由正文', { exact: true })).toHaveValue(experiment)
    const timeline = workspace.getByTestId('detail-events-section').locator('[data-event-id="' + event.id + '"]')
    await expect(timeline).toContainText(returnText)
    await expect(timeline.getByRole('button', { name: /^查看事件原文：托管原件/ })).toBeVisible()
    await workspace.getByTestId('detail-back-origin-btn').click()
    await expect(item).toBeVisible()
  }
  await daily.getByRole('tab', { name: /日期待补/ }).click()
  const old = daily.getByTestId('undated-entry-' + undated[0]!.entryId)
  await expect(old).toContainText(historyTitle)
  await expect(old).toContainText('发生日期待补（未推断发生日）')
  await leavePendingEntry(page, daily, old, historical.id)
  const [read] = await Promise.all([reply(page, 'records/' + historical.id, 'GET'),
    old.getByRole('button', { name: /^打开记录/ }).click()])
  assert.equal(read.status(), 200)
  assert.deepEqual((await read.json()).occurred, { precision: 'unknown', localDate: null })
  await expect(workspace.getByLabel('自由正文', { exact: true })).toHaveValue(historyText)

  await button(page, '来源库').click()
  const shelf = page.getByRole('region', { name: '来源库' })
  const [source] = await Promise.all([reply(page, 'sources/' + attachment.source.sourceId, 'GET'),
    shelf.getByRole('button', { name: /lamp-return\.txt/ }).click()])
  assert.equal(source.status(), 200)
  const pinned = await source.json()
  assert.equal(pinned.version, event.sourceRefs![0]!.version)
  assert.equal(pinned.files[0].fileId, attachment.source.files[0]!.fileId)
  const dialog = page.getByRole('dialog', { name: '来源详情' })
  const [content, download] = await Promise.all([reply(page, 'files/' + pinned.files[0].fileId + '/content', 'GET'),
    page.waitForEvent('download'), button(dialog, '下载附件 1').click()])
  try {
    assert.equal(content.status(), 200)
    assert.deepEqual(await content.body(), attachment.file.buffer)
    assert.equal(await download.failure(), null)
  } finally { await download.delete() }
  console.log('PASS AC07 next-day attachment and event, both days reopen one run, day-only and undated remain distinct')
}

export async function catalogPathChecks(first: Page, peer: Page, other: Page) {
  const image = { name: photoName, mimeType: 'image/png',
    buffer: await sharp({ create: { width: 23, height: 17, channels: 3, background: '#2763ae' } }).png().toBuffer() }
  const picture = await note(first, image)
  const historical = await note(peer, historyText)
  const kept = await membership(first, peer, historical, picture)
  await findOriginals(peer, other, historical, picture, image, kept)
  const run = await startRun(first)
  const attachment = await attachAndReturn(peer, run)
  await calendar(first, historical, run, attachment)
}
