import assert from 'node:assert/strict'
import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { Check } from '@sinclair/typebox/value'
import { expect, type Locator, type Page, type Response, type Route } from '@playwright/test'
import { sourceReceipt } from '../../contracts/core.ts'
import { isMeasurement, type Measurement } from '../../contracts/measurements.ts'
import { recordDetail, recordReceipt, type RecordDetail, type RecordReceipt } from '../../contracts/records.ts'
import { backupReady } from '../../contracts/recovery.ts'
import { isTraceSnapshot } from '../../contracts/trace.ts'
import { decodePackage } from '../../server/src/recovery/private-package.ts'
import { executionIds, ref, singleParent } from '../scenarios/b/subject-facts.ts'
import { orderedPhotos } from './directory-live.ts'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true })
const go = (page: Page, name: string) => button(page.getByRole('navigation', { name: '实验手记' }), name).click()
const pin = (sourceId: string) => ({ sourceId, version: 1 })
const days = [
  { body: '合成站点 · 首日观测', localDate: '2025-12-20', localTime: '23:58', raw: '1.0' },
  { body: '合成站点 · 次日复测', localDate: '2025-12-21', localTime: '14:10', raw: '2.4' },
] as const
type Visit = typeof days[number]
const occurred = ({ localDate, localTime }: Visit) => ({ precision: 'minute', localDate, localTime, zone: 'Asia/Shanghai' })

// orderedPhotos saves, reopens and edits a real offline draft. Interrupt the
// second image before delivery. Only the product may recheck and retry it.
async function upload(first: Page, peer: Page) {
  const pattern = '**/api/v1/sources/*/files/*'
  const attempts: string[] = []
  const replies: Response[] = []
  const observe = (r: Response) => {
    const { pathname } = new URL(r.url())
    if ((r.request().method() === 'POST' && ['/api/v1/records', '/api/v1/sources'].includes(pathname)) ||
        r.request().method() === 'PUT' || pathname.endsWith('/receipt')) replies.push(r)
  }
  async function disconnect(route: Route) {
    attempts.push(route.request().url())
    if (attempts.length !== 2) return route.continue()
    await first.context().setOffline(true)
    await route.abort('internetdisconnected')
    await first.getByText('离线 · 请先保存本机', { exact: true }).waitFor()
    await first.context().setOffline(false)
  }
  first.on('response', observe)
  await first.route(pattern, disconnect)
  try {
    const photos = await orderedPhotos(first, peer)
    const base = '/api/v1/sources/' + photos.sourceId
    const paths = photos.files.map(file => base + '/files/' + file.fileId)
    assert.deepEqual(attempts.map(url => new URL(url).pathname), [paths[0], paths[1], paths[1]])
    const [text, managed, firstSlot, stationCheck, photoCheck, secondSlot, created] = replies
    assert(text && managed && firstSlot && stationCheck && photoCheck && secondSlot && created)
    const station: unknown = await text.json()
    assert(Check(sourceReceipt, station) && station.version === 1 && !station.files.length)
    assert.equal(text.request().postDataJSON().text, '合成站点 · 观测跨午夜')
    assert.deepEqual(replies.map(r => {
      const { pathname, search } = new URL(r.url())
      return [r.status(), pathname + search]
    }), [
      [201, '/api/v1/sources'], [201, '/api/v1/sources'], [200, paths[0]],
      [200, '/api/v1/sources/' + station.sourceId + '/receipt?version=1'],
      [200, base + '/receipt?version=1'], [200, paths[1]], [201, '/api/v1/records'],
    ])
    const partial = { sourceId: photos.sourceId, version: 1, files: photos.files.map((f, i) =>
      ({ ...f, state: i === 0 ? 'verified' : 'pending' })) }
    assert.deepEqual(await managed.json(), { ...partial, files: photos.files.map(f => ({ ...f, state: 'pending' })) })
    assert.deepEqual(await stationCheck.json(), station)
    assert.deepEqual(await firstSlot.json(), partial)
    assert.deepEqual(await photoCheck.json(), partial)
    assert.deepEqual(await secondSlot.json(), { ...partial, files: photos.files })
    assert(photos.files.every(file => file.state === 'verified'))
    const note: unknown = await created.json()
    assert(Check(recordReceipt, note) && note.version === 1 && !note.runId)
    assert.deepEqual(created.request().postDataJSON().sourceRefs, [pin(station.sourceId), pin(photos.sourceId)])
    return { station: station.sourceId, photos, note }
  } finally {
    first.off('response', observe)
    await first.unroute(pattern, disconnect)
    await first.context().setOffline(false)
  }
}
type Capture = Awaited<ReturnType<typeof upload>>

