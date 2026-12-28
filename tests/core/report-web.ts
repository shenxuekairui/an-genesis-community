import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, type Page } from '@playwright/test'
import type { RecordReceipt } from '../../contracts/records.ts'
import { checkDeskWidths } from './desk-widths.ts'
import { isReportSnapshot } from '../../contracts/report.ts'
import type { sourceFixture } from './source-fixture.ts'

export async function checkReport(page: Page, fixture: Awaited<ReturnType<typeof sourceFixture>>) {
  const { alpha } = fixture
  const marker = '合成简报依据甲'
  const draft = '独立草稿乙'
  const entry = await fixture.app.inject({ method: 'POST', url: '/api/v1/records',
    headers: { origin: fixture.origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': randomUUID() },
    payload: { kind: 'discussion', body: marker },
  })
  assert.equal(entry.statusCode, 201)
  const record = entry.json<RecordReceipt>()
  const nav = page.getByRole('navigation', { name: '实验手记' })
  const open = () => nav.getByRole('button', { name: '比较与简报', exact: true }).click()
  await open()
  const desk = page.getByRole('region', { name: '简报工作台' })
  const action = (name: string) => desk.getByRole('button', { name, exact: true })
  await desk.getByRole('searchbox', { name: '筛选本页记录' }).fill(marker)
  await desk.getByRole('checkbox', { name: new RegExp(marker) }).check()
  const [reply] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/reports/preview'),
    action('生成简报预览').click(),
  ])
  assert.equal(reply.status(), 200)
  assert.deepEqual(reply.request().postDataJSON(), { recordIds: [record.recordId] })
  const snapshot = await reply.json()
  assert(isReportSnapshot(snapshot))
  assert.equal(snapshot.citations[0]?.version, record.version)
  await action('查看依据 R-1').first().click()
  await action('打开此版依据').click()
  const dialog = page.getByRole('dialog', { name: /记录依据 R-1/ })
  await expect(dialog.getByText(marker, { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await action('编辑正文').click()
  const body = desk.getByLabel('正文草稿', { exact: true })
  await body.fill(draft)
  await nav.getByRole('button', { name: 'AI 整理', exact: true }).click()
  await open()
  await expect(body).toHaveValue(draft)
  await checkDeskWidths(page, desk, 'D02')
  // Exercise the actual production iframe under the host CSP. Intercept only
  // the OS boundary so this test never opens a print dialog or saves a file.
  await page.evaluate(() => {
    function capture(event: Event) {
      const frame = event.target
      if (!(frame instanceof HTMLIFrameElement) || frame.title !== '简报打印版' ||
          !frame.contentDocument?.querySelector('main > header time') || !frame.contentWindow) return
      document.removeEventListener('load', capture, true)
      const win = frame.contentWindow
      win.print = () => {
        const doc = win.document
        const host = document.documentElement.dataset
        host.printedAt = doc.querySelector('main > header time')?.textContent ?? ''
        host.draftPrinted = String(doc.body.textContent.includes('独立草稿乙'))
        host.printScripts = String(doc.scripts.length)
        win.dispatchEvent(new Event('afterprint'))
      }
    }
    document.addEventListener('load', capture, true)
  })
  await action('系统打印或另存为 PDF').click()
  await expect(desk.getByText('是否打印或保存请以系统结果为准。')).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('data-printed-at', snapshot.asOf)
  await expect(page.locator('html')).toHaveAttribute('data-draft-printed', 'false')
  await expect(page.locator('html')).toHaveAttribute('data-print-scripts', '0')
  await expect(page.locator('iframe[title="简报打印版"]')).toHaveCount(0)
  console.log('PASS D02 Web — same snapshot, isolated print frame and cleanup, OS print dialog stubbed')
  const [download] = await Promise.all([page.waitForEvent('download'), action('打印完整快照').click()])
  assert.equal(download.suggestedFilename(), 'an-genesis-report-v1.html')
  const text = await readFile(await download.path(), 'utf8')
  assert(text.includes('R-1') && text.includes(snapshot.title) && !text.includes(draft) && !text.includes(record.recordId))
  for (const [name, ext] of [['下载 Markdown', 'md'], ['下载 CSV', 'csv']] as const) {
    const [file] = await Promise.all([page.waitForEvent('download'), action(name).click()])
    assert.equal(file.suggestedFilename(), 'an-genesis-report-v1.' + ext)
    const contents = await readFile(await file.path(), 'utf8')
    assert(contents.includes(snapshot.asOf) && contents.includes(snapshot.title))
    assert(!contents.includes(record.recordId) && !contents.includes(draft))
  }
  await body.fill('')
  console.log('PASS D01 Web — choose, preview, open pinned revision, preserve draft on return, download HTML, Markdown and CSV')
}
