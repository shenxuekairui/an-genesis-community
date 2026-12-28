import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual as same } from 'node:util'
import { expect, type Locator, type Page, type Request } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../contracts/identity.ts'
import { isReportSnapshot } from '../../contracts/report.ts'
import { isSavedReport, reportCitation, reportReceipt } from '../../contracts/report-history.ts'
import { facts } from './blind-handoff-case.ts'
import type { seedBlind } from './blind-handoff-seed.ts'

// Operator only. Join by A/B/C with blindCase(...).mapping.records, never by
// the numeric suffix: the ZIP sorts IDs while the report uses picker order.
export const blindReportCodes = { A: 'R-1', B: 'R-2', C: 'R-3' } as const
const pins = [
  { code: blindReportCodes.A, version: 1, body: facts.a },
  { code: blindReportCodes.B, version: 2, body: facts.b },
  { code: blindReportCodes.C, version: 1, body: facts.c },
]
const all = pins.map(pin => pin.code)
const label = '实验 · 2026-12-22'
const selection = '手选 3 条记录，含关联测量和输入全部在选区内的分析。仅列结构化数值和状态，正文与原件请查引文。'
const summary = '所选 3 条记录中，按运行去重共开展 3 次（进行中 0，已结束 3，中止 0）。按回传事件去重共 1 次，不按文件或分析版本计数。'
const returned = '已登记检测回传，回传本身不表示已定量。'
const gap = '缺少已确认的定量结果，依据不足，无法比较结果高低。'
const next = '核对缺测项、争议值与选用的分析版本。'
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (root: Page | Locator, name: string) => root.getByRole('region', { name, exact: true })

// Independent text pins for this unstructured three-record selection. The
// preview supplies only the report clock, not the workflow commit time.
function markdown(asOf: string) {
  return Buffer.from([
    '# 实验简报', '', '简报第 1 版 · 数据截止 ' + asOf, '', '选用范围　' + selection,
    '', '## 已执行', '', '- ' + summary + '　（依据 R-1、R-2、R-3）', '- ' + returned + '　（依据 R-2）',
    '', '## 缺项', '', '- ' + gap + '　（依据 R-1、R-2、R-3）',
    '', '## 下一步', '', '- ' + next + '　（依据 R-1、R-2、R-3）',
    '', '## 比较明细', '', '没有可比较的结果，现有依据不足。', '', '## 依据与版本', '',
    ...pins.map(({ code, version }) => '- ' + code + ' · ' + label + ' · 第 ' + version + ' 版'), '',
  ].join('\n'))
}

async function visible(view: Locator, asOf: string) {
  await expect(view.locator('time')).toHaveText(asOf)
  const points = region(view, '简报要点')
  const done = region(points, '已执行').getByRole('listitem')
  await expect(done.locator('p')).toHaveText([summary, returned])
  await expect(done.nth(0).getByRole('button')).toHaveText(all)
  await expect(done.nth(1).getByRole('button')).toHaveText([blindReportCodes.B])
  await expect(region(points, '缺项')).toContainText(gap)
  await expect(region(points, '下一步')).toContainText(next)
  await expect(view).not.toContainText(/排名|最高|最低|最优|导致|归因|已确认 · 定量结果/)
}

