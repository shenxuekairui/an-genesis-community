import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { Page } from '@playwright/test'

type TestState = { storage: { quotaBytes: number }, uploads(): number, statuses: number[], errors: string[] }

// Exercise the compiled product against a disposable real API. Only the local
// disk-full condition is injected. Do not consume the host's actual free space.
export async function capacity(page: Page, state: TestState) {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const field = page.getByLabel('文字说明或粘贴内容')
  const text = '合成容量验证'
  await field.fill(text)
  const managed = Buffer.alloc(120, 0x41)
  await page.getByTestId('capture-files-input').setInputFiles([
    { name: 'managed.bin', mimeType: 'application/octet-stream', buffer: managed },
    { name: 'external.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(240, 0x42) },
  ])
  const large = page.locator('li[data-limit-status="over_prompt_threshold"]')
  const blocked = page.locator('li[data-limit-status="over_hard_limit"]')
  await large.getByText(/超过 100 B 提示阈值/).first().waitFor()
  await blocked.getByText(/超过 200 B 硬上限/).first().waitFor()
  assert.equal(await blocked.getByRole('button', { name: '仍托管上传' }).count(), 0)
  assert(await button('保存草稿').isDisabled())
  await blocked.getByRole('button', { name: '改为仅登记位置' }).click()
  assert(await button('保存草稿').isDisabled())
  await large.getByRole('button', { name: '仍托管上传' }).click()
  assert(await button('保存草稿').isEnabled())
  assert.equal(state.uploads(), 0)

  await page.evaluate(() => {
    const add = IDBObjectStore.prototype.add
    IDBObjectStore.prototype.add = function (this: IDBObjectStore, ...args: Parameters<typeof add>) {
      if (this.transaction.db.name === 'an-genesis-web' && this.name === 'originals') {
        IDBObjectStore.prototype.add = add
        throw new DOMException('synthetic', 'QuotaExceededError')
      }
      return add.apply(this, args)
    }
  })
  await button('保存草稿').click()
  await page.getByText(/本机存储空间已满|本机存储空间不足/).first().waitFor()
  assert.equal(await field.inputValue(), text)
  await page.getByText('managed.bin', { exact: true }).first().waitFor()
  await button('本机草稿').click()
  await page.getByText('当前账号在此浏览器还没有草稿。').waitFor()
  await button('录入').click()
  await button('保存草稿').click()
  await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  assert.deepEqual(state.statuses, [])
  await button('新建手记并同步').click()
  await button('确认同步').click()
  await page.getByText(/服务器可用空间不足。正文已收到，附件待传 1 项/).waitFor()
  await page.locator('[data-save-state="partial"]').first().waitFor()
  assert.deepEqual(state.statuses, [201, 507])
  assert.equal(state.uploads(), 0)
  async function remote() {
    return page.evaluate(async () => {
      const sources = await fetch('/api/v1/sources')
      const records = await fetch('/api/v1/records')
      if (!sources.ok || !records.ok) throw new Error('Readback rejected')
      return { sources: (await sources.json()).items, records: (await records.json()).items }
    })
  }
  const before = await remote()
  assert.equal(before.records.length, 0)
  assert.equal(before.sources.length, 1)
  assert.deepEqual(before.sources[0].source, { kind: 'text', text })
  await page.reload()
  await button('待续传').click()
  await button('核实并续传').click()
  const dialog = page.getByRole('dialog')
  const consent = dialog.getByRole('checkbox')
  assert(!(await consent.isChecked()))
  assert(await button('确认续传').isDisabled())
  await consent.check()
  await button('确认续传').click()
  await page.getByText(/服务器可用空间仍不足/).waitFor()
  assert.equal(state.uploads(), 0)
  assert.deepEqual(state.statuses, [201, 507, 507])
  assert.deepEqual((await remote()).records, [])
  state.storage.quotaBytes = 16384
  await button('刷新').click()
  await button('核实并续传').click()
  assert(!(await consent.isChecked()))
  assert(await button('确认续传').isDisabled())
  await consent.check()
  await button('确认续传').click()
  await page.getByText('已核实同步，其他版本未改动。').waitFor()
  assert.equal(state.uploads(), 1)
  assert.deepEqual(state.statuses, [201, 507, 507, 201, 201])
  const after = await remote()
  assert.equal(after.records.length, 1)
  assert.equal(after.records[0].sourceRefs.length, 3)
  assert.equal(after.sources.length, 3)
  assert(after.sources.some((s: {sourceId: string}) => s.sourceId === before.sources[0].sourceId))
  const sources = after.sources.map((s: {source: unknown}) => s.source)
  assert.equal(sources.find((s: {kind: string}) => s.kind === 'external').locator, 'external.bin')
  const files = sources.find((s: {kind: string}) => s.kind === 'managed').files
  assert.equal(files.length, 1)
  assert.equal(files[0].bytes, managed.length)
  assert.equal(files[0].sha256, createHash('sha256').update(managed).digest('hex'))
  assert.deepEqual(state.errors, [])
}
