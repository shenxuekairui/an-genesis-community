// Continues report-history-web.ts in the same authenticated, synthetic space.
// Only the underlying catalogue and the concurrent edit use fixture credentials.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { expect, type Locator, type Page, type Request } from '@playwright/test'
import type { Folder } from '../../contracts/catalog.ts'
import type { RecordReceipt } from '../../contracts/records.ts'
import { isReportSnapshot, type ReportSourceKind } from '../../contracts/report.ts'
import type { StoredView } from '../../contracts/structured-views.ts'
import { checkDeskWidths } from './desk-widths.ts'
import type { sourceFixture } from './source-fixture.ts'

type Fixture = Awaited<ReturnType<typeof sourceFixture>>
type Note = RecordReceipt & { body: string }
const button = (root: Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (root: Page | Locator, name: string) => root.getByRole('region', { name, exact: true })
const start = '2024-02-29'
const end = '2024-03-01'
const previewPath = '/api/v1/reports/preview'
const draft = '合成手写草稿，尚未确认。'

async function seed({ app, alpha, origin }: Fixture) {
  async function write<T>(path: string, payload: object) {
    const patch = path.startsWith('records/')
    const reply = await app.inject({
      method: patch ? 'PATCH' : 'POST', url: '/api/v1/' + path, payload,
      headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': randomUUID() },
    })
    assert.equal(reply.statusCode, patch || path === 'folders' ? 200 : 201)
    return reply.json<T>()
  }
  async function note(body: string, localDate?: string): Promise<Note> {
    const receipt = await write<RecordReceipt>('records', {
      kind: 'note', body, ...(localDate && { occurred: { localDate, precision: 'day' } }),
    })
    assert.equal(receipt.version, 1)
    return { ...receipt, body }
  }
  const first = await note('合成起始日', start)
  const last = await note('合成结束日', end)
  const keyword = '合成复测'
  const after = await note(keyword + '范围外', '2024-03-02')
  const elsewhere = await note(keyword + '其他课题', start)
  const undated = await note('合成未定日')
  // The catalogue can find this event by date. It must not turn an undated
  // record into a report match for the same period.
  await write('records/' + undated.recordId, { baseVersion: 1, changes: {
    event: { kind: 'note', body: '仅附注有日期', occurred: { precision: 'day', localDate: end } },
  } })
  const project = await write<Folder>('folders', { action: 'create', kind: 'project', label: '合成跨月课题' })
  const recordIds = [first, last, after, undated].map(row => row.recordId)
  const linked = await write<Folder>('folders', { action: 'link', id: project.id, baseVersion: 1, recordIds })
  assert.deepEqual(linked.recordIds, recordIds.sort())
  const view = await write<StoredView>('search/views', { action: 'create', settings: {
    label: '合成课题内复测', criteria: { keyword, folderId: project.id }, mode: 'confirmed',
    pinned: false, presentation: 'cards', columns: null, showCommon: false,
  } })
  assert.equal(view.version, 1)
  return { first, last, after, elsewhere, undated, project, view, async advance() {
    const body = keyword + '更正后'
    const receipt = await write<RecordReceipt>('records/' + after.recordId, { baseVersion: 1, changes: { body } })
    assert.equal(receipt.recordId, after.recordId)
    assert.equal(receipt.version, 2)
    return { ...receipt, body }
  } }
}

async function preview(page: Page, desk: Locator, notes: Note[], sourceKind?: ReportSourceKind) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === previewPath),
    button(desk, '生成简报预览').click(),
  ])
  assert.equal(response.status(), 200)
  assert.deepEqual(response.request().postDataJSON(), {
    recordIds: notes.map(row => row.recordId), ...(sourceKind && { sourceKind }),
  })
  const result: unknown = await response.json()
  assert(isReportSnapshot(result))
  assert.equal(result.sourceKind, sourceKind)
  const method = sourceKind === 'view' ? '从智能视图选择' : sourceKind === 'date-project' ? '按日期和课题筛选后选择' : '手选'
  assert(result.selection.startsWith(method + ' ' + notes.length + ' 条记录，'))
  assert.deepEqual(result.citations.map(({ code, version }) => ({ code, version })),
    notes.map(({ version }, i) => ({ code: 'R-' + (i + 1), version })))
  const report = region(desk, '比较与简报')
  await expect(report).toContainText(result.selection)
  await expect(report.locator('time')).toHaveText(result.asOf)
  const evidence = region(report, '依据与版本')
  for (const [i, row] of notes.entries()) {
    const code = 'R-' + (i + 1)
    await evidence.getByLabel('切换来源').selectOption(code)
    await button(evidence, '打开此版依据').click()
    const dialog = page.getByRole('dialog', { name: '记录依据 ' + code + ' · 第 ' + row.version + ' 版', exact: true })
    await expect(dialog.getByText(row.body, { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
  }
}

async function selectRange(page: Page, desk: Locator, scenario: Awaited<ReturnType<typeof seed>>) {
  const { first, last, after, elsewhere, undated, project } = scenario
  await button(desk, '按日期或课题选择').click()
  const range = region(desk, '日期与课题范围')
  const from = range.getByLabel('开始日期')
  const to = range.getByLabel('结束日期')
  const folder = range.getByRole('combobox', { name: '课题', exact: true })
  const inspect = button(range, '预览范围')
  const hit = (row: Note) => range.getByRole('checkbox', { name: new RegExp(row.recordId) })
  await expect(folder.getByRole('option', { name: project.label, exact: true })).toHaveCount(1)
  await expect(inspect).toBeDisabled()
  await from.fill(end)
  await to.fill(start)
  await expect(inspect).toBeDisabled()
  await expect(range.getByRole('alert')).toContainText('开始日期不能晚于结束日期')
  await from.fill(start)
  await to.fill(end)
  await inspect.click()
  await expect(range.getByRole('checkbox')).toHaveCount(3)
  await expect(hit(elsewhere)).toBeVisible()
  await folder.selectOption(project.id)
  await expect(range.getByRole('checkbox')).toHaveCount(0)
  await inspect.click()
  await expect(range).toContainText(/目录命中 3 条。\s*本页符合条件 2 条/)
  await expect(range.getByRole('checkbox')).toHaveCount(2)
  await expect(hit(first)).toHaveAccessibleName(new RegExp('发生于 ' + start))
  await expect(hit(last)).toHaveAccessibleName(new RegExp('发生于 ' + end))
  await checkDeskWidths(page, desk, 'D01 date and project')
  const order = await range.locator('label:has(input[type="checkbox"]) bdi').allTextContents()
  const pinned = order.filter(id => id === first.recordId || id === last.recordId)
  assert.deepEqual(pinned.toSorted(), [first.recordId, last.recordId].sort())
  await button(range, '全选全部结果').click()
  await expect(desk).toContainText('已选 2 / 100 条')
  await preview(page, desk, pinned.map(id => id === first.recordId ? first : last), 'date-project')
  await button(desk, '调整选择').click()
  await button(desk, '清空选择').click()
  await from.fill(start)
  await to.fill(end)
  await folder.selectOption(project.id)
  await inspect.click()
  await expect(range.getByRole('checkbox')).toHaveCount(2)
  // Pin the earlier record first, independently of the catalogue's sort.
  await hit(first).check()
  await button(range, '全选全部结果').click()
  await expect(hit(last)).toBeChecked()
  await expect(desk).toContainText('已选 2 / 100 条')
  await from.fill('')
  await to.fill('')
  await inspect.click()
  await expect(range.getByRole('checkbox')).toHaveCount(4)
  await expect(hit(undated)).toHaveAccessibleName(/第 2 版.*发生日期待补/)
  await expect(hit(undated)).not.toBeChecked()
  await expect(hit(after)).not.toBeChecked()
  await expect(hit(elsewhere)).toHaveCount(0)
  await preview(page, desk, [first, last])
}

export async function reportScopeChecks(page: Page, fixture: Fixture) {
  const scenario = await seed(fixture)
  const posts: string[] = []
  const track = (request: Request) => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'POST' && path.startsWith('/api/v1/reports')) posts.push(path)
  }
  page.on('request', track)
  try {
    await button(region(page, '已保存的简报'), '关闭已保存简报').click()
    const desk = region(page, '简报工作台')
    await selectRange(page, desk, scenario)
    const prose = desk.getByLabel('正文草稿', { exact: true })
    await prose.fill(draft)
    await button(desk, '调整选择').click()
    await button(desk, '返回手选').click()
    const smart = region(desk, '智能视图选区')
    async function review(row: Note) {
      await button(desk, '按智能视图选择').click()
      await button(smart, '核对视图 ' + scenario.view.settings.label).click()
      const rows = smart.getByRole('list', { name: '待选记录' }).getByRole('listitem')
      await expect(rows).toHaveCount(1)
      await expect(rows).toContainText(row.body)
      await expect(rows).toContainText('第 ' + row.version + ' 版')
    }
    await review(scenario.after)
    await button(smart, '取消选择').click()
    await expect(desk).toContainText('已选 2 / 100 条')
    await expect(button(desk, '保存为简报')).toBeEnabled()
    await review(scenario.after)
    await button(smart, '确认替换选区').click()
    await expect(desk).toContainText('已选 1 / 100 条')
    await expect(button(desk, '保存为简报')).toHaveCount(0)
    const revised = await scenario.advance()
    await button(desk, '生成简报预览').click()
    await expect(desk.getByRole('alert')).toHaveText('智能视图或匹配结果已变化，请重新核对视图后再生成。')
    await expect(desk).toContainText('已选 0 / 100 条')
    await expect(button(desk, '生成简报预览')).toBeDisabled()
    await expect(prose).toHaveValue(draft)
    assert.deepEqual(posts, [previewPath, previewPath])
    await review(revised)
    await button(smart, '确认替换选区').click()
    await preview(page, desk, [revised], 'view')
    await expect(prose).toHaveValue(draft)
    await prose.fill('')
    assert.deepEqual(posts, [previewPath, previewPath, previewPath])
  } finally { page.off('request', track) }
}
