import { strict as assert } from 'node:assert'
import { createHash, X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import { decodePackage, type PackageLimits } from '../../../server/src/recovery/private-package.ts'

export async function desktopCatalog(origin: string, cert: Buffer, user: { login: string, password: string },
  records: string[], limits: PackageLimits, merged = false) {
  const key = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })
  const pin = createHash('sha256').update(key).digest('base64')
  const browser = await chromium.launch({ channel: 'msedge', args: ['--ignore-certificate-errors-spki-list=' + pin] })
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } })
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.name))
    page.setDefaultTimeout(9000)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.goto(origin)
    await page.getByLabel('账号', { exact: true }).fill(user.login)
    await page.getByLabel('密码', { exact: true }).fill(user.password)
    await button('登录').click()
    await button('记录与日历').click()
    const catalog = page.getByTestId('catalog-workspace')
    const query = '离线合成记录🧪'
    const record = records[2]!
    const text = query + '2'
    const expected = merged ? text + ' 桌面复核 手机补充' : text
    await catalog.getByText(expected).first().waitFor()
    await catalog.getByRole('tab', { name: '全局查找', exact: true }).click()
    const search = catalog.getByRole('searchbox')
    await search.fill(query)
    const result = page.waitForResponse(r => r.url() === origin + '/api/v1/search' &&
      r.request().postDataJSON().query === query)
    await search.press('Enter')
    const hits = (await (await result).json()).items
    const notes = hits.filter((item: { kind: string }) => item.kind === 'note')
    assert.deepEqual(notes.map((hit: { id: string }) => hit.id).sort(), [...records].sort())
    const card = catalog.locator('[data-result-id="' + record + '"]')
    await card.getByRole('button').first().click()
    const body = catalog.getByLabel('自由正文', { exact: true })
    await body.waitFor()
    assert.equal(await body.inputValue(), expected)
    if (merged) {
      assert.deepEqual(errors, [])
      await button('保留草稿退出').click()
      await button('登录').waitFor()
      return
    }
    await body.fill(text + ' 桌面复核')
    const saved = page.waitForResponse(r =>
      r.url() === origin + '/api/v1/records/' + record && r.request().method() === 'PATCH')
    await catalog.getByTestId('save-record-btn').click()
    const receipt = await saved
    assert.equal(receipt.status(), 200)
    assert.equal(receipt.request().postDataJSON().baseVersion, 1)
    assert.equal((await receipt.json()).version, 2)
    await catalog.getByText('与当前版本一致', { exact: true }).waitFor()
    await button('私有备份').click()
    await button('创建备份').click()
    await button('下载备份').waitFor()
    await page.setViewportSize({ width: 360, height: 760 })
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    const [download] = await Promise.all([page.waitForEvent('download'), button('下载备份').click()])
    const bytes = await readFile(await download.path())
    await download.delete()
    async function* stream() { yield bytes }
    const { inventory, sha256 } = await decodePackage(stream(), limits, new AbortController().signal)
    assert.equal(sha256, createHash('sha256').update(bytes).digest('hex'))
    await page.getByText(sha256, { exact: true }).waitFor()
    assert.equal(inventory.records.heads.length, 4)
    assert.equal(inventory.records.revisions.length, 5)
    assert.equal(inventory.sources.files.length, 7)
    const history = inventory.records.revisions.filter(row => row.snapshot.recordId === record)
      .sort((a, b) => a.snapshot.version - b.snapshot.version)
    assert.deepEqual(history.map(row => row.snapshot.body), [text, text + ' 桌面复核'])
    assert.deepEqual(history[0]!.snapshot.sourceRefs, history[1]!.snapshot.sourceRefs)
    const raw = new Map<string, Buffer>()
    let offset = bytes.length - 32
    for (const file of [...inventory.sources.files].reverse()) {
      offset -= file.bytes
      raw.set(file.fileId, bytes.subarray(offset, offset + file.bytes))
    }
    for (const [round, id] of records.entries()) {
      const head = inventory.records.heads.find(row => row.recordId === id)!
      const pin = head.sourceRefs[1]!
      const detail = inventory.sources.versions.find(row =>
        row.detail.sourceId === pin.sourceId && row.detail.version === pin.version)!.detail
      assert.equal(detail.files.length, 2)
      for (const [i, slot] of detail.files.entries()) {
        const original = raw.get(slot.fileId)!
        assert.equal(original.length, 16387)
        assert(original.every((byte, index) => byte === (index + i + round) % 128))
      }
    }
    console.log('PASS Edge backup preserves both revisions and all six ordered Room originals byte for byte')
    await page.setViewportSize({ width: 1366, height: 900 })
    await button('来源库').click()
    const shelf = page.getByRole('region', { name: '来源库' })
    const pairs = shelf.getByRole('button', { name: /2 份原件/ })
    await expect(pairs).toHaveCount(3)
    const seen = new Set<number>()
    for (let row = 0; row < 3; row++) {
      await pairs.nth(row).click()
      const dialog = page.getByRole('dialog', { name: '来源详情' })
      const files = dialog.getByRole('listitem').filter({ hasText: '同名.bin' })
      await expect(files).toHaveCount(2)
      let round: number | undefined
      for (const i of [1, 0]) {
        const file = files.nth(i)
        const [received] = await Promise.all([
          page.waitForEvent('download'),
          file.getByRole('button', { name: '下载附件 ' + (i + 1), exact: true }).click(),
        ])
        try {
          const actual = await readFile(await received.path())
          assert.equal(actual.length, 16387)
          // Recover the synthetic round from the bytes, never from the filename or row order.
          const sourceRound = actual[0]! - i
          assert(sourceRound >= 0 && sourceRound < 3)
          round ??= sourceRound
          assert.equal(sourceRound, round)
          assert(actual.every((byte, index) => byte === (index + i + sourceRound) % 128))
          const digest = createHash('sha256').update(actual).digest('hex')
          await expect(file).toContainText(digest)
          assert.equal(received.suggestedFilename(), 'an-genesis-' + (i + 1) + '-' + digest.slice(0, 12) + '.bin')
        } finally { await received.delete() }
      }
      assert(round !== undefined)
      seen.add(round)
      await dialog.getByRole('button', { name: '关闭对话框' }).click()
      await expect(dialog).toBeHidden()
    }
    assert.deepEqual([...seen].sort(), [0, 1, 2])
    console.log('PASS Windows downloaded 6 Room originals from 3 same-name pairs, ordered bytes and digests matched')
    await button('保留草稿退出').click()
    await button('登录').waitFor()
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
}
