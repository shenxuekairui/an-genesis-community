import assert from 'node:assert/strict'
import type { Page, Request } from '@playwright/test'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const draft = '合成草稿，尚未送达服务器'
const filename = 'local-unsent.bin'
const payload = Buffer.from('synthetic-local-only-attachment')

// Real editor and IndexedDB. Saving a draft does not authorize its transmission.
export async function saveLocal(page: Page) {
  await page.locator('[data-capture-action="camera"]').click()
  await page.context().setOffline(true)
  await page.getByText('离线 · 请先保存本机', { exact: true }).waitFor()
  await page.getByLabel('文字说明或粘贴内容').fill(draft)
  await page.getByTestId('capture-files-input').setInputFiles({
    name: filename, mimeType: 'application/octet-stream', buffer: payload,
  })
  await page.getByText(filename, { exact: true }).first().waitFor()
  await button(page, '保存草稿').click()
  await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  await button(page, '私有备份').click()
  await page.getByText(/有 1 份草稿仅保存在本机/).waitFor()
  assert(await button(page, '创建备份').isDisabled())
  await button(page, '查看待续传').click()
  await page.getByText(/1 份仅本机草稿，尚未发起同步/).waitFor()
  assert.equal(await button(page, '核实并续传').count(), 0)
  await page.context().setOffline(false)
  await page.getByText('已准备离线页面', { exact: true }).waitFor()
}

export function assertLocalExcluded(bytes: Buffer) {
  for (const marker of [draft, filename, payload]) assert(!bytes.includes(marker), 'Local-only data in server backup')
}

// A future version must fail before upload. A supported header alone must not
// authorize restoration of a file whose bytes differ from the issued package.
export async function refuseInvalid(page: Page, bytes: Buffer) {
  const input = page.getByLabel('选择私有备份包')
  const region = page.getByRole('region', { name: '私有恢复' })
  const select = (buffer: Buffer) => input.setInputFiles({
    name: 'synthetic.elnbackup', mimeType: 'application/octet-stream', buffer,
  })
  const future = Buffer.from(bytes)
  assert(bytes.subarray(0, 13).equals(Buffer.from('eln-backup/1\n')))
  future.write('eln-backup/2\n')
  const requests: string[] = []
  const track = (request: Request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/api/v1/restores')) requests.push(path)
  }
  page.on('request', track)
  try {
    await select(future)
    await button(page, '预检备份').click()
    await region.getByRole('alert').filter({ hasText: '格式版本不受支持' }).waitFor()
    assert.equal(await button(page, '确认恢复').count(), 0)
    assert.deepEqual(requests, [])

    await select(bytes.subarray(0, 13))
    await button(page, '预检备份').click()
    await region.getByRole('alert').filter({ hasText: '校验失败' }).waitFor()
    assert.equal(await button(page, '确认恢复').count(), 0)
    assert.deepEqual(requests, [])

    const altered = Buffer.from(bytes)
    altered[altered.length - 1] = altered[altered.length - 1]! ^ 1
    await select(altered)
    const [response] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/restores/validate'),
      button(page, '预检备份').click(),
    ])
    assert.equal(response.status(), 404)
    await region.getByRole('alert').filter({ hasText: '备份包的归属或完整性' }).waitFor()
    assert.equal(await button(page, '确认恢复').count(), 0)
    assert.deepEqual(requests, ['/api/v1/restores/validate'])
  } finally { page.off('request', track) }
}

// Exhaust only the isolated storage quota. The text can be received even
// though the managed file cannot be reserved, so no record is complete yet.
export async function resumePartial(page: Page, storage: { quotaBytes: number }, keys: string[]) {
  const previous = storage.quotaBytes
  const writes = new Set<string>()
  const track = (request: Request) => {
    if (request.method() !== 'POST' && request.method() !== 'PUT') return
    const path = new URL(request.url()).pathname
    if (!/^\/api\/v1\/(sources|records)(?:\/|$)/.test(path)) return
    const key = request.headers()['idempotency-key']
    if (key) writes.add(key)
  }
  const queue = page.getByRole('region', { name: '待续传' })
  const complete = page.getByText('已核实同步，其他版本未改动。', { exact: true })
  const restoreQuota = () => { storage.quotaBytes = previous }
  page.on('request', track)
  try {
    await button(page, '录入').click()
    assert.equal(await page.getByLabel('文字说明或粘贴内容').inputValue(), draft)
    storage.quotaBytes = 1
    await button(page, '新建手记并同步').click()
    await button(page, '确认同步').click()
    await page.getByText(/服务器可用空间不足。正文已收到，附件待传 1 项/).waitFor()
    await button(page, '私有备份').click()
    await page.getByText(/1 个版本已有来源回执，尚未确认完整同步/).waitFor()
    assert.equal(await page.getByText(/草稿仅保存在本机/).count(), 0)
    await button(page, '查看待续传').click()
    await queue.getByText(/已收到部分来源回执/).waitFor()
    await queue.getByText(draft, { exact: true }).waitFor()
    await button(page, '核实并续传').click()
    await button(page, '确认续传').click()
    await queue.getByRole('alert').filter({ hasText: '服务器可用空间仍不足' }).waitFor()
    assert.equal(await complete.count(), 0)

    restoreQuota()
    await button(page, '刷新').click()
    await button(page, '核实并续传').click()
    const [receipt] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/records' && r.request().method() === 'POST'),
      button(page, '确认续传').click(),
    ])
    assert.equal(receipt.status(), 201)
    await complete.waitFor()
    await queue.getByText('暂无待续传版本。', { exact: true }).waitFor()
    await button(page, '私有备份').click()
    await page.getByText('本机暂无待续传项。', { exact: true }).waitFor()
    return { id: (await receipt.json()).recordId as string, draft, payload }
  } finally {
    restoreQuota()
    page.off('request', track)
    keys.push(...writes)
  }
}
