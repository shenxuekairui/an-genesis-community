import assert from 'node:assert/strict'
import { expect, type Page } from '@playwright/test'
import type { RecordView } from '../../contracts/records.ts'
import type { secureApi } from '../../server/src/platform/secure-api.ts'
import { caption } from './paper-path.ts'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const records = '/api/v1/records'

// Keep the fault and the counters outside the HTTPS host that gets replaced.
// The first commit is real. Drop its reply without exposing the operation key.
export function fixedRestartProbe() {
  let active = false
  let sources = 0
  let uploads = 0
  let attempts = 0
  const keys = new Set<string>()
  const receipts: { recordId: string, revisionId: string, version: number }[] = []

  function install(api: ReturnType<typeof secureApi>) {
    api.addHook('onRequest', async req => {
      if (!active) return
      if (req.method === 'POST' && req.url === '/api/v1/sources') sources++
      if (req.method === 'PUT' && req.url.startsWith('/api/v1/sources/')) uploads++
      if (req.method === 'POST' && req.url === records) {
        const key = req.headers['idempotency-key']
        assert(typeof key === 'string' && key.length > 0)
        attempts++
        keys.add(key)
      }
    })
    api.addHook('onSend', async (req, reply, payload) => {
      if (!active || req.method !== 'POST' || req.url !== records || reply.statusCode !== 201) return payload
      assert(typeof payload === 'string')
      receipts.push(JSON.parse(payload))
      if (receipts.length === 1) {
        // Send the real headers and one byte before closing. The browser must
        // observe an incomplete response, not silently retry an idle connection.
        reply.hijack()
        reply.raw.writeHead(201, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
        reply.raw.write(payload.slice(0, 1), () => reply.raw.destroy())
      }
      return payload
    })
  }

  async function recover(page: Page, stop: () => Promise<void>, start: () => Promise<void>) {
    active = true
    const origin = new URL(page.url()).origin
    await Promise.all([
      page.waitForEvent('requestfailed', request => request.url() === origin + records && request.method() === 'POST'),
      button(page, '确认同步').click(),
    ])
    await stop()
    assert.equal(receipts.length, 1)
    assert.equal(receipts[0]!.version, 1)

    // The network adapter stays online. Only the host is down. Reopen the
    // installed shell and verify the pending transfer before restoring service.
    const [navigation] = await Promise.all([
      page.reload(),
      page.waitForEvent('requestfailed', request => request.url() === origin + '/web-instance'),
    ])
    assert(navigation?.fromServiceWorker())
    assert(await page.evaluate(() => navigator.onLine))
    await button(page, '待续传').click()
    const queue = page.getByRole('region', { name: '待续传' })
    await expect(queue.getByRole('listitem')).toHaveCount(1)
    await queue.getByText('实验手记 · 版本 1（最新版 1）', { exact: true }).waitFor()
    await queue.getByText(caption, { exact: true }).waitFor()
    await queue.getByText('1 份原件 · 0 个外部位置', { exact: true }).waitFor()
    await queue.getByText('已收到部分来源回执，完整同步尚未确认。', { exact: true }).waitFor()
    await expect(button(page, '核实并续传')).toBeDisabled()

    await start()
    await button(page, '重新验证登录').click()
    await page.getByText('已准备离线页面', { exact: true }).waitFor()
    await button(page, '待续传').click()
    // Read back the committed note before retry. The retry must not be the
    // first successful write, even if it returns a matching receipt.
    async function committed() {
      const rows = await page.evaluate(async () => {
        const result = await fetch('/api/v1/records', { cache: 'no-store' })
        if (!result.ok) throw new Error('Unable to read back the pending note')
        return await result.json() as { items: RecordView[], nextCursor: string | null }
      })
      assert.equal(rows.nextCursor, null)
      assert.equal(rows.items.length, 1)
      const { recordId, revisionId, version, body, sourceRefs } = rows.items[0]!
      assert.deepEqual({ recordId, revisionId, version }, receipts[0])
      assert.equal(body, caption)
      assert.equal(sourceRefs.length, 2)
      return sourceRefs
    }
    const pinned = await committed()
    await button(page, '核实并续传').click()
    await page.getByRole('dialog').getByText(caption, { exact: true }).waitFor()
    assert.equal(attempts, 1)
    const [resumed] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + records && r.request().method() === 'POST'),
      button(page, '确认续传').click(),
    ])
    assert.equal(resumed.status(), 201)
    assert.deepEqual(await resumed.json(), receipts[0])
    await queue.getByText('已核实同步，其他版本未改动。').waitFor()
    await queue.getByText('暂无待续传版本。').waitFor()
    await page.reload()
    await page.getByText('已准备离线页面', { exact: true }).waitFor()
    await button(page, '待续传').click()
    await queue.getByText('暂无待续传版本。').waitFor()
    assert.deepEqual(await committed(), pinned)
    active = false
    assert.equal(attempts, 2)
    assert.equal(receipts.length, 2)
    assert.deepEqual(receipts[1], receipts[0])
    assert.equal(keys.size, 1)
    assert.equal(sources, 2)
    assert.equal(uploads, 1)
    console.log('PASS fixed host offline with pending S1, restart, same receipt, one original upload and empty queue after reload')
    return receipts[0]!.recordId
  }

  return { install, recover }
}
