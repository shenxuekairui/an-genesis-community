// node tests/core/markdown-widths-web.ts [--late|--missing] — exclusive test PG and the mounted Edge app.
import { isDeepStrictEqual as same } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import type { Locator, Page, Request } from '@playwright/test'
import { markdownPreview } from '../../contracts/markdown-export.ts'
import { digest, withHandoffDesk, type Scenario } from './handoff-web-fixture.ts'

const sizes = [[360, 800], [390, 844], [768, 1024], [1366, 900]] as const
const late = process.argv[2] === '--late'
const missing = process.argv[2] === '--missing'
if (process.argv.length !== (late || missing ? 3 : 2)) {
  throw new Error('Usage: node tests/core/markdown-widths-web.ts [--late|--missing]')
}
const modes = late ? ['late'] as const : ['Escape', 'close'] as const
const widths = late ? [[1366, 900]] as const : sizes
const button = (root: Locator | Page, name: string) => root.getByRole('button', { name, exact: true })
const failures = new Set<string>()

// Hold exactly one outgoing request. Tab moves focus in the real page while
// the preview is busy. Continue the same browser request without overrides.
async function delayUntilTab(page: Page, url: string, open: Locator, next: Locator, fail: (issue: string) => void) {
  let held: Request | undefined
  await page.route(url, async route => {
    held = route.request()
    try {
      await open.and(page.locator('button:disabled')).waitFor()
      await next.and(page.locator('button:enabled')).waitFor()
      await page.keyboard.press('Tab')
      if (!await next.evaluate(el => document.activeElement === el) || !await open.isDisabled()) {
        fail('Tab did not reach handoff during preview')
      }
    } catch { fail('unable to move focus while preview pending') }
    await route.continue().catch(() => fail('unable to release preview request'))
  }, { times: 1 })
  return () => held
}

// Only the Markdown row and its native modal. The two neighboring export
// modes have independent controls and separate checks. A tall preview can
// scroll vertically inside the modal, but its lines must fit horizontally.
async function layout(area: Locator, width: number, modal: boolean) {
  return area.evaluate(async (root, expected) => {
    await document.fonts.ready
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
    const issues = new Set<string>()
    const viewport = document.documentElement
    const frame = root.getBoundingClientRect()
    const wide = (node: Element) => node.scrollWidth > node.clientWidth + 1
    const outside = (box: DOMRect, parent: DOMRect) => box.left < parent.left - 1 || box.right > parent.right + 1
    const overlaps = (a: DOMRect, b: DOMRect) =>
      Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1
    if (innerWidth !== expected.width) issues.add('viewport mismatch')
    if (wide(viewport) || document.body.scrollWidth > viewport.clientWidth + 1) issues.add('page overflow')
    if (frame.left < -1 || frame.right > viewport.clientWidth + 1 || wide(root)) issues.add('horizontal overflow')
    if (expected.modal && (frame.top < -1 || frame.bottom > innerHeight + 1 ||
      root.scrollHeight > root.clientHeight + 1)) issues.add('dialog clipped')
    const controls = Array.from(root.querySelectorAll('button'))
    const boxes: DOMRect[] = []
    if (controls.length !== (expected.modal ? 2 : 1)) issues.add('unexpected controls')
    for (const el of controls) {
      const tag = expected.modal ? el.getAttribute('aria-label') === '关闭对话框' ? 'close' : 'confirm' : 'preview'
      const box = el.getBoundingClientRect()
      if (box.width < 44 || box.height < 44) issues.add(tag + ' target ' + box.width + 'x' + box.height)
      if (el.disabled !== (expected.unconfirmed && tag === 'confirm') ||
        getComputedStyle(el).visibility !== 'visible' || outside(box, frame) ||
        box.top < -1 || box.bottom > innerHeight + 1 ||
        !el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))) {
        issues.add(tag + ' unreachable')
      }
      if (wide(el) || el.scrollHeight > el.clientHeight + 1) issues.add(tag + ' label clipped')
      if (boxes.some(other => overlaps(box, other))) issues.add(tag + ' overlaps another control')
      boxes.push(box)
    }
    const range = document.createRange()
    for (const [index, el] of root.querySelectorAll('h2, h4, small, strong, p, pre').entries()) {
      const tag = el.localName + '#' + index
      const box = el.getBoundingClientRect()
      if (!box.width || !box.height || getComputedStyle(el).visibility !== 'visible' || outside(box, frame) ||
        (el.clientWidth && wide(el))) issues.add(tag + ' hidden or clipped')
      range.selectNodeContents(el)
      const lines = Array.from(range.getClientRects()).filter(line => line.width && line.height)
      if (lines.some(line => outside(line, frame))) issues.add(tag + ' text overflow')
      if (lines.length > 1 && box.width < 3 * parseFloat(getComputedStyle(el).fontSize)) issues.add(tag + ' squeezed')
      if (!expected.modal || el.matches('h2')) {
        if (boxes.some(control => overlaps(control, box))) issues.add(tag + ' overlaps control')
      }
    }
    if (expected.modal) {
      const body = root.querySelector('pre')?.parentElement
      if (!body || !body.clientHeight || wide(body) || boxes.some(box => overlaps(box, body.getBoundingClientRect())) ||
        (body.scrollHeight > body.clientHeight + 1 && !['auto', 'scroll'].includes(getComputedStyle(body).overflowY))) {
        issues.add('preview body clipped')
      }
    }
    return [...issues]
  }, { width, modal, unconfirmed: missing && modal })
}

