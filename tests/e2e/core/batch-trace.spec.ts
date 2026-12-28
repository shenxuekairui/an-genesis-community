import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { TraceRef, TraceSnapshot } from '../../../contracts/trace.ts'
import { createSyntheticNotebookPng, sha256Hex } from '../../scenarios/a/synthetic-media.ts'

const source = { kind: 'source', id: randomUUID(), version: 7 } as const
const first = { kind: 'file', id: randomUUID(), version: 1 } as const
const second = { kind: 'file', id: randomUUID(), version: 1 } as const
const sample = { kind: 'sample', id: randomUUID(), version: 2 } as const
const measurement = { kind: 'measurement', id: randomUUID(), version: 1 } as const
const files = [first, second]
const graph = {
  nodes: [
    { ...sample, label: 'L-18', state: '取样后' },
    { ...measurement, label: '初测' },
    { ...source, label: '合成测量来源', availability: 'managed' },
    ...files.map(file => ({ ...file, label: '同名.png', availability: 'managed' as const })),
  ],
  edges: [
    { id: randomUUID(), from: sample, to: measurement, role: '受测样品' },
    { id: randomUUID(), from: measurement, to: source, role: '原始数据' },
    ...files.map(file => ({ id: randomUUID(), from: source, to: file, role: '原件' })),
  ],
  truncated: false,
} satisfies Omit<TraceSnapshot, 'root'>

async function open(page: Page) {
  const slots = files.map(({ id }, index) => {
    const bytes = createSyntheticNotebookPng({
      width: 16, height: 16, seed: 'batch-trace', tag: 'synthetic', pageNumber: index + 1, paletteIndex: index,
    })
    const localFileId = randomUUID()
    return {
      bytes: Array.from(bytes),
      file: { localFileId, name: '同名.png', mediaType: 'image/png', bytes: bytes.length, sha256: sha256Hex(bytes) },
      receipt: { localFileId, fileId: id, state: 'verified' as const },
    }
  })
  await page.goto('/')
  return page.evaluateHandle(async ({ url, source, slots, graph }) => {
    const { mountSourceShelf } = await import(url) as typeof import('../../../web/src/platform/SourceShelf.tsx')
    const host = document.createElement('main')
    document.body.replaceChildren(host)
    const lifetime = new AbortController()
    const row = {
      sourceId: source.id, version: source.version, createdAt: '2026-10-10T00:00:00.000Z', note: '合成版本备注',
      source: { kind: 'managed' as const, files: slots.map(slot => slot.file) },
      files: slots.map(slot => slot.receipt),
    }
    const reads: TraceRef[] = [], cancelled: TraceRef[] = [], originals: string[] = []
    let slow = false
    let release: (() => void) | undefined
    mountSourceShelf(host, {
      onLock() { throw new Error('unexpected lock') },
      catalog: {
        async list() { return { items: [row], nextCursor: null } },
        async read(key) {
          if (key.sourceId !== row.sourceId || key.version !== row.version) return null
          return { ...row, parentVersion: row.version - 1 }
        },
      },
      async load(id, size, digest) {
        originals.push(id)
        const slot = slots.find(s => s.receipt.fileId === id)
        if (slot?.file.bytes !== size || slot.file.sha256 !== digest) throw new Error('wrong original')
        return new Blob([Uint8Array.from(slot.bytes)], { type: 'application/octet-stream' })
      },
      trace: {
        scopeId: 'synthetic-trace',
        port: {
          async read(root, signal) {
            reads.push(root)
            if (slow) {
              slow = false
              signal?.addEventListener('abort', () => cancelled.push(root), { once: true })
              // Simulate a transport that still delivers a valid snapshot after cancellation.
              await new Promise<void>(resolve => { release = resolve })
            }
            return { ...graph, root }
          },
        },
      },
    }, lifetime.signal)
    return {
      reads, cancelled, originals,
      delayNext() { slow = true },
      async finish() {
        if (!release) throw new Error('no pending trace')
        release()
        release = undefined
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      },
      close() { lifetime.abort() },
    }
  }, { url: '/src/platform/SourceShelf.tsx', source, slots, graph })
}