async function post(control: Locator, path: string, status = 201) {
  const [reply] = await Promise.all([
    control.page().waitForResponse(r => r.url().endsWith('/api/v1/' + path) && r.request().method() === 'POST'),
    control.click(),
  ])
  assert.equal(reply.status(), status)
  return reply
}

async function command(control: Locator, action: 'split' | 'reference', target: RecordReceipt) {
  const reply = await post(control, 'record-commands', 200)
  const input = reply.request().postDataJSON()
  assert.equal(input.action, action)
  assert.deepEqual(input.targets, [{ id: target.recordId, baseVersion: target.version }])
  const items: unknown = (await reply.json()).items
  assert(Array.isArray(items) && items.length === (action === 'split' ? 2 : 1))
  const receipts = items.map((row: unknown) => {
    assert(Check(recordReceipt, row) && !row.runId)
    return row
  })
  const updated = receipts.find(row => row.recordId === target.recordId)
  assert(updated && updated.version === target.version + 1)
  return { updated, created: receipts.find(row => row.recordId !== target.recordId) }
}

// Each visit is a separate, explicitly dated observation. The capture note
// remains intact as provenance. Its station is shared, its photos are not.
async function observeVisit(page: Page, capture: Capture, parent: RecordReceipt, day: Visit) {
  await button(page, '待整理').click()
  const catalog = page.getByTestId('catalog-workspace')
  const source = catalog.getByTestId('organize-source-select')
  await source.selectOption(capture.station + '@1')
  await expect(source).toHaveValue(capture.station + '@1')
  await catalog.getByLabel('来源母记录（拆分目标）').selectOption(parent.recordId)
  const part = catalog.getByTestId('split-part-0')
  await part.getByLabel('记录类型（条目 #1）').selectOption('observation')
  await part.getByRole('checkbox', { name: /片段 1/ }).uncheck()
  await part.locator('textarea').fill(day.body)
  await part.getByLabel('发生时间精度（条目 #1）').selectOption('minute')
  await part.getByLabel('发生日期 YYYY-MM-DD（条目 #1）').fill(day.localDate)
  await part.getByLabel('发生时间（条目 #1）').fill(day.localTime)
  await part.getByLabel('时区（条目 #1，选填）').fill('Asia/Shanghai')
  await expect(catalog.getByTestId('split-total-count')).toHaveText('1')
  await expect(catalog.getByTestId('split-counted-runs')).toHaveText('0')
  const { updated, created } = await command(button(catalog, '执行拆分'), 'split', parent)
  assert(created && created.version === 1)
  await catalog.getByText(/已拆分新建 1 条记录/).first().waitFor()
  let current = created
  if (day === days[0]) {
    await source.selectOption(capture.photos.sourceId + '@1')
    await expect(source).toHaveValue(capture.photos.sourceId + '@1')
    await catalog.getByRole('tab', { name: '多项引用' }).click()
    const target = catalog.locator('input[id$="-ref-target-' + created.recordId + '"]')
    await target.check()
    current = (await command(button(catalog, '建立多项引用'), 'reference', created)).updated
    await catalog.getByText(/已将原件引用关联至 1 条记录/).first().waitFor()
    await target.uncheck()
  }
  return { parent: updated, current }
}

