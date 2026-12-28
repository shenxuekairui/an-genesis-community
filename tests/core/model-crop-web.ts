import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { expect, type Page } from '@playwright/test'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { ModelPreview } from '../../contracts/model-preview.ts'
import type { sourceFixture } from './source-fixture.ts'

export async function syntheticPage(fixture: Awaited<ReturnType<typeof sourceFixture>>, image?: Buffer) {
  const pixels = Buffer.from(Array.from({ length: 8 * 3 }, (_, i) => 50 + i))
  const bytes = image ?? await sharp(pixels, { raw: { width: 4, height: 2, channels: 3 } })
    .withExifMerge({ IFD0: { Artist: 'SYNTHETIC-META' } }).png().toBuffer()
  const headers = { origin: fixture.origin, cookie: fixture.alpha.cookie, 'x-csrf-token': fixture.alpha.csrf }
  const created = await fixture.app.inject({ method: 'POST', url: '/api/v1/sources',
    headers: { ...headers, 'idempotency-key': randomUUID() },
    payload: { kind: 'managed', files: [{ name: 'synthetic-only.png', mediaType: 'image/png', localFileId: randomUUID(),
      bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }] },
  })
  assert.equal(created.statusCode, 201)
  const ticket = created.json<SourceReceipt>()
  const upload = await fixture.app.inject({ method: 'PUT',
    url: '/api/v1/sources/' + ticket.sourceId + '/files/' + ticket.files[0]!.fileId,
    headers: { ...headers, 'idempotency-key': randomUUID(), 'content-type': 'application/octet-stream' }, payload: bytes })
  assert.equal(upload.statusCode, 200)
  const current = upload.json<SourceReceipt>()
  return { key: current.sourceId + '/' + current.version, pixels: Buffer.concat([pixels.subarray(0, 6), pixels.subarray(12, 18)]) }
}

export async function checkCrop(page: Page, source: Awaited<ReturnType<typeof syntheticPage>>) {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.getByRole('combobox', { name: '已保存的来源', exact: true }).selectOption(source.key)
  await page.getByRole('combobox', { name: '图片页码', exact: true }).selectOption('1')
  for (const [name, value] of Object.entries({ 左边距: '0', 上边距: '0', 宽度: '0.5', 高度: '1' })) {
    await page.getByLabel(name, { exact: true }).fill(value)
  }
  await button('添加局部').click()
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/ai/previews'),
    button('预览发送内容').click(),
  ])
  assert.equal(response.status(), 200)
  const preview: ModelPreview = await response.json()
  assert.equal(preview.renderedInputs.items.length, 1)
  const [item] = preview.renderedInputs.items
  assert(item?.kind === 'image')
  const picture = sharp(Buffer.from(item.pngBase64, 'base64'))
  assert.equal((await picture.metadata()).exif, undefined)
  assert.deepEqual(await picture.raw().toBuffer(), source.pixels)
  const img = page.getByRole('img', { name: '第 1 项实际发送的像素' })
  await expect(img).toBeVisible()
  await expect(button('确认发送给模型')).toBeEnabled()
  assert.deepEqual(await img.evaluate((node: HTMLImageElement) => [node.naturalWidth, node.naturalHeight]), [2, 2])
  await button('取消预览').click()
  await button('清空选区').click()
  console.log('PASS G23 Web — synthetic left half rendered as two by two, exact pixels, no EXIF, cancelled')
}