test('360px source details trace the pinned revision on demand and keep the open original across file changes', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 })
  const state = await open(page)
  const entry = page.getByRole('button', { name: /2 份原件/ })
  await entry.click()
  const dialog = page.getByRole('dialog')
  const expand = dialog.getByRole('button', { name: '查看来源追溯' })
  const workspace = dialog.getByTestId('trace-workspace')
  await expect(expand).toBeVisible()
  await expect(expand).toHaveAttribute('aria-expanded', 'false')
  await expect(workspace).toHaveCount(0)
  await dialog.getByRole('button', { name: '查看原图' }).first().click()
  const photo = dialog.getByRole('img', { name: '同名.png' })
  await expect(photo).toHaveJSProperty('naturalWidth', 16)
  const url = await photo.getAttribute('src')
  expect(await state.evaluate(s => s.reads)).toEqual([])

  await expand.click()
  await expect(workspace).toHaveAttribute('data-scope-id', 'synthetic-trace')
  await expect(workspace.getByTestId('trace-root-summary')).toContainText('来源 v7')
  await expect(workspace.getByTestId('trace-paths-section')).toContainText('取样后')
  expect(await state.evaluate(s => s.reads)).toEqual([source])
  const targets = workspace.getByRole('navigation', { name: '可切换追溯目标' })
  const one = targets.getByRole('button', { name: /文件 1/ })
  const two = targets.getByRole('button', { name: /文件 2/ })
  const revision = targets.getByRole('button', { name: '来源版本 7' })
  await expect(revision).toHaveAttribute('aria-pressed', 'true')
  await state.evaluate(s => s.delayNext())
  await one.click()
  await expect(workspace.getByTestId('trace-loading')).toBeVisible()
  await two.click()
  const inspector = workspace.getByTestId('trace-node-inspector')
  await expect(inspector).toContainText(second.id)
  await state.evaluate(s => s.finish())
  await expect(inspector).toContainText(second.id)
  await expect(two).toHaveAttribute('aria-pressed', 'true')
  await two.scrollIntoViewIfNeeded()
  await expect(two).toBeInViewport()
  await expect(workspace.getByTestId('trace-root-summary')).toContainText('托管文件 v1')
  expect(await state.evaluate(s => s.cancelled)).toEqual([first])
  expect(await workspace.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await revision.click()
  await expect(inspector).toContainText(source.id)
  expect(await state.evaluate(s => s.reads)).toEqual([source, first, second, source])
  await dialog.getByRole('button', { name: '收起追溯' }).click()
  await expect(workspace).toHaveCount(0)
  await expect(photo).toHaveAttribute('src', url!)
  await expect(dialog).toContainText('合成版本备注')
  expect(await state.evaluate(s => s.originals)).toEqual([first.id])
  await page.keyboard.press('Escape')
  await expect(entry).toBeFocused()
})

test('collapsing or ending the session cancels a pending trace even when the port returns late', async ({ page }) => {
  const state = await open(page)
  await page.getByRole('button', { name: /2 份原件/ }).click()
  const dialog = page.getByRole('dialog')
  const expand = dialog.getByRole('button', { name: '查看来源追溯' })
  for (const action of ['collapse', 'logout']) {
    await state.evaluate(s => s.delayNext())
    await expand.click()
    await expect(dialog.getByTestId('trace-loading')).toBeVisible()
    if (action === 'collapse') await dialog.getByRole('button', { name: '收起追溯' }).click()
    else await state.evaluate(s => s.close())
    await state.evaluate(s => s.finish())
    await expect(page.getByTestId('trace-workspace')).toHaveCount(0)
    if (action === 'collapse') {
      await expect(expand).toBeVisible()
      await expect(dialog.getByRole('button', { name: '查看原图' })).toHaveCount(2)
    }
  }
  await expect(page.locator('main')).toBeEmpty()
  await expect(dialog).toHaveCount(0)
  expect(await state.evaluate(s => s.cancelled)).toEqual([source, source])
  expect(await state.evaluate(s => s.originals)).toEqual([])
})