async function listing(page: Page, count: number) {
  const [reply] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/v1/catalog/records?limit=20')),
    go(page, '运行与测量'),
  ])
  assert.equal(reply.status(), 200)
  const { items, nextCursor, totalMatched, distinctRunCount } = await reply.json()
  assert.equal(nextCursor, null)
  assert.equal(totalMatched, count === 0 ? 0 : count + 1)
  assert(Array.isArray(items) && items.length === totalMatched)
  const records: RecordDetail[] = items.map(({ record }: { record: unknown }) => {
    assert(Check(recordDetail, record))
    return record
  })
  assert.equal(executionIds(records).size, 0)
  assert.equal(distinctRunCount, 0)
  assert.equal(records.filter(r => r.kind === 'observation').length, count)
  const list = region(page, '运行列表')
  await expect(list).toContainText('实验库执行次数 0')
  await expect(list.getByRole('button')).toHaveCount(count)
  return records
}

function checkVisit(records: RecordDetail[], capture: Capture, current: RecordReceipt, day: Visit) {
  const row = records.find(r => r.recordId === current.recordId)
  assert(row && row.kind === 'observation' && row.body === day.body)
  assert.equal(row.version, current.version)
  assert.equal(row.revisionId, current.revisionId)
  assert.deepEqual(row.occurred, occurred(day))
  assert.deepEqual(row.relatedIds, [capture.note.recordId])
  const refs = [pin(capture.station)]
  if (day === days[0]) refs.push(pin(capture.photos.sourceId))
  assert.deepEqual(row.sourceRefs, refs)
  return row
}

async function select(page: Page, day: Visit, current: RecordReceipt) {
  await region(page, '运行列表').getByRole('button').filter({ hasText: day.body }).click()
  await expect(region(page, '运行详情')).toContainText('记录 ' + current.recordId + ' · 第 ' + current.version + ' 版')
}

async function measure(page: Page, capture: Capture, current: RecordReceipt, day: Visit) {
  const records = await listing(page, day === days[0] ? 1 : 2)
  const row = checkVisit(records, capture, current, day)
  await select(page, day, current)
  const form = page.getByRole('form', { name: '登记测量' })
  await form.getByLabel('测量名称').fill('站点测量')
  await form.getByLabel('测量样品').selectOption('none')
  await form.getByLabel('读数名称').fill('温度')
  await form.getByLabel('原始数值').fill(day.raw)
  await form.getByLabel('单位').fill('°C')
  const assets = row.sourceRefs.map(({ sourceId, version }) => ({
    sourceId, version, role: sourceId === capture.station ? 'station' : 'original',
  }))
  for (const { sourceId, role } of assets) {
    const source = form.getByRole('group', { name: '来源 ' + sourceId + ' · 第 1 版', exact: true })
    await source.getByLabel(role === 'station' ? '站点' : '原件', { exact: true }).check()
  }
  const saved: unknown = await (await post(button(form, '保存测量'), 'measurements')).json()
  assert(isMeasurement(saved) && !saved.sample)
  assert.deepEqual(saved.record, current)
  assert.deepEqual(saved.assets, assets)
  assert.deepEqual(saved.readings, [{ label: '温度', status: 'quantified', raw: day.raw, unit: '°C' }])
  await expect(region(page, '测量历史')).toContainText(saved.measurementId)
  return saved
}

