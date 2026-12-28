import type { Browser, BrowserContext, CDPSession } from 'playwright-core'
import type { SavedReport } from '../../../contracts/report-history.ts'
import { renderSavedReport } from '../../../modules/render/report/index.ts'
import { Failure } from '../identity/service.ts'

const MiB = 1024 * 1024
const maxPdfBytes = 16 * MiB
const chunkSize = 256 * 1024
const timeoutMs = 30_000
const tooLarge = () => new Failure(413, 'FILE_TOO_LARGE')
const unavailable = () => new Failure(503, 'TEMPORARY_FAILURE')
let occupied = false

// Freeze the authorized edition before the first await. D01 allows 4 MiB
// of facts, plus the saved prose and revision envelope. Escaping and table
// markup have their own budget. Nothing is shortened to fit a limit.
function documentFor(edition: SavedReport) {
  if (!edition || typeof edition !== 'object') throw new Failure(400, 'INVALID_INPUT')
  if (Buffer.byteLength(JSON.stringify(edition)) > 5 * MiB) throw tooLarge()
  let html: string
  try {
    html = renderSavedReport(edition)
  } catch {
    throw new Failure(400, 'INVALID_INPUT')
  }
  if (Buffer.byteLength(html) > 8 * MiB) throw tooLarge()
  return html
}

// Page.pdf() buffers the entire file before returning. Ask the same Chromium
// printer for a stream so even a small markup input cannot force an unlimited
// PDF allocation in the server. The production stylesheet owns A4 pagination,
// repeated table headings, CJK font fallbacks and local citation links.
async function printBytes(session: CDPSession, check: () => void) {
  const { stream } = await session.send('Page.printToPDF', {
    transferMode: 'ReturnAsStream', printBackground: true, preferCSSPageSize: true,
    displayHeaderFooter: false, paperWidth: 210 / 25.4, paperHeight: 297 / 25.4,
  })
  if (!stream) throw unavailable()
  const chunks: Buffer[] = []
  let length = 0
  try {
    for (;;) {
      check()
      const part = await session.send('IO.read', { handle: stream, size: chunkSize })
      check()
      if (part.data.length > 2 * chunkSize) throw tooLarge()
      const bytes = Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8')
      length += bytes.length
      if (bytes.length > chunkSize || length > maxPdfBytes) throw tooLarge()
      if (!bytes.length && !part.eof) throw unavailable()
      chunks.push(bytes)
      if (part.eof) break
    }
  } finally {
    await session.send('IO.close', { handle: stream })
  }
  const pdf = Buffer.concat(chunks, length)
  if (!pdf.subarray(0, 5).equals(Buffer.from('%PDF-')) ||
      !/%%EOF\s*$/.test(pdf.subarray(-64).toString('latin1'))) throw unavailable()
  return pdf
}

async function print(context: BrowserContext, html: string, active: () => void) {
  let attempted = false
  const check = () => {
    active()
    if (attempted) throw unavailable()
  }
  await context.route('**/*', route => {
    attempted = true
    return route.abort('blockedbyclient')
  })
  check()
  const page = await context.newPage()
  check()
  await page.emulateMedia({ media: 'print' })
  check()
  await page.setContent(html, { waitUntil: 'load', timeout: timeoutMs })
  check()
  const external = 'script,iframe,object,embed,base,link,form,[src],[srcset],[href]:not([href^="#ref-"])'
  if (await page.locator(external).count()) throw unavailable()
  check()
  const session = await context.newCDPSession(page)
  check()
  const pdf = await printBytes(session, check)
  check()
  return pdf
}

// Inject this function after history.read(ctx, id, version). Authorization,
// disconnect handling and download headers stay with the route. No profile,
// URL, executable path, HTML or printer settings are accepted from a request.
export async function renderReportPdf(edition: SavedReport, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted()
  if (occupied) throw new Failure(429, 'RATE_LIMITED')
  occupied = true
  const deadline = performance.now() + timeoutMs
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), timeoutMs)
  const life = AbortSignal.any([signal, timeout.signal])
  function active() {
    life.throwIfAborted()
    if (performance.now() >= deadline) throw unavailable()
  }
  let interrupt!: () => void
  const interrupted = new Promise<never>((_, reject) => { interrupt = () => reject(unavailable()) })
  life.addEventListener('abort', interrupt, { once: true })

  async function run() {
    let browser: Browser | undefined
    let context: BrowserContext | undefined
    try {
      const html = documentFor(edition)
      active()
      const { chromium } = await import('playwright-core')
      active()
      // Launch has its own timeout and cannot take an AbortSignal. Retain
      // ownership until it settles so a late process is always closed.
      browser = await chromium.launch({
        channel: 'msedge', headless: true, chromiumSandbox: true, timeout: 10_000,
        args: ['--disable-background-networking', '--disable-component-update', '--disable-sync',
          '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'],
      })
      active()
      context = await Promise.race([browser.newContext({
        locale: 'zh-CN', offline: true, javaScriptEnabled: false, serviceWorkers: 'block',
        acceptDownloads: false, bypassCSP: false, permissions: [],
      }), interrupted])
      active()
      return await Promise.race([print(context, html, active), interrupted])
    } finally {
      try {
        if (context) await Promise.race([context.close(), interrupted])
      } finally {
        try { await browser?.close() } finally { occupied = false }
      }
    }
  }

  try {
    const bytes = await Promise.race([run(), interrupted])
    active()
    return bytes
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof Failure) throw error
    // Edge diagnostics can include file paths or report text.
    throw unavailable()
  } finally {
    clearTimeout(timer)
    life.removeEventListener('abort', interrupt)
  }
}
