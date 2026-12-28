// Synthetic same-tab rehearsal only. No second login, reload or manual retry.
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import type { Page, Request, Route } from '@playwright/test'
import { sourceReceipt } from '../../contracts/core.ts'
import { id } from '../../contracts/identity.ts'
import { createRecord, recordDetail, recordReceipt, type RecordReceipt, type SourceRef } from '../../contracts/records.ts'
import { testHostname } from '../core/fixed-test-tls.ts'
import { prepareDraft } from './desktop-draft.ts'
import { withDesktopWorkload } from './desktop-host.ts'

type Pause = {
  requestId: string
  request: { method: string, url: string, headers: Record<string, string>, postData?: string }
  responseStatusCode?: number
}
type Mark = (stage: string) => void

function check(value: unknown): asserts value {
  if (!value) throw new Error('G34_SAME_PAGE_INCOMPLETE')
}

async function rehearse(page: Page, signal: AbortSignal, mark: Mark, samples: object[]) {
  const location = new URL(page.url())
  check(location.protocol === 'https:' && location.hostname === testHostname && location.port &&
    location.href === location.origin + '/' && page.context().pages().length === 1)
  const api = location.origin + '/api/v1/'
  const records = api + 'records', sources = api + 'sources'
  const a = '合成-先写-' + randomUUID().slice(0, 8)
  const b = '合成-另写-' + randomUUID().slice(0, 8)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const editor = page.locator('[data-workspace-state="capture"]')
  const text = editor.getByLabel('文字说明或粘贴内容', { exact: true })
  const previous = page.getByRole('region', { name: '上一份草稿', exact: true })
  const session = await page.context().newCDPSession(page)
  const state: { first?: RecordReceipt, ref?: SourceRef, key?: string, held?: string } = {}
  let failed = false, releasing = false
  let sourceWrites = 0, recordWrites = 0
  let wake!: () => void
  const paused = new Promise<void>(resolve => { wake = resolve })
  function fail() { failed = true; wake() }
  function active() {
    return !!state.held && !failed && !releasing && !signal.aborted && !page.isClosed() && page.url() === location.href
  }
  function ended(request: Request) {
    if (active() && request.url() === records && request.method() === 'POST') fail()
  }

  // Stay installed across the handover, B's own narrower guard, the late
  // receipt and both final reopens. Only A can send a write in this page.
  function permitted(request: Request) {
    const url = request.url()
    if (new URL(url).origin !== location.origin || url.includes(encodeURIComponent(b))) return false
    if (request.method() === 'GET' || request.method() === 'HEAD') return true
    if (request.method() !== 'POST') return false
    if (url === api + 'search/views/list') return request.postData() === JSON.stringify({ pinnedOnly: true })
    if (state.held || failed) return false
    const body: unknown = request.postDataJSON()
    if (url === sources) return ++sourceWrites === 1 && isDeepStrictEqual(body, { kind: 'text', text: a })
    if (url !== records || ++recordWrites > 2 || !Check(createRecord, body)) return false
    const ref = body.sourceRefs?.[0]
    if (!ref || ref.version !== 1 || ref.locator) return false
    state.ref ??= ref
    return isDeepStrictEqual(body, { kind: 'note', body: a, sourceRefs: [state.ref] })
  }
  async function guard(route: Route) {
    let allowed = false
    try { allowed = permitted(route.request()) } catch { fail() }
    if (allowed) return route.fallback()
    fail()
    await route.abort('blockedbyclient').catch(() => {})
  }

  // Drop just the first committed receipt. Hold the first automatic replay
  // at the response boundary, leaving its real bytes unread until B reopens.
  async function intercept({ requestId, request, responseStatusCode }: Pause) {
    if (request.url !== records || request.method !== 'POST') {
      await session.send('Fetch.continueRequest', { requestId })
      return
    }
    const name = Object.keys(request.headers).find(name => name.toLowerCase() === 'idempotency-key')
    const key = name && request.headers[name]
    check(Check(id, key) && state.ref && responseStatusCode === 201 && !state.held &&
      isDeepStrictEqual(JSON.parse(request.postData ?? ''), { kind: 'note', body: a, sourceRefs: [state.ref] }))
    if (state.first) {
      check(recordWrites === 2 && key === state.key)
      state.held = requestId
      wake()
      return
    }
    check(recordWrites === 1)
    const data = await session.send('Fetch.getResponseBody', { requestId })
    const value: unknown = JSON.parse(data.base64Encoded ? Buffer.from(data.body, 'base64').toString() : data.body)
    check(Check(recordReceipt, value) && value.version === 1 && !value.runId)
    state.first = value
    state.key = key
    await session.send('Fetch.failRequest', { requestId, errorReason: 'ConnectionReset' })
  }
  function receive(event: Pause) { void intercept(event).catch(fail) }

  async function verifyDraft(draft: string, marker: string, status: 'local' | 'synced') {
    await editor.locator('[data-save-state="' + status + '"]').waitFor()
    check(await editor.getAttribute('data-draft-id') === draft && await text.inputValue() === marker &&
      /· v1$/.test((await editor.locator('header p').innerText()).trim()))
  }
  async function reopen(draft: string) {
    await button('本机草稿').click()
    const list = page.getByRole('region', { name: '本机草稿', exact: true })
    await list.getByRole('button', { name: new RegExp('^草稿\\s*' + draft + '\\s*版本\\s*1$') }).click()
    await text.waitFor()
  }

  try {
    signal.addEventListener('abort', fail, { once: true })
    signal.throwIfAborted()
    page.on('requestfailed', ended)
    page.on('requestfinished', ended)
    page.on('close', fail)
    await page.route('**/*', guard)
    mark('save-first')
    await page.locator('[data-capture-action="manual"]').click()
    const firstId = await editor.getAttribute('data-draft-id')
    check(Check(id, firstId) && await text.inputValue() === '')
    await text.fill(a)
    await button('保存草稿').click()
    await editor.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
    await button('新建手记并同步').click()
    session.on('Fetch.requestPaused', receive)
    await session.send('Fetch.enable', { patterns: [{ urlPattern: records, requestStage: 'Response' }] })
    mark('send-first')
    const [created] = await Promise.all([
      page.waitForResponse(r => r.url() === sources && r.request().method() === 'POST'),
      button('确认同步').click(),
    ])
    const source: unknown = await created.json()
    check(created.status() === 201 && Check(sourceReceipt, source) && source.version === 1 && !source.files.length)
    mark('automatic-retry')
    const timeout = setTimeout(fail, 15_000)
    try { await paused } finally { clearTimeout(timeout) }
    const { held, first, ref } = state
    check(active() && held && first && ref && source.sourceId === ref.sourceId)
    mark('write-another')
    const originalSize = page.viewportSize()
    check(originalSize)
    await page.setViewportSize({ width: 360, height: 800 })
    const fits = (name: string) => button(name).evaluate(element => {
      const rect = element.getBoundingClientRect()
      const status = element.parentElement?.querySelector('[role="status"]')
      if (!status) return false
      const label = status.getBoundingClientRect()
      return rect.left >= 0 && rect.right <= innerWidth && rect.height >= 44 &&
        label.left >= 0 && label.right <= innerWidth && status.scrollWidth <= status.clientWidth &&
        (label.bottom <= rect.top || label.right <= rect.left)
    })
    check(await fits('另写一份'))
    await button('另写一份').click()
    const prefix = '上一份草稿 ' + firstId.slice(0, 8) + ' · 第 1 版 · '
    const pending = previous.getByText(prefix + '正在后台同步。可继续记录并保存到本机。', { exact: true })
    await pending.waitFor()
    mark('narrow-background')
    check(await fits('停止上一份同步'))
    await page.setViewportSize(originalSize)
    const secondId = await editor.getAttribute('data-draft-id')
    check(Check(id, secondId) && secondId !== firstId && active())
    const step = () => AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    const act = await prepareDraft(page, b, active, step(), mark, 'already-open')
    for (const action of ['input', 'switch', 'save'] as const) {
      mark(action)
      const start = performance.now()
      const { active: busy, textIntact, focusIntact, saved } = await act(action, step())
      samples.push({ action, elapsedMs: Math.round(performance.now() - start), active: busy, textIntact, focusIntact, saved })
      check(busy && textIntact && focusIntact && (action !== 'save' || saved))
    }
    mark('before-receipt')
    await verifyDraft(secondId, b, 'local')
    const heading = await editor.locator('header h1').elementHandle()
    const focused = () => heading.evaluate(node => node.isConnected && document.hasFocus() && document.activeElement === node)
    check(await focused() && await pending.isVisible() && active())

    mark('release-first')
    releasing = true
    const history = records + '/' + first.recordId + '/revisions'
    const [replay, read] = await Promise.all([
      page.waitForResponse(r => r.url() === records && r.request().method() === 'POST'),
      page.waitForResponse(r => r.url() === history && r.request().method() === 'GET'),
      session.send('Fetch.continueRequest', { requestId: held }),
    ])
    check(replay.status() === 201 && isDeepStrictEqual(await replay.json(), first) && read.status() === 200)
    const { items } = await read.json()
    check(Array.isArray(items) && items.length === 1 && items[0].version === 1 &&
      items[0].action === 'create' && items[0].revisionId === first.revisionId)
    const saved: unknown = items[0].snapshot
    check(Check(recordDetail, saved) && saved.recordId === first.recordId && saved.revisionId === first.revisionId &&
      saved.kind === 'note' && saved.version === 1 && saved.body === a && isDeepStrictEqual(saved.sourceRefs, [ref]))
    mark('after-receipt')
    await previous.getByText(prefix + '已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
    await verifyDraft(secondId, b, 'local')
    check(await focused() && !failed)
    await heading.dispose()
    mark('reopen-first')
    await reopen(firstId)
    await verifyDraft(firstId, a, 'synced')
    mark('reopen-second')
    await reopen(secondId)
    await verifyDraft(secondId, b, 'local')
    check(!failed && sourceWrites === 1 && recordWrites === 2 && page.context().pages().length === 1)
    signal.throwIfAborted()
  } finally {
    signal.removeEventListener('abort', fail)
    page.off('requestfailed', ended)
    page.off('requestfinished', ended)
    page.off('close', fail)
    session.off('Fetch.requestPaused', receive)
    // Dispose the one synthetic page before detaching a possibly paused CDP
    // session. Cleanup must not accidentally resume a failed rehearsal.
    await page.close()
    await session.detach().catch(() => {})
  }
}

async function main() {
  if (process.platform !== 'win32' || process.argv.length !== 4 ||
    process.argv[2] !== '--exclusive-synthetic' || process.argv[3] !== '--rehearse') {
    console.error('Reserve the Windows synthetic recovery slot and use --exclusive-synthetic --rehearse.')
    process.exitCode = 2
    return
  }
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)])
  const scope = 'G34 Windows Edge single-tab automatic retry rehearsal only'
  const samples: object[] = []
  let stage = 'load'
  function mark(name: string) { stage = name }
  try {
    const browser = await withDesktopWorkload(signal, async work => {
      const page = await work.restart(signal)
      await rehearse(page, signal, mark, samples)
      mark('cleanup')
      return work.browserVersion
    }, mark, true)
    signal.throwIfAborted()
    console.log(JSON.stringify({ scope, browser, samples, sameReceipt: true, firstSynced: true, secondLocal: true }))
  } catch (error) {
    const failure = error instanceof Error && /^G34_[A-Z_]+$/.test(error.message) ? error.message : 'G34_INCOMPLETE'
    console.error(JSON.stringify({ scope, stage, failure, samples }))
    process.exitCode = 1
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
if (import.meta.main) await main()