// Use the visible calendar as well as the library. The fixture spans two
// December dates even when the browser opens on another month.
async function calendarVisits(peer: Page, catalog: Locator, visits: [Measurement, Measurement]) {
  const tab = catalog.getByRole('tab', { name: '每日记录', exact: true })
  await tab.click()
  const calendar = catalog.getByTestId('calendar-view')
  const heading = calendar.getByTestId('calendar-month-heading')
  const month = /^(\d+) 年 (\d+) 月$/.exec(await heading.innerText())
  assert(month)
  const target = days[0].localDate.slice(0, 7)
  const distance = (Number(month[1]) - Number(target.slice(0, 4))) * 12 + Number(month[2]) - Number(target.slice(5))
  for (let i = 0; i < Math.abs(distance); i++) {
    const [response] = await Promise.all([
      peer.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/calendar' && r.request().method() === 'GET'),
      button(calendar, distance > 0 ? '上个月' : '下个月').click(),
    ])
    assert.equal(response.status(), 200)
    if (i === Math.abs(distance) - 1) assert.equal(new URL(response.url()).searchParams.get('from'), target + '-01')
  }
  for (const [i, day] of days.entries()) {
    await calendar.locator('button[data-date="' + day.localDate + '"]').click()
    await expect(calendar.getByTestId('distinct-run-banner')).toContainText('当日 0 次')
    const open = calendar.getByRole('button', { name: new RegExp('^查看记录.*' + day.body) })
    const [read] = await Promise.all([
      peer.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/records/' + visits[i]!.record.recordId &&
        r.request().method() === 'GET'), open.click(),
    ])
    assert.equal(read.status(), 200)
    assert.deepEqual((await read.json()).occurred, occurred(day))
    await expect(catalog.getByLabel('自由正文', { exact: true })).toHaveValue(day.body)
    await button(catalog, '返回上一处').click()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expect(open).toBeVisible()
  }
}

async function crossCheck(peer: Page, capture: Capture, visits: [Measurement, Measurement]) {
  await peer.reload()
  await peer.getByText('已准备离线页面', { exact: true }).waitFor()
  const records = await listing(peer, 2)
  assert(records.some(r => r.kind === 'note' && r.recordId === capture.note.recordId && r.version === 3))
  for (const [i, day] of days.entries()) {
    const { measurementId, record } = visits[i]!
    checkVisit(records, capture, record, day)
    await select(peer, day, record)
    const history = region(peer, '测量历史')
    await expect(history.getByRole('article')).toHaveCount(1)
    for (const value of [measurementId, '无样品', '未关联运行', day.raw + ' °C', '站点 ' + capture.station]) {
      await expect(history).toContainText(value)
    }
    if (i === 0) await expect(history).toContainText('原件 ' + capture.photos.sourceId)
    else await expect(history).not.toContainText(capture.photos.sourceId)
  }
  await go(peer, '记录与日历')
  const catalog = peer.getByTestId('catalog-workspace')
  for (const day of days) {
    await catalog.getByRole('button', { name: new RegExp('^打开详情.*' + day.body) }).click()
    await expect(catalog.getByLabel('自由正文', { exact: true })).toHaveValue(day.body)
    await expect(catalog.getByLabel('发生日期（YYYY-MM-DD）', { exact: true })).toHaveValue(day.localDate)
    await expect(catalog.getByLabel('发生时间（HH:MM）', { exact: true })).toHaveValue(day.localTime)
    await expect(catalog.getByLabel('时区（可选，例如 Asia/Shanghai）', { exact: true })).toHaveValue('Asia/Shanghai')
    await button(catalog, '返回上一处').click()
  }
  await calendarVisits(peer, catalog, visits)
  await go(peer, '来源库')
  await region(peer, '来源库').getByRole('button', { name: /station\.png.*2 份原件/ }).click()
  const dialog = peer.getByRole('dialog', { name: '来源详情' })
  await button(dialog, '查看来源追溯').click()
  const file = ref('file', capture.photos.files[0]!.fileId)
  const target = dialog.getByTestId('trace-target-file/' + file.id + '/1')
  await expect(target).toContainText('采集时间 2025-12-21T00:01:05+08:00')
  const [reply] = await Promise.all([
    peer.waitForResponse(r => r.url().endsWith('/trace/file/' + file.id + '?version=1')),
    target.click(),
  ])
  assert.equal(reply.status(), 200)
  await expect(dialog.getByTestId('trace-node-inspector')).toContainText('file/' + file.id + '/1')
  const graph: unknown = await reply.json()
  assert(isTraceSnapshot(graph, file) && !graph.truncated)
  const photos = ref('source', capture.photos.sourceId)
  for (const slot of capture.photos.files) singleParent(graph, photos, ref('file', slot.fileId), '原件')
  for (const m of visits) singleParent(graph, ref('source', capture.station), ref('measurement', m.measurementId), '站点')
  singleParent(graph, ref('measurement', visits[0].measurementId), photos, '原始数据')
  await button(dialog, '关闭对话框').click()
  return records
}

