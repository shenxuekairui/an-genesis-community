import assert from 'node:assert/strict'
import { expect, type Page } from '@playwright/test'
import { isBatchPreview, isBatchPreviewRequest } from '../../contracts/batches.ts'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const table = (page: Page) => page.getByRole('textbox', { name: '原始表格' })

async function checkEmpty(page: Page) {
  const state = await page.evaluate(async () => {
    const reply = await Promise.all(['/records', '/samples'].map(async path => {
      const response = await fetch('/api/v1' + path + '?limit=1', { cache: 'no-store' })
      if (response.status !== 200) throw new Error(path + ' ' + response.status)
      return response.json()
    }))
    return [reply[0].items.length, reply[0].distinctRunCount, reply[1].items.length]
  })
  assert.deepEqual(state, [0, 0, 0])
}

async function review(page: Page, columns: string[], expected: number[], values: object[]) {
  for (const [index, name] of columns.entries()) {
    await page.getByRole('combobox', { name: new RegExp('^' + name + '（') }).selectOption({ index: index + 1 })
  }
  await button(page, '复核所选行').click()
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/batches/preview')),
    button(page, '确认预检').click(),
  ])
  assert.equal(response.status(), 200)
  const input: unknown = response.request().postDataJSON()
  const output: unknown = await response.json()
  assert(isBatchPreviewRequest(input) && isBatchPreview(output, input))
  assert.deepEqual(input.rows.map(row => row.changes), values)
  assert.deepEqual(input.selectedRowIds, input.rows.map(row => row.rowId))
  const [addedRuns, addedSamples, addedReadings] = expected
  assert.deepEqual(output.counts, { addedRuns, addedSamples, addedReadings })
  const passed = expected.some(Boolean)
  assert.equal(output.canCommit, passed)
  const panel = page.getByRole('region', { name: '所选行复核' })
  await expect(panel.getByText(passed ? '送验行预检通过' : '送验行未通过预检', { exact: true })).toBeVisible()
  await expect(panel).toContainText('预计新增运行 ' + addedRuns + '、样品 ' + addedSamples + '、读数 ' + addedReadings + '。尚未提交。')
}

async function discard(page: Page) {
  await button(page, '放弃草稿').click()
  await button(page, '确认放弃').click()
  await expect(table(page)).toHaveValue('')
  await expect(page.getByRole('region', { name: '所选行复核' })).toHaveCount(0)
}

export async function batchChecks(first: Page, peer: Page, other: Page) {
  const sent: string[] = []
  const home: unknown[] = []
  first.on('request', request => {
    const path = new URL(request.url()).pathname
    // Returning to the home screen may refresh pinned views. Only that
    // exact, read-only request may accompany the four preview requests.
    if (path === '/api/v1/search/views/list' && request.method() === 'POST') {
      home.push([request.postDataJSON(), request.headers()['idempotency-key']])
      return
    }
    if (path.startsWith('/api/v1/') && request.method() !== 'GET') sent.push(path)
  })
  await checkEmpty(peer)
  await button(first, '批量预检').click()
  const raw = '正文\n合成试验甲\n合成试验乙\n合成试验丙'
  await table(first).fill(raw)
  await button(first, '录入').click()
  await button(first, '保留草稿退出').click()
  await expect(first.getByText(/批量预检的原始表格只保留在本页/)).toBeVisible()
  await button(first, '批量预检').click()
  await expect(table(first)).toHaveValue(raw)
  for (const page of [peer, other]) {
    await button(page, '批量预检').click()
    await expect(table(page)).toHaveValue('')
  }
  await peer.setViewportSize({ width: 390, height: 844 })
  await button(peer, '更多').click()
  await button(peer, '批量预检').click()
  await table(peer).fill('正文\n窄屏核对')
  await review(peer, ['运行正文'], [1, 0, 0], [{ body: '窄屏核对' }])
  assert(await peer.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  await discard(peer)
  await first.context().setOffline(true)
  await expect(first.getByText(/当前离线，可继续编辑表格和选行/)).toBeVisible()
  await expect(button(first, '复核所选行')).toHaveCount(0)
  await first.context().setOffline(false)
  await expect(table(first)).toHaveValue(raw)
  await review(first, ['运行正文'], [3, 0, 0], ['甲', '乙', '丙'].map(n => ({ body: '合成试验' + n })))
  await discard(first)
  console.log('PASS batch: draft survives navigation and offline, isolated sessions, 390px review, three runs previewed')

  await first.getByRole('radio', { name: '每行一个样品' }).check()
  await table(first).fill('| 名称 | 状态 |\n|---|---|\n| 甲 | 常温 |\n| 乙 | 冷藏 |\n| 丙 | 密封 |')
  await review(first, ['样品名称', '样品状态'], [0, 3, 0],
    [{ label: '甲', state: '常温' }, { label: '乙', state: '冷藏' }, { label: '丙', state: '密封' }])
  await discard(first)

  await first.getByRole('radio', { name: '每行一个读数' }).check()
  const csv = '项目,状态,数值,单位\r\n"电位,甲",quantified,-1.40,mV\r\n乙,quantified,0,mV\r\n丙,pending,,\r\n丁,quantified,3,'
  const [picker] = await Promise.all([first.waitForEvent('filechooser'), button(first, '导入 CSV').click()])
  await picker.setFiles({ name: 'readings.csv', mimeType: 'text/csv', buffer: Buffer.from('\uFEFF' + csv) })
  await expect(table(first)).toHaveValue(csv.replaceAll('\r\n', '\n'))
  await expect(first.getByRole('combobox', { name: '表格格式' })).toHaveValue('csv')
  const fields = ['读数名称', '读数状态', '原始数值', '单位']
  const values = [{ label: '电位,甲', status: 'quantified', raw: '-1.40', unit: 'mV' },
    { label: '乙', status: 'quantified', raw: '0', unit: 'mV' }, { label: '丙', status: 'pending' }].map(reading => ({ reading }))
  await review(first, fields, [0, 0, 0], [...values, { reading: { label: '丁', status: 'quantified', raw: '3' } }])
  await expect(first.getByText('行值无效', { exact: true })).toBeVisible()
  await first.getByRole('checkbox', { name: '选择第 5 行' }).uncheck()
  await review(first, fields, [1, 0, 3], values)
  await discard(first)
  for (const request of home) assert.deepEqual(request, [{ pinnedOnly: true }, undefined])
  assert.deepEqual(sent, Array(4).fill('/api/v1/batches/preview'))
  await checkEmpty(peer)
  console.log('PASS batch: three samples, rejected missing unit, selected three readings in one run, no records or samples written')
}
