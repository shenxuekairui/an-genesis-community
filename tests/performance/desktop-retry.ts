import { isDeepStrictEqual } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import type { Page, Request } from '@playwright/test'
import { id } from '../../contracts/identity.ts'
import { createRecord, recordDetail, recordReceipt, type RecordReceipt, type SourceRef } from '../../contracts/records.ts'
import { testHostname } from '../core/fixed-test-tls.ts'

type Pause = {
  requestId: string
  request: { method: string, url: string, headers: Record<string, string>, postData?: string }
  responseStatusCode?: number
}

function requireRetry(ok: unknown): asserts ok {
  if (!ok) throw new Error('G34_RETRY_MISMATCH')
}

// Only the dedicated Edge page is intercepted. Keep the real browser connection,
// synthetic DNS mapping, TLS pin, cookie handling and context guards throughout.
// In particular, route.fetch() would send a separate request outside Edge.
export async function beginRetry(page: Page, marker: string, signal: AbortSignal): Promise<{
  active(): boolean
  finish(signal: AbortSignal): Promise<void>
}> {
  const location = new URL(page.url())
  requireRetry(location.protocol === 'https:' && location.hostname === testHostname && location.port &&
    location.href === location.origin + '/' && page.context().pages().length === 1 && marker.trim())
  const records = location.origin + '/api/v1/records'
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const text = page.getByLabel('文字说明或粘贴内容')
  const session = await page.context().newCDPSession(page).catch(() => {
    throw new Error('G34_RETRY_SESSION')
  })
  let operation: string | undefined
  let source: SourceRef | undefined
  let receipt: RecordReceipt | undefined
  let lost = 0
  let manual = false
  let held: string | undefined
  let finishing = false
  let failed = false
  let wake!: () => void
  const paused = new Promise<void>(resolve => { wake = resolve })
  let closing: Promise<void> | undefined

  function detach() {
    page.off('close', stop)
    page.off('crash', stop)
    page.off('requestfinished', completed)
    page.off('requestfailed', completed)
    signal.removeEventListener('abort', stop)
    session.off('Fetch.requestPaused', intercept)
  }
  function stop() {
    if (failed) return
    failed = true
    wake()
    detach()
    // Close the isolated page first so cancellation cannot deliver a held
    // success to the application or start another automatic attempt.
    closing = page.close().catch(() => {}).then(() => session.detach().catch(() => {}))
  }
  function note(raw: string | undefined | null) {
    if (!raw) return
    let body: unknown
    try { body = JSON.parse(raw) } catch { return }
    if (Check(createRecord, body) && body.kind === 'note' && body.body === marker) return body
  }
  function completed(request: Request) {
    if (!held || finishing || request.url() !== records || request.method() !== 'POST') return
    if (note(request.postData())) stop()
  }
  function active() {
    return !!held && !finishing && !failed && !signal.aborted && !page.isClosed() && page.url() === location.href
  }

  async function response({ requestId, request, responseStatusCode }: Pause) {
    const body = request.url === records && request.method === 'POST' && note(request.postData)
    if (!body) {
      await session.send('Fetch.continueRequest', { requestId })
      return
    }
    // Compare only the operation key. Never copy the header map or print a
    // request, response, marker or Playwright exception.
    const name = Object.keys(request.headers).find(name => name.toLowerCase() === 'idempotency-key')
    const key = name && request.headers[name]
    const ref = body.sourceRefs?.[0]
    requireRetry(Check(id, key) && ref && ref.version === 1 && !ref.locator)
    operation ??= key
    source ??= ref
    requireRetry(!held && !failed && responseStatusCode === 201 && key === operation &&
      isDeepStrictEqual(body, { kind: 'note', body: marker, sourceRefs: [source] }))
    if (manual) {
      requireRetry(lost === 4 && receipt)
      held = requestId
      wake()
      return
    }

    // First submission and all three built-in reconnect attempts have
    // committed. Only their return path is interrupted, after checking each
    // real receipt. Leave the application's retry schedule untouched.
    requireRetry(lost < 4)
    const data = await session.send('Fetch.getResponseBody', { requestId })
    const value: unknown = JSON.parse(data.base64Encoded ? Buffer.from(data.body, 'base64').toString() : data.body)
    requireRetry(Check(recordReceipt, value) && value.version === 1 && !value.runId)
    receipt ??= value
    requireRetry(isDeepStrictEqual(receipt, value))
    lost++
    await session.send('Fetch.failRequest', { requestId, errorReason: 'ConnectionReset' })
  }
  function intercept(event: Pause) {
    void response(event).catch(stop)
  }

  async function finish(step: AbortSignal) {
    step.addEventListener('abort', stop, { once: true })
    try {
      requireRetry(active() && held && receipt && source && !step.aborted)
      finishing = true
      // Observe the editor's own immutable revision check. No probe or
      // out-of-band API call is used to prove that the note was filed.
      const history = records + '/' + receipt.recordId + '/revisions'
      const [posted, read] = await Promise.all([
        page.waitForResponse(r => r.url() === records && r.request().method() === 'POST' && !!note(r.request().postData())),
        page.waitForResponse(r => r.url() === history && r.request().method() === 'GET'),
        session.send('Fetch.continueRequest', { requestId: held }),
      ])
      requireRetry(posted.status() === 201 && isDeepStrictEqual(await posted.json(), receipt) && read.status() === 200)
      const { items } = await read.json()
      requireRetry(Array.isArray(items) && items.length === 1)
      const row = items[0]
      const saved: unknown = row.snapshot
      requireRetry(row.action === 'create' && row.version === 1 && row.revisionId === receipt.revisionId &&
        Check(recordDetail, saved) && saved.recordId === receipt.recordId && saved.revisionId === receipt.revisionId &&
        saved.version === 1 && saved.kind === 'note' && saved.body === marker && isDeepStrictEqual(saved.sourceRefs, [source]))
      await page.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
      requireRetry(await text.inputValue() === marker && !failed && !step.aborted)
      await session.detach()
      requireRetry(!failed && !step.aborted)
    } catch {
      stop()
      await closing
      throw new Error('G34_RETRY_FINISH')
    } finally {
      step.removeEventListener('abort', stop)
      detach()
    }
  }

  try {
    signal.addEventListener('abort', stop, { once: true })
    signal.throwIfAborted()
    page.on('close', stop)
    page.on('crash', stop)
    page.on('requestfinished', completed)
    page.on('requestfailed', completed)
    await page.locator('[data-eln-desktop-create="true"]').click()
    await text.fill(marker)
    await button('保存草稿').click()
    await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor()
    await button('新建手记并同步').click()
    session.on('Fetch.requestPaused', intercept)
    await session.send('Fetch.enable', { patterns: [{ urlPattern: records, requestStage: 'Response' }] })
    await button('确认同步').click()
    await page.getByText('尚未确认同步，请检查登录、网络和手记关联后重试。', { exact: true }).waitFor({ timeout: 20_000 })
    requireRetry(!failed && lost === 4 && await text.inputValue() === marker)
    manual = true
    await page.locator('[data-save-state="failed"]').getByRole('button', { name: '重试', exact: true }).click()
    const timer = setTimeout(stop, 10_000)
    try { await paused } finally { clearTimeout(timer) }
    await button('另写一份').waitFor()
    requireRetry(await button('另写一份').isEnabled())
    requireRetry(active())
    return { active, finish }
  } catch {
    stop()
    await closing
    throw new Error('G34_RETRY_PREPARE')
  }
}