// SourceShelf displays source registration. Only the exported package has
// the actual per-file verification times. Compare each clock at its precision.
async function checkTimes(root: string, page: Page, capture: Capture, records: RecordDetail[], visits: Measurement[]) {
  await go(page, '私有备份')
  const job: unknown = await (await post(button(page, '创建备份'), 'backups')).json()
  assert(Check(backupReady, job))
  await page.getByText(job.sha256, { exact: true }).waitFor()
  const [download] = await Promise.all([page.waitForEvent('download'), button(page, '下载备份').click()])
  const file = join(root, 'observation-' + job.jobId + '.elnbackup')
  try { await download.saveAs(file) } finally { await download.delete() }
  const limits = { maxPackedBytes: 1048576, maxExpandedBytes: 1048576, maxEntries: 128, maxManifestBytes: 524288 }
  const archive = await decodePackage(createReadStream(file), limits, new AbortController().signal)
  assert.equal(archive.sha256, job.sha256)
  assert.equal(archive.bytes, job.bytes)
  const { sources, measurements, records: { heads } } = archive.inventory
  assert.equal(heads.length, records.length)
  for (const row of records) assert.deepEqual(heads.find(head => head.recordId === row.recordId), row)
  assert.equal(measurements?.length, visits.length)
  for (const visit of visits) {
    assert.deepEqual(measurements?.find(m => m.snapshot.measurementId === visit.measurementId)?.snapshot, visit)
  }
  assert.equal(sources.versions.length, 2)
  assert.equal(sources.files.length, 2)
  const detail = sources.versions.find(r => r.detail.sourceId === capture.photos.sourceId)?.detail
  assert(detail?.source.kind === 'managed')
  assert.equal(new Date(detail.createdAt).toISOString(), capture.photos.createdAt)
  assert.deepEqual(detail.files, capture.photos.files)
  assert.deepEqual(detail.source, capture.photos.source)
  const stamps = ['2025-12-21T00:01:05+08:00', '2025-12-20T23:59:45+08:00']
  assert.deepEqual(detail.source.files.map(f => f.capturedAt), stamps)
  assert(Date.parse(detail.createdAt) > Date.parse(stamps[0]!))
  let previous = Date.parse(detail.createdAt)
  for (const [i, slot] of detail.files.entries()) {
    const stored = sources.files.find(f => f.fileId === slot.fileId)
    assert(stored && stored.sha256 === detail.source.files[i]!.sha256)
    // The second slot was interrupted after the first was verified. Its
    // confirmation must survive independently of both image timestamps.
    const verified = Date.parse(stored.verifiedAt)
    assert(i === 0 ? verified >= previous : verified > previous)
    previous = verified
  }
}

export async function observationChecks(root: string, first: Page, peer: Page, other: Page) {
  const capture = await upload(first, peer)
  const one = await observeVisit(peer, capture, capture.note, days[0])
  const initial = await measure(peer, capture, one.current, days[0])
  const two = await observeVisit(first, capture, one.parent, days[1])
  assert.notEqual(two.current.recordId, one.current.recordId)
  const later = await measure(first, capture, two.current, days[1])
  assert.notEqual(later.measurementId, initial.measurementId)
  const records = await crossCheck(peer, capture, [initial, later])
  await checkTimes(root, peer, capture, records, [initial, later])
  await listing(other, 0)
  await go(other, '来源库')
  await expect(region(other, '来源库')).toContainText('本页暂无来源。')
  console.log('PASS AC20 同站点两日观测与日历往返、跨午夜原图离线补传、采集与发生及逐件核验时间、无样品零运行、异号隔离')
}
