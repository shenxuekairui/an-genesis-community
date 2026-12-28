import assert from 'node:assert/strict'
import { expect, type Locator, type Page } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../contracts/identity.ts'
import { modelJob } from '../../contracts/model-job.ts'
import { modelPreview, type ModelOption, type RenderedInputs } from '../../contracts/model-preview.ts'
import { isReportSnapshot } from '../../contracts/report.ts'
import { reportReceipt } from '../../contracts/report-history.ts'
import type { ReportProsePlan } from '../../contracts/report-prose.ts'

export const marker = '简报整理合成实验甲'
export const localModel = { modelId: 'synthetic.prose', name: '合成文字整理', service: '仅本机', text: true, vision: false }
const first = '浓度为 0.100 M（R-1）。🧪复测结果尚未收到。'
const second = '温度可能有影响，仍需核对。'
const prefix = '未选前言🧭。\n', suffix = '\n未选结尾。'
const original = first + '\n' + second
const proposed = second + ' 此外，' + first
const inputBody = prefix + original + suffix
const editedBody = prefix + proposed + suffix
const inputs = { context: '', items: [first, second].map(text => ({ kind: 'text', text })) }
const plan: ReportProsePlan = { parts: [{ index: 1, before: 'paragraph' }, { index: 0, before: 'also' }] }
const reports = '/api/v1/reports'
const prose = reports + '/prose'
const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
const region = (root: Page | Locator, name: string) => root.getByRole('region', { name, exact: true })

function response(page: Page, method: 'GET' | 'POST', path: string) {
  const url = new URL(path, page.url()).href
  return page.waitForResponse(r => r.url() === url && r.request().method() === method)
}

async function click(page: Page, control: Locator, method: 'GET' | 'POST', path: string, status = 200) {
  const [reply] = await Promise.all([response(page, method, path), control.click()])
  assert.equal(reply.status(), status, method + ' ' + path)
  assert.equal(reply.headers()['cache-control'], 'no-store')
  return reply
}

// In this fixture each code point (including 🧭 and 🧪) takes one arrow
// press. The textarea reports UTF-16 offsets. Only observe them here.
async function selectByKeyboard(field: Locator, value: string, before: string, passage = '') {
  await expect(field).toHaveValue(value)
  await field.click()
  await field.press('Control+Home')
  for (const _ of before) await field.press('ArrowRight')
  for (const _ of passage) await field.press('Shift+ArrowRight')

  const expected = { value, start: before.length, end: before.length + passage.length, passage }
  async function check(action: string) {
    const actual = await field.evaluate((node: HTMLTextAreaElement) => ({
      value: node.value, start: node.selectionStart, end: node.selectionEnd,
      passage: node.value.slice(node.selectionStart, node.selectionEnd),
    }))
    assert.deepEqual(actual, expected, (passage ? '简报正文选区' : '句群分组光标') + ' · ' + action)
  }
  // Check navigation first: native readonly in Edge can block arrow keys
  // even though the textarea still exposes the correct original text.
  await check('方向键定位')
  for (const key of ['Delete', 'x']) {
    await field.press(key)
    await check(key + ' 后原文和选区保持不变')
  }
  await expect(field).toHaveAttribute('aria-readonly', 'true')
  await expect(field).toHaveAttribute('inputmode', 'none')
}

async function choose(desk: Locator, model: ModelOption) {
  const recipient = desk.getByRole('combobox', { name: '正文整理模型', exact: true })
  await expect(recipient).toHaveValue('')
  await expect(button(desk, '选择整理范围')).toHaveCount(0)
  await recipient.selectOption(model.modelId)
  await button(desk, '选择整理范围').click()
  const area = region(desk, '简报正文选区')
  const full = area.getByLabel('已保存的简报正文')
  await selectByKeyboard(full, inputBody, prefix, original)
  await button(area, '使用所选原文').click()
  const part = area.getByLabel('第 1 组原文')
  await selectByKeyboard(part, original, first)
  await button(area, '在此分组').click()
  const rows = area.getByRole('list', { name: '句群原文预览' }).getByRole('listitem')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0).getByText(first, { exact: true })).toBeVisible()
  await expect(rows.nth(1).getByText(second, { exact: true })).toBeVisible()
  await button(area, '确认范围，进入下一步').click()
  await expect(area).toContainText('已核对 2 组原句，发送前还需另行确认。')
}

