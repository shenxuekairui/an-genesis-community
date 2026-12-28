// node tests/core/report-print.ts — trusted synthetic renderReport output only.
// No server, browser profile, file download or persistent PDF is required.
import assert from 'node:assert/strict'
import { chromium, type Page } from '@playwright/test'
import { renderReport, type ReportSnapshot } from '../../modules/render/report/index.ts'
import { printedPages } from './report-pdf-inspect.ts'

const asOf = '2026-12-24T12:00:00.157Z'
const empty: ReportSnapshot = {
  title: '空白简报', version: 2, selection: '没有可用记录', asOf,
  statements: [], comparisons: [], citations: [],
}
const report: ReportSnapshot = {
  title: '合成电解简报', version: 7, selection: '三组实验与次日回传', asOf,
  citations: [
    { code: 'R-1', version: 4, label: '实验记录' },
    { code: 'A-2', version: 5, analysisVersion: 3, label: '定量分析' },
  ],
  statements: [
    { kind: 'executed', text: '三次电解，一次回传。', refs: ['R-1', 'A-2'] },
    { kind: 'gap', text: '没有已确认的产率。', refs: [] },
  ],
  comparisons: [{ metric: '电位', context: '同一参比', unit: 'V', rows: [
    { subject: '空白对照', refs: ['R-1'], result: { state: 'quantified', value: 0, original: '0.00 V',
      decision: 'confirmed', disputed: false, role: 'result' } },
    ...Array.from({ length: 96 }, (_, i) => ({
      subject: '第' + String(i + 1).padStart(3, '0') + '行', refs: ['R-1'],
      result: { state: 'quantified', value: -1.4, original: '-1.40 V', decision: 'confirmed',
        disputed: false, role: 'actual' } as const,
    })),
    { subject: '附加测量', refs: ['A-2'], result: { state: 'excluded', reason: '参比尚未核实' } },
  ] }],
}

async function verify(page: Page, snapshot: ReportSnapshot, expected: string[]) {
  await page.emulateMedia({ media: 'print' })
  await page.setContent(renderReport(snapshot))
  assert.equal(await page.locator('script, iframe, object, [src], [href]:not([href^="#ref-"])').count(), 0)
  assert.equal(await page.locator('tbody tr').count(), snapshot === report ? 98 : 0)
  const text = await page.locator('body').innerText()
  const pdf = await page.pdf({ format: 'A4', preferCSSPageSize: true, printBackground: true })
  const { pages, embedded } = printedPages(pdf)
  assert(snapshot === report ? pages.length >= 3 : pages.length === 1)
  for (const phrase of [snapshot.title, '简报第 ' + snapshot.version + ' 版', asOf, snapshot.selection, ...expected]) {
    assert(text.includes(phrase), 'Missing HTML content: ' + phrase)
    assert(pages.some(page => page.includes(phrase.replace(/\s+/gu, ''))), 'Missing printed content: ' + phrase)
  }
  if (snapshot === report) {
    const markers = Array.from({ length: 96 }, (_, i) => '第' + String(i + 1).padStart(3, '0') + '行')
    const printed = pages.join('')
    assert(printed.includes('空白对照0V已确认·定量结果原始表达0.00V'), 'Missing zero control')
    for (const row of markers) assert.equal(printed.split(row).length, 2, 'Lost or duplicated row ' + row)
    assert.equal(printed.split('-1.4V已确认·实际条件原始表达-1.40V').length - 1, markers.length)
    assert(pages.filter(page => page.includes('同一参比')).length >= 2, 'Missing repeated group header')
  }
  return { title: snapshot.title, pages: pages.length, bytes: pdf.length, embeddedFonts: embedded }
}

const browser = await chromium.launch({ channel: 'msedge', headless: true,
  args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'] })
try {
  const context = await browser.newContext({ offline: true, javaScriptEnabled: false, serviceWorkers: 'block', acceptDownloads: false })
  let requests = 0
  await context.route('**/*', route => { requests++; return route.abort('blockedbyclient') })
  const page = await context.newPage()
  const detailed = await verify(page, report, ['三次电解，一次回传。', '没有已确认的产率。', '0 V', '0.00 V', '-1.4 V', '-1.40 V',
    '参比尚未核实', '实验记录 · 第 4 版', '定量分析 · 第 5 版 · 分析第 3 版'])
  const blank = await verify(page, empty, ['没有可比较的结果，现有依据不足。'])
  assert.equal(requests, 0, 'Unexpected network attempt')
  await context.close()
  console.log('PASS', { detailed, blank, requests })
} finally { await browser.close() }
