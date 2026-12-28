import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { expect, type Browser, type Page } from '@playwright/test'

export const parts = ['蓝瓶实验静置十分钟后仍为浅蓝色', '白瓶实验静置十分钟后保持无色', '对照讨论认为应先列白瓶作为参照']
export const caption = 'S1 第 07 页 双瓶颜色观察'
export const filename = 'S1-07-双瓶颜色观察.png'
const reason = '依据合成纸页 S1 第 07 页的对照讨论，先列白瓶'
const gap = '未记录室温'
const task = '下次观察前登记室温'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

export async function paper(browser: Browser) {
  // Rasterize the same printable, self-contained test sheet used for device checks.
  const page = await browser.newPage({ viewport: { width: 784, height: 1150 } })
  try {
    await page.setContent(await readFile(new URL('../device/S1.html', import.meta.url), 'utf8'))
    for (const text of [...parts, '第 07 页', gap, task]) await page.getByText(text).first().waitFor()
    return await page.locator('main').screenshot({ type: 'png' })
  } finally { await page.close() }
}

export async function reviseAndRead(page: Page) {
  const shown = page.locator('section[aria-label="工作流"] strong[aria-live]')
  await expect(shown).toHaveText('第 1 版')
  await button(page, '修订工作流').click()
  await button(page, '上移第 2 步').press('Enter')
  await page.getByLabel('第 1 步原因', { exact: true }).fill(reason)
  await page.getByLabel('缺项', { exact: true }).fill(gap)
  await page.getByLabel('行动项', { exact: true }).fill(task)
  const submit = button(page, '保存修订')
  await expect(submit).toBeDisabled()
  await page.getByLabel('我已确认行动项').check()
  const [reply] = await Promise.all([
    page.waitForResponse(r => r.url().includes('/api/v1/workflows/') && r.request().method() === 'PATCH'),
    submit.press('Enter'),
  ])
  assert.equal(reply.status(), 200)
  await expect(shown).toHaveText('第 2 版')
  await button(page, '上一版').click()
  await expect(shown).toHaveText('第 1 版')
  await expect(page.getByText(task, { exact: true })).toHaveCount(0)
  await button(page, '下一版').click()
  await expect(shown).toHaveText('第 2 版')
}

export async function checkMarkdown(outside: string) {
  assert(outside.includes('固定版本 v2'))
  assert(outside.includes('**去重独立运行数**：2'))
  assert(outside.includes(reason))
  assert(outside.split('## 缺口与未决事项')[1]?.split('## 待办事项')[0]?.includes(gap))
  assert.equal(outside.split('## 待办事项')[1]?.trim(), '- [ ] ' + task)
  const steps = outside.split('## 关联记录与固定版本明细')[0]!.split('### 步骤 ').slice(1)
  assert.equal(steps.length, 3)
  for (const [i, index] of [1, 0, 2].entries()) {
    assert(steps[i]!.startsWith(String(i + 1) + '：') && steps[i]!.includes(parts[index]!))
    assert(steps[i]!.includes('**关联记录**：') && !steps[i]!.includes('**关联记录**：无'))
  }
  const records = outside.split('## 关联记录与固定版本明细')[1]!.split(/^### /m).slice(1)
  assert.equal(records.length, 3)
  for (const part of parts) {
    const record = records.find(text => text.includes(part))!
    assert(record.includes('（v1）') && record.includes('#### 证据清单') && record.includes('未选择随附'))
  }
  if (process.argv.includes('--save-sample')) {
    await writeFile(new URL('../../.local/G07-S1.md', import.meta.url), outside, { flag: 'wx' })
  }
}
