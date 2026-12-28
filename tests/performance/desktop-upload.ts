// The caller owns the signed-in page. Only the single-tab rehearsal
// switches to another local draft while this upload is in flight.
import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import type { Page, Request, Response, Route } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { createSource, sourceReceipt } from '../../contracts/core.ts'
import { id } from '../../contracts/identity.ts'
import { recordDetail, recordReceipt } from '../../contracts/records.ts'
import { isPinnedSource } from '../../contracts/source-catalog.ts'
import { uploadBytes, uploadProbe } from './desktop-upload-probe.ts'

export { installUploadProbe, uploadBytes, uploadBytesPerSecond } from './desktop-upload-probe.ts'

const sources = '/api/v1/sources'
const records = '/api/v1/records'
const slot = /^\/api\/v1\/sources\/[a-f0-9-]{36}\/files\/[a-f0-9-]{36}$/
const history = /^\/api\/v1\/records\/[a-f0-9-]{36}\/revisions$/
const detail = /^\/api\/v1\/sources\/[a-f0-9-]{36}\?version=1$/
const mimeType = 'application/octet-stream'
const stageMs = 15_000

type Transfer = { active(): boolean, finish(signal: AbortSignal): Promise<void> }
type FileProof = { name: string, sha256: string }
export type UploadDraft = FileProof & { draftId: string }

function requireFact(ok: unknown): asserts ok {
  if (!ok) throw new Error('G34_UPLOAD_MISMATCH')
}

async function receipt(request: Request, status: number): Promise<unknown> {
  const response = await request.response()
  requireFact(response && !response.fromServiceWorker() && response.status() === status)
  return response.json()
}

// Observe the UI's own writes and fixed-version reads. Do not issue a
// separate request or re-send a body on the user's behalf.
async function pendingSlot(request: Request, expected: FileProof) {
  const command: unknown = request.postDataJSON()
  requireFact(Check(createSource, command) && command.kind === 'managed' && command.files.length === 1)
  const manifest = command.files[0]!
  requireFact(manifest.name === expected.name && manifest.bytes === uploadBytes &&
    manifest.mediaType === mimeType && manifest.sha256 === expected.sha256)
  const pending = await receipt(request, 201)
  requireFact(Check(sourceReceipt, pending) && pending.version === 1 && pending.files.length === 1)
  const file = pending.files[0]!
  requireFact(file.localFileId === manifest.localFileId && file.state === 'pending')
  return { sourceId: pending.sourceId, file, command, path: sources + '/' + pending.sourceId + '/files/' + file.fileId }
}

async function verify(requests: Request[], origin: string, saved: Awaited<ReturnType<typeof pendingSlot>>) {
  const { sourceId, file, command, path } = saved
  const source = sources + '/' + sourceId + '?version=1'
  requireFact(requests.length === 6)
  const note = await receipt(requests[4]!, 201)
  requireFact(Check(recordReceipt, note) && note.version === 1 && !note.runId)
  requireFact(same(requests.map(r => r.method() + ' ' + r.url().slice(origin.length)), [
    'POST ' + sources, 'GET ' + source, 'PUT ' + path, 'GET ' + source,
    'POST ' + records, 'GET ' + records + '/' + note.recordId + '/revisions',
  ]))
  const verified = { ...file, state: 'verified' }
  requireFact(same(await receipt(requests[2]!, 200), { sourceId, version: 1, files: [verified] }))
  for (const [index, state] of [[1, file], [3, verified]] as const) {
    const pinned = await receipt(requests[index]!, 200)
    requireFact(isPinnedSource(pinned, { sourceId, version: 1 }) && same(pinned.source, command) && same(pinned.files, [state]))
  }
  const refs = [{ sourceId, version: 1 }]
  requireFact(same(requests[4]!.postDataJSON(), { kind: 'note', body: '', sourceRefs: refs }))
  const rows = await receipt(requests[5]!, 200)
  requireFact(rows && typeof rows === 'object' && 'items' in rows && Array.isArray(rows.items) && rows.items.length === 1)
  const row = rows.items[0]
  const snapshot: unknown = row?.snapshot
  requireFact(row?.action === 'create' && row.version === 1 && row.revisionId === note.revisionId &&
    Check(recordDetail, snapshot) && snapshot.recordId === note.recordId && snapshot.revisionId === note.revisionId &&
    snapshot.version === 1 && !snapshot.runId && snapshot.kind === 'note' && snapshot.body === '' &&
    same(snapshot.sourceRefs, refs))
}

