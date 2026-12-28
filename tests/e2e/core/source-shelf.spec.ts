import { test, expect, type Page } from '@playwright/test'
import { exampleSources, partialReceipt } from '../../../contracts/examples.ts'

async function open(page: Page) {
  await page.goto('/')
  return page.evaluateHandle(async ({ url, sources, receipt }) => {
    const { mountSourceShelf } = await import(url) as typeof import('../../../web/src/platform/SourceShelf.tsx')
    const host = document.createElement('main')
    document.body.replaceChildren(host)
    const lifetime = new AbortController()
    const calls: string[] = []
    const version = 2
    const plain = { sourceId: crypto.randomUUID(), version, createdAt: '2026-10-10T00:00:00.000Z',
      note: null, source: { kind: 'text' as const, text: '合成文字 <b>不执行</b>' }, files: [] }
    const linked = { ...plain, sourceId: crypto.randomUUID(),
      source: { kind: 'external' as const, locator: 'https://example.invalid/合成文件' } }
    const managed = sources.find(item => item.kind === 'managed')!
    const original = managed.files[0]!
    const other = { ...original, localFileId: crypto.randomUUID() }
    const files = { ...plain, ...receipt, source: { ...managed, files: [original, other] },
      files: [{ ...receipt.files[0]!, state: 'verified' as const },
        { fileId: crypto.randomUUID(), localFileId: other.localFileId, state: 'pending' as const }] }
    let mode = 'ok'
    let finish: (() => void) | undefined
    mountSourceShelf(host, {
      onLock() { calls.push('locked') },
      catalog: {
        async list(query) {
          calls.push(query.after || 'first')
          if (mode === 'fail') throw new Error('private')
          if (mode === 'stale') throw { code: 'STALE_SESSION' }
          return query.after ? { items: [files, linked], nextCursor: null } : { items: [plain], nextCursor: 'next' }
        },
        async read(key, signal) {
          const item = [plain, files, linked].find(row => row.sourceId === key.sourceId && row.version === key.version)
          if (!item) throw new Error('Missing version')
          if (mode === 'missing') return null
          if (mode === 'defer') {
            signal?.addEventListener('abort', () => calls.push('cancelled'))
            await new Promise<void>(resolve => { finish = resolve })
          }
          return { ...item, parentVersion: item.version === 1 ? null : item.version - 1 }
        },
      },
    }, lifetime.signal)
    return { mode(value: string) { mode = value }, close() { lifetime.abort() }, finish() { finish?.() }, calls }
  }, { url: '/src/platform/SourceShelf.tsx', sources: exampleSources, receipt: partialReceipt })
}

test('source shelf opens exact versions, separates file receipts and never follows external locations', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 })
  const state = await open(page)
  const dialog = page.getByRole('dialog')
  const source = page.getByRole('button', { name: /合成文字/ })
  await source.click()
  await expect(dialog).toContainText('合成文字 <b>不执行</b>')
  await expect(dialog.locator('b')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(source).toBeFocused()
  await page.getByRole('button', { name: '下一页' }).click()
  await page.getByRole('button', { name: /份原件/ }).click()
  const list = dialog.getByRole('listitem')
  await expect(list).toHaveCount(2)
  await expect(list.nth(0)).toContainText('已核验')
  await expect(list.nth(1)).toContainText('待上传')
  await expect(dialog.locator('code')).toHaveCount(2)
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await dialog.getByRole('button', { name: '关闭对话框' }).click()
  await page.getByRole('button', { name: /外部位置/ }).click()
  await expect(dialog).toContainText('https://example.invalid/合成文件')
  await expect(dialog.getByRole('link')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '上一页' }).click()
  await expect(source).toBeVisible()
  await expect(page.getByRole('button', { name: '上一页' })).toBeDisabled()
  expect(await state.evaluate(s => s.calls)).toEqual(['first', 'next', 'first'])
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('source shelf cancels closed details, hides stale accounts, and permits a first-page retry', async ({ page }) => {
  const state = await open(page)
  const source = page.getByRole('button', { name: /合成文字/ })
  const refresh = page.getByRole('button', { name: '刷新首页' })
  await state.evaluate(s => s.mode('defer'))
  await source.click()
  await expect(page.getByRole('dialog')).toContainText('正在读取版本')
  await page.keyboard.press('Escape')
  await state.evaluate(s => s.mode('missing'))
  await source.click()
  await expect(page.getByRole('alert')).toContainText('不存在或无权访问')
  await state.evaluate(s => s.finish())
  await expect(page.getByRole('dialog')).not.toContainText('合成文字')
  await page.keyboard.press('Escape')
  await state.evaluate(s => s.mode('fail'))
  await refresh.click()
  await expect(page.getByRole('alert')).toContainText('刷新首页')
  await expect(source).toHaveCount(0)
  await state.evaluate(s => s.mode('ok'))
  await refresh.click()
  await expect(source).toBeVisible()
  await state.evaluate(s => s.mode('stale'))
  await refresh.click()
  await expect(page.getByRole('alert')).toContainText('登录已失效')
  await expect(source).toHaveCount(0)
  expect(await state.evaluate(s => s.calls)).toContain('locked')
  expect(await state.evaluate(s => s.calls)).toContain('cancelled')
  await state.evaluate(s => s.close())
  await expect(page.locator('main')).toBeEmpty()
})

test('ending a login while reading a version removes the old dialog even if a late response arrives', async ({ page }) => {
  const state = await open(page)
  await state.evaluate(s => s.mode('defer'))
  await page.getByRole('button', { name: /合成文字/ }).click()
  await expect(page.getByRole('dialog')).toContainText('正在读取版本')
  await state.evaluate(s => {
    s.close()
    s.finish()
  })
  await expect(page.locator('main')).toBeEmpty()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(await state.evaluate(s => s.calls)).toContain('cancelled')
})
