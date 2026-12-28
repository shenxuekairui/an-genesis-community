import assert from 'node:assert/strict'
import { expect, type Page } from '@playwright/test'
import sharp from 'sharp'
import type { RenderedInputs } from '../../contracts/model-preview.ts'
import type { CreateRecord, RecordReceipt } from '../../contracts/records.ts'
import { syntheticPage } from './model-crop-web.ts'
import { checkDeskWidths } from './desk-widths.ts'
import type { sourceFixture } from './source-fixture.ts'

const lines = [
  '纸条长度观察', '两组长度如何比较', '按编号分别测量，保留两次独立实验记录。',
  '01 实验 / 甲', '甲组放置五分钟后长 3 cm', '02 实验 / 乙', '乙组放置五分钟后长 4 cm',
  '03 讨论 / 已进行', '讨论建议列甲作为参照', '缺项 未记录室温', '行动 下次登记室温',
]
export function photoDraftAnswer() {
  return JSON.stringify({ transcript: lines.join('\n'), suggestions: [
    ['observation', lines[4]], ['observation', lines[6]], ['interpretation', lines[8]],
    ['operation', '行动 下次登记室温'], ['result', '缺项 未记录室温'],
  ].map(([role, value]) => ({ inputIndices: [0], role, value, reason: '合成图上可见', uncertain: false })) })
}

export async function checkPhotoDrafts(page: Page, fixture: Awaited<ReturnType<typeof sourceFixture>>,
  calls: RenderedInputs[], modelId: string) {
  const paper = await page.context().newPage()
  let image: Buffer
  try {
    await paper.setContent('<main style="width:600px;padding:40px;font:22px/1.8 sans-serif;white-space:pre-wrap"></main>')
    await paper.locator('main').evaluate((e, text) => { e.textContent = text }, lines.join('\n'))
    const rendered = await paper.locator('main').screenshot()
    image = await sharp(rendered).threshold(180).png({ palette: true, colours: 2, dither: 0, compressionLevel: 9 }).toBuffer()
    assert(image.length <= fixture.storage.maxFileBytes)
  } finally { await paper.close() }
  const source = await syntheticPage(fixture, image)
  const [sourceId] = source.key.split('/')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const select = (name: string) => page.getByRole('combobox', { name, exact: true })
  await page.getByRole('navigation', { name: '实验手记' }).getByRole('button', { name: 'AI 整理', exact: true }).click()
  await page.getByRole('checkbox', { name: '启用 AI 整理', exact: true }).check()
  await select('图片模型').selectOption(modelId)
  await button('保存模型设置').click()
  await select('已保存的来源').selectOption(source.key)
  await select('图片页码').selectOption('1')
  await button('添加整页').click()
  await button('预览发送内容').click()
  const send = button('确认发送给模型')
  await expect(send).toBeEnabled()
  assert.equal(calls.length, 0)
  await send.click()
  await button('核对实验草稿').click()
  const panel = page.getByRole('region', { name: '照片实验草稿' })
  const check = panel.getByRole('checkbox')
  const save = button('确认保存为实验草稿')
  await expect(save).toBeDisabled()
  await expect(panel.getByRole('textbox', { name: '实验目的' })).toHaveValue(/两组长度如何比较/)
  await expect(panel.getByRole('textbox', { name: '待办' })).toHaveValue(/下次登记室温/)
  await checkDeskWidths(page, panel, '照片实验草稿')
  if (process.env.ELN_PHOTO_PREVIEW === '1') {
    await page.setViewportSize({ width: 1440, height: 1800 })
    await panel.evaluate(e => e.scrollIntoView({ block: 'center' }))
    await panel.screenshot({ path: '.local/desktop-combined.png' })
  }
  assert.equal(calls[0]?.items.length, 1)
  assert.equal(calls[0]?.items[0]?.kind, 'image')
  assert.equal(calls[0]?.context, '')
  const records = async (spaceId: string) => (await fixture.owner.query(
    'SELECT snapshot FROM records WHERE space_id=$1', [spaceId])).rows
  assert.equal((await records(fixture.alpha.spaceId)).length, 0)
  const ids = new Set<string>()
  for (const index of [3, 5]) {
    await button(lines[index]!).click()
    const observation = panel.getByRole('textbox', { name: '观察', exact: true })
    assert((await observation.inputValue()).includes(lines[index + 1]!))
    assert(!(await observation.inputValue()).includes(lines[index === 3 ? 6 : 4]!))
    await expect(panel.getByRole('textbox', { name: '待办' })).toHaveCount(0)
    await button('补充其他栏目').click()
    await expect(panel.getByRole('textbox', { name: '待办' })).toHaveValue('')
    await button('收起空白项').click()
    if (index === 3 && process.env.ELN_PHOTO_PREVIEW === '1') await panel.screenshot({ path: '.local/desktop-group.png' })
    await check.check()
    const body = panel.getByRole('textbox', { name: '正文', exact: true })
    await body.fill('人工核对 · ' + lines[index])
    await expect(save).toBeDisabled()
    await check.check()
    const [reply] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/records'),
      save.click(),
    ])
    assert.equal(reply.status(), 201)
    const input: CreateRecord = reply.request().postDataJSON()
    assert.equal(input.kind, 'experiment')
    assert.equal(input.execution, 'draft')
    assert.deepEqual(input.sourceRefs, [{ sourceId, version: 1, locator: { kind: 'page', page: 1 } }])
    const created: RecordReceipt = await reply.json()
    assert.equal(created.version, 1)
    assert.equal(created.runId, undefined)
    await expect(panel.getByText(created.recordId, { exact: false })).toBeVisible()
    ids.add(created.recordId)
  }
  assert.equal(ids.size, 2)
  await button(lines[3]!).click()
  await expect(save).toHaveCount(0)
  const rows = await records(fixture.alpha.spaceId)
  assert.equal(rows.length, 2)
  for (const { snapshot } of rows) {
    assert(ids.has(snapshot.recordId))
    assert.equal(snapshot.execution, 'draft')
    assert.match(snapshot.body, /^人工核对/)
    assert.equal(snapshot.sections.interpretation, undefined)
    assert.equal(snapshot.sections.todo, undefined)
  }
  assert.equal((await records(fixture.beta.spaceId)).length, 0)
}