async function saveDraft(page: Page, buffer: Buffer, name: string, remaining: () => { timeout: number }) {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.getByRole('navigation', { name: '实验手记', exact: true })
    .getByRole('button', { name: '录入', exact: true }).click(remaining())
  await page.locator('[data-capture-action="file"]').click(remaining())
  const editor = page.locator('[data-workspace-state="capture"]')
  requireFact(await editor.getByLabel('文字说明或粘贴内容', { exact: true }).inputValue(remaining()) === '' &&
    (await editor.locator('header p').innerText(remaining())).includes('未提交') &&
    await editor.locator('[data-capture-item-id]').count() === 0)
  await page.getByTestId('capture-files-input').setInputFiles({ name, mimeType, buffer }, remaining())
  await editor.getByText(name, { exact: true }).first().waitFor(remaining())
  requireFact(await editor.locator('[data-capture-item-id]').count() === 1)
  await button('保存草稿').click(remaining())
  await page.getByTestId('workspace-status-notice').filter({ hasText: '已收到本机草稿回执' }).waitFor(remaining())
  await button('新建手记并同步').click(remaining())
}

export async function beginUpload(page: Page, marker: string, signal: AbortSignal,
  samePage?: (first: UploadDraft) => void): Promise<Transfer> {
  if (signal.aborted || page.isClosed() || !marker.trim() || /[\p{Cc}\p{Cs}]/u.test(marker)) {
    throw new Error('G34_UPLOAD_SETUP')
  }
  const origin = new URL(page.url()).origin
  // A caption would register a second text source. Use the round marker
  // solely as the synthetic seed for the one filename and its bytes.
  const seed = createHash('sha256').update('G34 upload:').update(marker).digest()
  const name = 'g34-' + seed.toString('hex').slice(0, 16) + '.bin'
  const buffer = Buffer.alloc(uploadBytes, seed)
  const sha256 = createHash('sha256').update(buffer).digest('hex')
  const requests: Request[] = []
  let previous: string | undefined
  let pending: Awaited<ReturnType<typeof pendingSlot>> | undefined
  let finishing = false, disposed = false
  const stopped = new AbortController()
  const probe = uploadProbe(origin, sha256, stop)
  const matches = (url: URL) => url.origin === origin && slot.test(url.pathname) && !url.search

  function observe(request: Request) {
    if (disposed) return
    const url = new URL(request.url())
    if (url.origin !== origin) return
    const path = url.pathname + url.search
    if (request.method() === 'GET') {
      if (!history.test(path) && !detail.test(path)) return
    } else if (path !== records && path !== sources && !slot.test(path)) return
    requests.push(request)
    if (requests.length > 6 || (!finishing && requests.length > 3)) stop()
  }
  function failed(request: Request) {
    if (requests.includes(request)) stop()
  }
  function answered(response: Response) {
    const request = response.request()
    if (requests.includes(request) && (!response.ok() || response.fromServiceWorker() ||
        (request.method() === 'PUT' && !finishing))) stop()
  }

  // Bind before forwarding the exact browser PUT. Nothing is fulfilled
  // here, and no request from another page is routed through this handler.
  async function bind(route: Route) {
    try {
      const request = route.request()
      const create = requests[0]
      requireFact(!disposed && !pending && request.method() === 'PUT' &&
        create && create.url() === origin + sources && create.method() === 'POST')
      const saved = await pendingSlot(create, { name, sha256 })
      requireFact(!disposed && request.url() === origin + saved.path)
      pending = saved
      probe.arm(saved.path)
      await route.fallback()
    } catch {
      stop()
      await route.abort('aborted').catch(() => {})
    }
  }

  const watchdog = setTimeout(stop, 60_000)
  watchdog.unref()
  function dispose() {
    if (disposed) return
    disposed = true
    clearTimeout(watchdog)
    probe.dispose()
    signal.removeEventListener('abort', stop)
    page.off('request', observe)
    page.off('requestfailed', failed)
    page.off('response', answered)
    page.off('crash', stop)
    page.off('close', stop)
    requests.length = 0
  }
  function stop() {
    if (disposed) return
    stopped.abort()
    dispose()
    // This page is disposable. Closing it cancels unresolved Playwright
    // actions as well as any late retry. Never close its context or peers.
    if (!page.isClosed()) void page.close().catch(() => {})
  }
  function active() {
    return !disposed && !finishing && !page.isClosed() && !!pending && requests.length === 3 && probe.active()
  }

  // Bound setup and teardown separately. Callers may give a shorter budget.
  // Do not let an exception serialize Playwright call logs or response bodies.
  async function stage(step: AbortSignal, code: string, run: (remaining: () => { timeout: number }) => Promise<void>) {
    const deadline = performance.now() + stageMs
    const timer = setTimeout(stop, stageMs)
    step.addEventListener('abort', stop, { once: true })
    let cancel!: () => void
    const interrupted = new Promise<never>((_, reject) => {
      cancel = () => reject(new Error(code))
    })
    stopped.signal.addEventListener('abort', cancel, { once: true })
    const remaining = () => {
      const timeout = Math.ceil(deadline - performance.now())
      requireFact(timeout > 0 && !step.aborted && !stopped.signal.aborted)
      return { timeout }
    }
    try {
      remaining()
      await Promise.race([run(remaining), interrupted])
      remaining()
    } catch {
      stopped.signal.removeEventListener('abort', cancel)
      stop()
      throw new Error(code)
    } finally {
      clearTimeout(timer)
      stopped.signal.removeEventListener('abort', cancel)
      step.removeEventListener('abort', stop)
    }
  }

  await stage(signal, 'G34_UPLOAD_PREPARE', async remaining => {
    await saveDraft(page, buffer, name, remaining)
    if (samePage) {
      const draftId = await page.locator('[data-workspace-state="capture"]').getAttribute('data-draft-id', remaining())
      requireFact(Check(id, draftId))
      samePage({ draftId, name, sha256 })
      previous = '上一份草稿 ' + draftId.slice(0, 8) + ' · 第 1 版 · '
    }
    remaining()
    page.on('request', observe)
    page.on('requestfailed', failed)
    page.on('response', answered)
    page.on('crash', stop)
    page.on('close', stop)
    try {
      await page.route(matches, bind)
      await page.getByRole('button', { name: '确认同步', exact: true }).click(remaining())
      await probe.ready
      requireFact(active())
    } finally {
      if (!page.isClosed()) await page.unroute(matches, bind)
    }
    requireFact(active())
  })
  signal.addEventListener('abort', stop, { once: true })
  return {
    active,
    async finish(end: AbortSignal) {
      await stage(end, 'G34_UPLOAD_FINISH', async remaining => {
        requireFact(active() && pending)
        finishing = true
        probe.release()
        const success = '已核验记录和全部来源，可在来源库查看。'
        const notice = previous ? page.getByRole('region', { name: '上一份草稿', exact: true })
          .getByText(previous + success, { exact: true }) : page.getByText(success, { exact: true })
        await notice.waitFor(remaining())
        requireFact(probe.complete())
        await verify(requests, origin, pending)
        requireFact(requests.length === 6)
      })
      dispose()
    },
  }
}
