import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, type Page } from '@playwright/test'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

export async function sameNameFiles(capture: Page, desktop: Page) {
  const files = await Promise.all(['a', 'b'].map(async folder => ({
    name: 'sample.txt', mimeType: 'text/plain',
    buffer: await readFile(new URL('../device/slots/' + folder + '/sample.txt', import.meta.url)),
  })))
  assert.deepEqual(files.map(f => f.buffer.length), [54, 57])
  await transferPair(capture, desktop, files, 'txt')
  console.log('PASS two same-name attachments, one source, separate browser downloads in reverse order with exact bytes')

  await Promise.all([capture, desktop].map(async page => {
    await page.reload()
    await page.getByText('已准备离线页面', { exact: true }).waitFor()
  }))
  // An incorrectly labelled text file and an incomplete PNG with a valid
  // signature are both legitimate original bytes even when no image opens.
  const pngHeader = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  await transferPair(capture, desktop, [files[0]!.buffer, pngHeader].map(buffer => ({
    name: 'sample.png', mimeType: 'image/png', buffer,
  })), 'bin')
  console.log('PASS both non-previewable originals retrieved as opaque files, exact ordered bytes')
}

async function transferPair(capture: Page, desktop: Page,
  files: { name: string, mimeType: string, buffer: Buffer }[], suffix: 'txt' | 'bin') {
  const name = files[0]!.name
  await capture.locator('[data-capture-action="file"]').click()
  await capture.getByTestId('capture-files-input').setInputFiles(files)
  await capture.getByText(name, { exact: true }).first().waitFor()
  await button(capture, '保存草稿').click()
  await capture.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
  await button(capture, '新建手记并同步').click()
  const [saved] = await Promise.all([
    capture.waitForResponse(r => r.url().endsWith('/records') && r.request().method() === 'POST'),
    button(capture, '确认同步').click(),
  ])
  assert.equal(saved.status(), 201)
  await capture.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()

  await button(desktop, '来源库').click()
  const shelf = desktop.getByRole('region', { name: '来源库' })
  await shelf.getByRole('button', { name: suffix === 'txt' ? /sample\.txt.*2 份原件/ : /sample\.png.*2 份原件/ }).click()
  const detail = desktop.getByRole('dialog', { name: '来源详情' })
  const rows = detail.getByRole('listitem').filter({ hasText: name })
  await expect(rows).toHaveCount(2)
  await expect(detail.getByRole('img')).toHaveCount(0)
  for (const i of [1, 0]) {
    const original = files[i]!.buffer
    const sha = createHash('sha256').update(original).digest('hex')
    const row = rows.nth(i)
    await expect(row).toContainText(original.length + ' 字节')
    await expect(row).toContainText(sha)
    const get = row.getByRole('button', { name: '下载附件 ' + (i + 1), exact: true })
    if (suffix === 'bin') {
      await expect(get).toHaveCount(0)
      await row.getByRole('button', { name: '查看原图', exact: true }).click()
      await expect(row.getByRole('alert')).toContainText('文件名以 .bin 结尾')
      await expect(row.getByRole('img')).toHaveCount(0)
      await expect(row.getByRole('link')).toHaveCount(0)
    }
    await expect(get).toBeVisible()
    const [download] = await Promise.all([desktop.waitForEvent('download'), get.click()])
    try {
      assert.equal(download.suggestedFilename(), 'an-genesis-' + (i + 1) + '-' + sha.slice(0, 12) + '.' + suffix)
      assert.deepEqual(await readFile(await download.path()), original)
    } finally { await download.delete() }
  }
}