async function evidence(page: Page, panel: Locator, path: string, version: number) {
  await button(panel, '查看依据 R-1').first().click()
  const reply = await click(page, button(panel, '打开此版依据'), 'GET', path + '/versions/' + version + '/citations/R-1')
  assert.deepEqual(await reply.json(), {
    kind: 'record', code: 'R-1', version: 1, body: marker, sections: {},
    fields: [{ metric: '浓度', role: 'actual', raw: '0.100', unit: 'M', decision: 'confirmed', disputed: false, detection: 'quantified' }],
  })
  const dialog = page.getByRole('dialog', { name: '简报依据 R-1 · 第 1 版', exact: true })
  await expect(dialog.getByText(marker, { exact: true })).toBeVisible()
  await expect(dialog).toContainText('0.100 M')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
}

export async function checkProse(page: Page, recordId: string, calls: RenderedInputs[], finish: (raw: string) => void,
  model: ModelOption, beforeConfirmation?: () => void) {
  const posts: string[] = [], polls: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (path.startsWith(reports) && request.method() === 'POST') posts.push(path)
    if (path.startsWith('/api/v1/jobs/')) polls.push(request.method() + ' ' + path)
  })
  await button(page.getByRole('navigation', { name: '实验手记' }), '比较与简报').click()
  const desk = region(page, '简报工作台')
  await desk.getByRole('searchbox', { name: '筛选本页记录' }).fill(marker)
  await desk.getByRole('checkbox', { name: new RegExp(marker) }).check()
  const preview = await click(page, button(desk, '生成简报预览'), 'POST', reports + '/preview')
  assert.deepEqual(preview.request().postDataJSON(), { recordIds: [recordId] })
  const raw: unknown = await preview.json()
  assert(isReportSnapshot(raw))
  const snapshot = raw
  assert.equal(snapshot.version, 1)
  assert.equal(snapshot.citations.length, 1)
  assert(snapshot.comparisons.some(group => group.rows.some(row =>
    row.result.state === 'quantified' && row.result.original === '0.100 M')))
  await button(desk, '编辑正文').click()
  await desk.getByLabel('正文草稿', { exact: true }).fill(inputBody)
  await button(desk, '保存为简报').click()
  const dialog = page.getByRole('dialog', { name: '保存这份简报？' })
  const saved = await click(page, button(dialog, '确认保存第 1 版'), 'POST', reports, 201)
  assert.deepEqual(saved.request().postDataJSON(), { recordIds: [recordId] })
  const operation = preview.headers()['x-report-operation']
  assert(Check(id, operation))
  assert.equal(saved.request().headers()['idempotency-key'], operation)
  const receipt: unknown = await saved.json()
  assert(Check(reportReceipt, receipt) && receipt.version === 1)
  const { reportId } = receipt
  const path = reports + '/' + reportId
  const panel = region(page, '已保存的简报')
  const draft = panel.getByLabel('正文草稿', { exact: true })
  const view = region(panel, '比较与简报')
  const edit = button(panel, '保存简报版本')
  const entry = button(panel, 'AI 整理正文')
  const edition = (version: number, body: string) => ({ reportId, version, body, restores: null, snapshot: { ...snapshot, version } })
  async function commit(version: number, body: string) {
    const [read, write] = await Promise.all([
      response(page, 'GET', path + '?version=' + version),
      click(page, edit, 'POST', path + '/edit', 201),
    ])
    assert.deepEqual(write.request().postDataJSON(), { baseVersion: version - 1, body })
    assert.deepEqual(await write.json(), { reportId, version })
    assert.equal(read.status(), 200)
    assert.deepEqual(await read.json(), edition(version, body))
    await expect(panel.getByText('已保存第 ' + version + ' 版', { exact: true })).toBeVisible()
    await expect(draft).toHaveValue(body)
    await expect(edit).toHaveCount(0)
  }

  await expect(draft).toHaveValue(inputBody)
  await expect(entry).toHaveCount(0)
  await commit(2, inputBody)
  await evidence(page, panel, path, 2)
  const options = await click(page, entry, 'GET', prose + '/models')
  assert.deepEqual(await options.json(), { items: [model] })
  const tool = region(panel, '简报正文整理')
  await choose(tool, model)
  const prior = [reports + '/preview', reports, path + '/edit']
  assert.deepEqual(posts, prior)
  const start = Array.from(prefix).length, end = start + Array.from(first).length
  const scope = { modelId: model.modelId, selection: { reportId, version: 2, ranges: [
    { start, end }, { start: end + 1, end: end + 1 + Array.from(second).length },
  ] } }
  const send = region(tool, '正文发送预览')
  async function inspect() {
    const reply = await click(page, button(tool, '预览整理内容'), 'POST', prose + '/previews')
    assert.deepEqual(reply.request().postDataJSON(), scope)
    assert.equal(reply.request().headers()['idempotency-key'], undefined)
    const shown: unknown = await reply.json()
    assert(Check(modelPreview, shown) && shown.modelId === model.modelId)
    assert.deepEqual(shown.renderedInputs, inputs)
    await expect(send).toContainText(model.service + ' · ' + model.name)
    await expect(send.getByRole('listitem')).toHaveText([first, second])
    await expect(send).not.toContainText('未选')
    await expect(draft).toHaveValue(inputBody)
    assert.equal(calls.length, 0)
    return { previewId: shown.previewId, scopeDigest: shown.scopeDigest }
  }
  const abandoned = await inspect()
  await button(send, '取消预览').click()
  await expect(send).toHaveCount(0)
  const proof = await inspect()
  assert.notEqual(proof.previewId, abandoned.previewId)
  const inspected = [...prior, prose + '/previews', prose + '/previews']
  assert.deepEqual(posts, inspected)
  beforeConfirmation?.()
  const submission = await click(page, button(send, '确认发送给模型'), 'POST', prose + '/jobs', 202)
  assert.deepEqual(submission.request().postDataJSON(), proof)
  assert(Check(id, submission.request().headers()['idempotency-key']))
  const job: unknown = await submission.json()
  assert(Check(modelJob, job) && job.modelId === model.modelId && job.status === 'running')
  await expect.poll(() => calls.length).toBe(1)
  assert.deepEqual(calls, [inputs])
  assert.deepEqual(polls, [])
  const { jobId } = job
  const status = '/api/v1/jobs/' + jobId
  const review = prose + '/jobs/' + jobId + '/review'
  let clicks = 0
  async function checkStatus() {
    clicks++
    const reply = await click(page, button(tool, '查看整理状态'), 'GET', status)
    const state: unknown = await reply.json()
    assert(Check(modelJob, state) && state.jobId === jobId && state.modelId === model.modelId)
    return state.status
  }
  assert.equal(await checkStatus(), 'running')
  await expect(region(tool, '正文整理建议')).toHaveCount(0)
  assert.deepEqual(posts, [...inspected, prose + '/jobs'])
  finish(JSON.stringify(plan))
  // The server can still be rechecking the edition. Each read must come
  // from another user click and only a successful one may request review.
  const [reply] = await Promise.all([
    response(page, 'POST', review),
    expect.poll(checkStatus, { timeout: 7000 }).toBe('succeeded'),
  ])
  assert.equal(reply.status(), 200)
  assert.deepEqual(reply.request().postDataJSON(), scope)
  assert.equal(reply.request().headers()['idempotency-key'], undefined)
  assert.deepEqual(await reply.json(), plan)
  const suggestion = region(tool, '正文整理建议')
  await expect(suggestion.getByText(original, { exact: true })).toBeVisible()
  await expect(suggestion.getByText(proposed, { exact: true })).toBeVisible()
  await expect(suggestion).not.toContainText('未选')
  await expect(draft).toHaveValue(inputBody)
  await expect(edit).toHaveCount(0)

  const current = await click(page, button(suggestion, '填入正文草稿'), 'GET', path)
  assert.deepEqual(await current.json(), edition(2, inputBody))
  await expect(draft).toHaveValue(editedBody)
  await expect(panel).toContainText('整理建议已填入正文草稿')
  await expect(entry).toHaveCount(0)
  await expect(edit).toBeEnabled()
  const reviewed = [...inspected, prose + '/jobs', review]
  assert.deepEqual(posts, reviewed)
  await commit(3, editedBody)
  await evidence(page, panel, path, 3)
  await panel.getByLabel('查看版本号').fill('2')
  const earlier = await click(page, button(panel, '查看此版'), 'GET', path + '?version=2')
  assert.deepEqual(await earlier.json(), edition(2, inputBody))
  await expect(region(view, '简报正文')).toContainText(inputBody)
  await expect(entry).toHaveCount(0)
  await button(panel, '返回最新版').click()
  await expect(draft).toHaveValue(editedBody)
  assert.deepEqual(posts, [...reviewed, path + '/edit'])
  assert.deepEqual(polls, Array(clicks).fill('GET ' + status))
  assert.deepEqual(calls, [inputs])
}
