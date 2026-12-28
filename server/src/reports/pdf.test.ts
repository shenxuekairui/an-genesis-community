import { afterEach, expect, test, vi } from 'vitest'
import type { SavedReport } from '../../../contracts/report-history.ts'
import { renderSavedReport } from '../../../modules/render/report/index.ts'
import { renderReportPdf } from './pdf.ts'

const launch = vi.hoisted(() => vi.fn<(options: { args: string[] }) => Promise<unknown>>())
vi.mock('playwright-core', () => ({ chromium: { launch } }))
afterEach(() => {
  vi.useRealTimers()
  launch.mockReset()
})

function edition(): SavedReport {
  return {
    reportId: '10000000-0000-4000-8000-000000000001', version: 3, restores: null,
    body: '手写说明 <script>例</script><img src="https://example.invalid/a">',
    snapshot: {
      version: 3, title: '合成简报', selection: '手选记录', asOf: '2026-12-28T00:00:00.000Z',
      citations: [{ code: 'R-1', version: 2, label: '记录' }],
      statements: [{ kind: 'executed', text: '已完成', refs: ['R-1'] }],
      comparisons: [{
        metric: '电位', context: '同一参比', unit: 'V',
        rows: Array.from({ length: 96 }, (_, i) => ({
          subject: '样品' + i, refs: ['R-1'],
          result: {
            state: 'quantified', value: 0, original: '0.00 V',
            role: 'result', decision: 'confirmed', disputed: false,
          } as const,
        })),
      }],
    },
  }
}

function gate<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}

const signal = new AbortController().signal
const block = (data: Buffer, eof = true) => ({ data: data.toString('base64'), eof, base64Encoded: true })
// Only the printer boundary is simulated. The HTML renderer, version and
// citation validation, byte limits, cancellation and cleanup are real.
const sample = Buffer.from('%PDF-1.7\n合成字节\n%%EOF\n')
function engine() {
  const read = vi.fn(async () => block(sample))
  const send = vi.fn(async (method: string, _params: object) => {
    if (method === 'Page.printToPDF') return { stream: 'pdf' }
    if (method === 'IO.read') return read()
    if (method === 'IO.close') return {}
    throw new Error('unexpected command')
  })
  const count = vi.fn(async () => 0)
  const page = {
    emulateMedia: vi.fn(async (_options: object) => {}),
    setContent: vi.fn<(html: string, options: object) => Promise<void>>().mockResolvedValue(undefined),
    locator: vi.fn(() => ({ count })),
  }
  type Handler = (route: { abort: (why: string) => Promise<void> }) => Promise<void>
  const context = {
    route: vi.fn<(pattern: string, handler: Handler) => Promise<void>>().mockResolvedValue(undefined),
    newPage: vi.fn(async () => page), newCDPSession: vi.fn(async () => ({ send })),
    close: vi.fn(async () => {}),
  }
  const browser = { newContext: vi.fn(async (_options: object) => context), close: vi.fn(async () => {}) }
  launch.mockResolvedValue(browser)
  return { browser, context, page, count, send, read }
}

const unavailable = { status: 503, message: 'TEMPORARY_FAILURE' }
test('prints the exact saved edition through local sandboxed Edge with no scripts, network or downloads', async () => {
  const { browser, context, page, send, read } = engine()
  const saved = edition()
  const expected = renderSavedReport(saved)
  read.mockResolvedValueOnce(block(sample.subarray(0, 11), false))
    .mockResolvedValueOnce(block(sample.subarray(11)))
  const job = renderReportPdf(saved, signal)
  saved.body = '后续版本'
  await expect(job).resolves.toEqual(sample)
  expect(launch).toHaveBeenCalledWith(expect.objectContaining({
    channel: 'msedge', headless: true, chromiumSandbox: true, timeout: 10_000,
    args: expect.arrayContaining(['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND']),
  }))
  expect(launch.mock.calls[0]![0].args).not.toContain('--no-sandbox')
  expect(browser.newContext).toHaveBeenCalledWith(expect.objectContaining({
    offline: true, javaScriptEnabled: false, serviceWorkers: 'block', bypassCSP: false,
    acceptDownloads: false, locale: 'zh-CN', permissions: [],
  }))
  expect(context.route).toHaveBeenCalledWith('**/*', expect.any(Function))
  expect(page.emulateMedia).toHaveBeenCalledWith({ media: 'print' })
  expect(page.setContent).toHaveBeenCalledWith(expected, expect.objectContaining({ waitUntil: 'load' }))
  expect(expected).toContain('手写说明 &lt;script&gt;')
  expect(expected).toContain('样品95')
  expect(expected).toContain('Microsoft YaHei')
  expect(expected).toContain('table-header-group')
  expect(send).toHaveBeenCalledWith('Page.printToPDF', expect.objectContaining({
    transferMode: 'ReturnAsStream', preferCSSPageSize: true, displayHeaderFooter: false,
  }))
  expect(send).toHaveBeenCalledWith('IO.read', { handle: 'pdf', size: 256 * 1024 })
  expect(send).toHaveBeenLastCalledWith('IO.close', { handle: 'pdf' })
  expect(context.close).toHaveBeenCalledOnce()
  expect(browser.close).toHaveBeenCalledOnce()
})