async function check(page: Page, data: Scenario) {
  const url = new URL('/api/v1/exports/preview', page.url()).href
  const expected = { kind: 'workflow', targets: [data.target.workflowId], versions: [data.target.version],
    formats: ['markdown'], includeFileIds: [], excludeRefs: [], redactions: [] }
  const desk = page.getByRole('region', { name: '工作流', exact: true })
  const open = button(desk.getByRole('region', { name: '导出选择' }), '预览导出')
  const dialog = page.getByRole('dialog', { name: '核对 Markdown 导出', exact: true })
  const close = button(dialog, '关闭对话框')
  let at = 'setup', stage = 'entry', previews = 0
  const fail = (reason: string) => failures.add(at + ' · ' + reason)
  function observe(request: Request) {
    const path = new URL(request.url()).pathname
    const method = request.method()
    if (method === 'POST' && request.url() === url) { previews++; return }
    if (method === 'POST' && path === '/api/v1/search/views/list' &&
      request.postData() === JSON.stringify({ pinnedOnly: true })) return
    if (path.startsWith('/api/v1/exports') || path.endsWith('/download')) fail('unexpected export or download request')
    else if (!['GET', 'HEAD'].includes(method)) fail('unexpected write')
  }
  page.on('request', observe)
  page.on('download', () => { fail('browser download') })
  const ids = new Set<string>()
  for (const [width, height] of widths) {
    at = width + 'px'
    stage = 'workbench'
    try {
      await page.setViewportSize({ width, height })
      if (width !== widths[0][0]) await page.reload()
      await page.getByText('已准备离线页面', { exact: true }).waitFor()
      await page.locator('[data-workspace-state="workbench"]').waitFor()
      stage = 'workflow navigation'
      if (width < 768) await button(page, '更多').click()
      await button(page, '工作流').click()
      stage = 'saved workflow'
      const saved = desk.getByRole('complementary', { name: '已保存的工作流' })
      await saved.getByRole('button', { name: new RegExp(data.title) }).click()
      stage = 'preview entry'
      await open.scrollIntoViewIfNeeded()
      for (const issue of await layout(open.locator('..'), width, false)) fail('entry ' + issue)
      for (const mode of modes) {
        at = width + 'px · ' + mode
        stage = 'open preview'
        const before = previews
        const returnTo = mode === 'late' ? button(desk, '完整交接包') : open
        const held = mode === 'late' ? await delayUntilTab(page, url, open, returnTo, fail) : undefined
        const [reply] = await Promise.all([
          page.waitForResponse(r => r.url() === url && r.request().method() === 'POST'),
          mode === 'Escape' ? open.press('Enter') : open.click(),
        ])
        stage = 'preview response'
        if (held && held() !== reply.request()) fail('preview response was not the delayed request')
        if (reply.status() !== 201 || !same(reply.request().postDataJSON(), expected)) fail('wrong workflow request')
        const view: unknown = await reply.json()
        if (!Check(markdownPreview, view)) throw new Error('INVALID_PREVIEW')
        const bytes = Buffer.from(view.markdown)
        if (ids.has(view.previewId) || bytes.length !== view.bytes || digest(bytes) !== view.sha256 ||
          ![data.title, data.action, data.body, data.stamp.asOf].every(value => view.markdown.includes(value)) ||
          !same(view.counts, { records: 2, steps: 2, distinctRuns: 0 }) || view.external !== 2 ||
          view.missing !== Number(missing) || (missing && !view.markdown.includes('原件缺失')) ||
          !view.privateWarnings.some(warning => warning.includes('讨论'))) fail('wrong snapshot')
        ids.add(view.previewId)
        stage = 'modal controls'
        await close.waitFor()
        const confirm = button(dialog, '确认导出 Markdown')
        await confirm.waitFor()
        for (const issue of await layout(dialog, width, true)) fail(issue)
        if (!await close.evaluate(el => document.activeElement === el)) fail('initial focus not on close')
        stage = 'preview text'
        const shown = await dialog.textContent()
        if (await dialog.locator('pre').textContent() !== view.markdown ||
          !shown?.includes('2 条记录 · 2 个步骤 · 0 次实验') ||
          !shown.includes(view.bytes + ' 字节 · 外部引用 2 项 · 缺失 ' + view.missing + ' 项') ||
          !view.privateWarnings.every(warning => shown.includes(warning))) fail('preview content mismatch')
        if (missing) {
          stage = 'missing item consent'
          const consent = dialog.getByRole('checkbox', { name: '我已核对缺失项，同意继续导出', exact: true })
          await consent.waitFor()
          if (await consent.isChecked() || !await consent.isEnabled() || !await confirm.isDisabled()) {
            fail('new preview must require fresh consent')
          }
          if (mode === 'Escape') {
            await consent.check()
            if (!await consent.isChecked() || !await confirm.isEnabled()) fail('explicit consent did not enable export')
          }
        }
        stage = 'dismiss'
        if (mode === 'Escape') await page.keyboard.press('Escape')
        else await close.click()
        await dialog.waitFor({ state: 'hidden' })
        stage = 'restore focus'
        // Never focus the button on the test's behalf after dismissal.
        const focus = await returnTo.evaluate(async el => {
          await new Promise<void>(ready => requestAnimationFrame(() => requestAnimationFrame(() => ready())))
          const target = document.activeElement
          return target === el && el.matches(':enabled') ? 'returned' : target === document.body ? 'body' : 'elsewhere'
        })
        if (focus !== 'returned') {
          if (mode === 'late' && await open.evaluate(el => document.activeElement === el)) fail('preview reclaimed focus')
          else fail('focus ' + focus)
        }
        if (previews !== before + 1) fail('duplicate preview')
        if (await desk.getByText(/已发起下载|已导出 Markdown/).isVisible()) fail('false success')
      }
    } catch { fail('unable to complete ' + stage) }
  }
  const total = widths.length * modes.length
  if (previews !== total || ids.size !== previews) failures.add('preview count ' + previews + '/' + total)
}

try {
  await withHandoffDesk((page, data) => missing ? data.withMissing(() => check(page, data)) : check(page, data))
} catch { failures.add('fixture or cleanup failed') }
if (failures.size) {
  console.error('FAIL G35 Markdown\n' + [...failures].join('\n'))
  process.exitCode = 1
} else if (late) console.log('PASS G35 Markdown — 1366, delayed preview returns to the handoff control selected by Tab')
else if (missing) console.log('PASS G35 Markdown — 360/390/768/1366, missing consent reset on reopen, no export or download')
else console.log('PASS G35 Markdown — 360/390/768/1366, keyboard and pointer cancellation, no export or download')