export async function blindReport(page: Page, seed: Awaited<ReturnType<typeof seedBlind>>,
  track: (key: string) => void): Promise<Buffer> {
  const base = new URL('/api/v1/reports', page.url()).href
  const wait = (method: 'GET' | 'POST', path: string) =>
    page.waitForResponse(r => r.request().method() === method && r.url() === base + path)
  const writes: string[] = []
  function observe(request: Request) {
    if (!request.url().startsWith(base) || request.method() === 'GET') return
    writes.push(request.method() + ' ' + new URL(request.url()).pathname)
    const key = request.headers()['idempotency-key']
    if (Check(id, key)) track(key)
  }
  page.on('request', observe)
  try {
    const recordIds = seed.records.map(row => row.recordId)
    assert.equal(new Set(recordIds).size, 3)
    assert.deepEqual(seed.records.map(row => row.version), [1, 2, 1])
    await button(page.getByRole('navigation', { name: '实验手记' }), '比较与简报').click()
    const desk = region(page, '简报工作台')
    for (const recordId of recordIds) await desk.getByRole('checkbox', { name: new RegExp(recordId) }).check()
    const [preview] = await Promise.all([wait('POST', '/preview'), button(desk, '生成简报预览').click()])
    assert(preview.status() === 200 && same(preview.request().postDataJSON(), { recordIds }))
    const operation = preview.headers()['x-report-operation']
    assert(Check(id, operation))
    const snapshot: unknown = await preview.json()
    assert(isReportSnapshot(snapshot))
    const { asOf } = snapshot
    assert(same(snapshot, {
      title: '实验简报', version: 1, selection, asOf, comparisons: [],
      citations: pins.map(({ code, version }) => ({ code, version, label })),
      statements: [
        { kind: 'executed', text: summary, refs: all },
        { kind: 'executed', text: returned, refs: [blindReportCodes.B] },
        { kind: 'gap', text: gap, refs: all },
        { kind: 'next', text: next, refs: all },
      ],
    }), 'Unexpected three-record report projection')
    await visible(region(desk, '比较与简报'), asOf)

    await button(desk, '保存为简报').click()
    const confirm = page.getByRole('dialog', { name: '保存这份简报？', exact: true })
    const [created, read] = await Promise.all([
      wait('POST', ''),
      page.waitForResponse(r => r.request().method() === 'GET' && r.url().startsWith(base + '/') &&
        r.url().endsWith('?version=1')),
      button(confirm, '确认保存第 1 版').click(),
    ])
    assert(created.status() === 201 && same(created.request().postDataJSON(), { recordIds }))
    assert(created.request().headers()['idempotency-key'] === operation)
    const receipt: unknown = await created.json()
    assert(Check(reportReceipt, receipt) && receipt.version === 1)
    const path = '/' + receipt.reportId
    assert(read.status() === 200 && read.url() === base + path + '?version=1')
    const saved: unknown = await read.json()
    assert(isSavedReport(saved) && same(saved, { ...receipt, body: '', restores: null, snapshot }))
    const panel = region(page, '已保存的简报')
    const view = region(panel, '比较与简报')
    await visible(view, asOf)
    await expect(panel.getByLabel('正文草稿', { exact: true })).toHaveValue('')
    const summaryRow = region(view, '已执行').getByRole('listitem').filter({ hasText: summary })
    for (const { code, version, body } of pins) {
      await button(summaryRow, '查看依据 ' + code).click()
      const [reply] = await Promise.all([
        wait('GET', path + '/versions/1/citations/' + code), button(view, '打开此版依据').click(),
      ])
      assert.equal(reply.status(), 200)
      const citation: unknown = await reply.json()
      assert(Check(reportCitation, citation) && same(citation, {
        kind: 'record', code, version, body, sections: {}, fields: [],
      }), 'Wrong fixed record citation for ' + code)
      const detail = page.getByRole('dialog', { name: '简报依据 ' + code + ' · 第 ' + version + ' 版', exact: true })
      const original = detail.locator('p[dir="auto"]')
      await expect(original).toBeVisible()
      assert(await original.textContent() === body, 'Wrong displayed evidence for ' + code)
      await page.keyboard.press('Escape')
      await expect(detail).toBeHidden()
    }

    const [file] = await Promise.all([page.waitForEvent('download'), button(panel, '下载 Markdown').click()])
    try {
      assert(file.suggestedFilename() === 'an-genesis-report-v1.md')
      const bytes = await readFile(await file.path())
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      const forbidden = [...seed.forbidden, ...pins.map(pin => pin.body), facts.s2, facts.s4, facts.s5,
        facts.decision, facts.reason, facts.returnText, '合成交接笔记', 'KEEP_SLOT', 'NMR_L18']
      assert(!forbidden.some(value => text.includes(value)), 'Private or unselected material in report')
      assert(!/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i.test(text), 'Internal ID in report')
      assert(bytes.equals(markdown(asOf)), 'Saved Markdown differs from the independent report text')
      assert(same(writes, ['POST /api/v1/reports/preview', 'POST /api/v1/reports']), 'Unexpected report write')
      return bytes
    } finally { await file.delete() }
  } finally { page.off('request', observe) }
}