test('rejects raw HTML, a URL, mismatched versions and oversized input before starting Edge', async () => {
  const saved = edition()
  for (const input of ['<html>', 'https://example.invalid/', { ...saved, version: 4 }, { ...saved, url: 'file:///' }]) {
    await expect(renderReportPdf(input as SavedReport, signal)).rejects.toMatchObject({ status: 400 })
  }
  const snapshot = { ...saved.snapshot, title: 'x'.repeat(5 * 1024 * 1024) }
  await expect(renderReportPdf({ ...saved, snapshot }, signal)).rejects.toMatchObject({ status: 413 })
  await expect(renderReportPdf(saved, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(launch).not.toHaveBeenCalled()
})

test('blocks even an attempted subrequest or an unexpected resource element before printing', async () => {
  const { context, page, count, browser } = engine()
  const abort = vi.fn(async (_why: string) => {})
  page.setContent.mockImplementationOnce(async () => { await context.route.mock.calls[0]![1]({ abort }) })
  await expect(renderReportPdf(edition(), signal)).rejects.toMatchObject(unavailable)
  expect(abort).toHaveBeenCalledWith('blockedbyclient')
  count.mockResolvedValueOnce(1)
  await expect(renderReportPdf(edition(), signal)).rejects.toMatchObject(unavailable)
  expect(context.newCDPSession).not.toHaveBeenCalled()
  expect(browser.close).toHaveBeenCalledTimes(2)
})

test('stops reading at the size limit, discards incomplete output and closes on printer failure', async () => {
  const { read, send, context, browser } = engine()
  read.mockResolvedValue(block(Buffer.alloc(256 * 1024), false))
  await expect(renderReportPdf(edition(), signal)).rejects.toMatchObject({ status: 413 })
  expect(read).toHaveBeenCalledTimes(65)
  read.mockResolvedValueOnce(block(Buffer.from('%PDF-1.7\n')))
  await expect(renderReportPdf(edition(), signal)).rejects.toMatchObject(unavailable)
  read.mockRejectedValueOnce(new Error('local path and private body'))
  await expect(renderReportPdf(edition(), signal)).rejects.toMatchObject(unavailable)
  expect(send.mock.calls.filter(([method]) => method === 'IO.close')).toHaveLength(3)
  expect(context.close).toHaveBeenCalledTimes(3)
  expect(browser.close).toHaveBeenCalledTimes(3)
})

test('propagates cancellation, holding the only slot until a late launch is closed', async () => {
  const { browser } = engine()
  const controller = new AbortController()
  const started = gate<void>()
  const late = gate<typeof browser>()
  const closed = gate<void>()
  launch.mockImplementationOnce(() => { started.resolve(); return late.promise })
  browser.close.mockImplementationOnce(async () => { closed.resolve() })
  const job = renderReportPdf(edition(), controller.signal)
  await started.promise
  controller.abort()
  await expect(job).rejects.toMatchObject({ name: 'AbortError' })
  await expect(renderReportPdf(edition(), signal)).rejects.toMatchObject({ status: 429 })
  late.resolve(browser)
  await closed.promise
  await Promise.resolve()
  expect(browser.newContext).not.toHaveBeenCalled()
  expect(browser.close).toHaveBeenCalledOnce()
  await expect(renderReportPdf(edition(), signal)).resolves.toEqual(sample)
})

test('closes a stalled renderer on the total deadline without waiting for the page command', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { page, browser, context } = engine()
  const started = gate<void>()
  page.setContent.mockImplementationOnce(() => { started.resolve(); return new Promise<void>(() => {}) })
  const result = expect(renderReportPdf(edition(), signal)).rejects.toMatchObject(unavailable)
  await started.promise
  await vi.advanceTimersByTimeAsync(30_000)
  await result
  expect(context.close).toHaveBeenCalledOnce()
  expect(browser.close).toHaveBeenCalledOnce()
})

test('hides launch diagnostics and still closes Edge after context cleanup fails', async () => {
  const { browser, context } = engine()
  launch.mockRejectedValueOnce(new Error('local path'))
  await expect(renderReportPdf(edition(), signal)).rejects.toMatchObject(unavailable)
  context.close.mockRejectedValueOnce(new Error('local path'))
  await expect(renderReportPdf(edition(), signal)).rejects.toMatchObject(unavailable)
  expect(browser.close).toHaveBeenCalledOnce()
  await expect(renderReportPdf(edition(), signal)).resolves.toEqual(sample)
})
