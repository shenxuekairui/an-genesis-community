// Single-tab synthetic rehearsal only. Exercise the application's real
// handover while the loopback server is still consuming A's original.
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import type { Page, Request, Route } from '@playwright/test'
import { Check } from '@sinclair/typebox/value'
import { createSource, sourceReceipt } from '../../contracts/core.ts'
import { id } from '../../contracts/identity.ts'
import { recordReceipt } from '../../contracts/records.ts'
import { testHostname } from '../core/fixed-test-tls.ts'
import { prepareDraft } from './desktop-draft.ts'
import { withDesktopWorkload } from './desktop-host.ts'
import { beginUpload, uploadBytes, uploadBytesPerSecond, type UploadDraft } from './desktop-upload.ts'

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('G34_SAME_UPLOAD_INCOMPLETE')
}

// Installed before A is selected and retained through both reopens. The
// upload helper also verifies the six responses and the actual streamed
// bytes. Do not buffer the PUT here or issue any additional API request.
function network(origin: string, localText: string) {
  const api = origin + '/api/v1/'
  const state: {
    first?: UploadDraft, source?: Request, target?: { sourceId: string, fileId: string }, note?: Request
  } = {}
  let failed = false, uploaded = false, released = false, checked = false
  async function permitted(request: Request) {
    const url = request.url(), method = request.method()
    if (failed || new URL(url).origin !== origin || url.includes(encodeURIComponent(localText))) return false
    if (method === 'GET' || method === 'HEAD') {
      if (!url.startsWith(api)) return true
      if (url === api + 'session' || url === api + 'preferences') return true
      if (method !== 'GET') return false
      if (state.source && !state.note && url.startsWith(api + 'sources/')) {
        if (!state.target) {
          const result: unknown = await (await state.source.response())?.json()
          check(Check(sourceReceipt, result) && result.version === 1 && result.files.length === 1)
          state.target = { sourceId: result.sourceId, fileId: result.files[0]!.fileId }
        }
        return url === api + 'sources/' + state.target.sourceId + '?version=1'
      }
      if (!state.note || checked) return false
      const saved: unknown = await (await state.note.response())?.json()
      check(Check(recordReceipt, saved) && saved.version === 1)
      checked = url === api + 'records/' + saved.recordId + '/revisions'
      return checked
    }
    if (method === 'POST' && url === api + 'search/views/list') {
      return request.postData() === JSON.stringify({ pinnedOnly: true })
    }
    const { first, target } = state
    if (!first) return false
    if (method === 'POST' && url === api + 'sources' && !state.source) {
      const body: unknown = request.postDataJSON()
      check(Check(createSource, body) && body.kind === 'managed' && body.files.length === 1)
      check(same(body, { kind: 'managed', files: [{ localFileId: body.files[0]!.localFileId,
        name: first.name, bytes: uploadBytes, sha256: first.sha256, mediaType: 'application/octet-stream' }] }))
      state.source = request
      return true
    }
    if (!target) return false
    if (method === 'PUT' && !uploaded && !released) {
      uploaded = url === api + 'sources/' + target.sourceId + '/files/' + target.fileId
      return uploaded
    }
    if (method !== 'POST' || url !== api + 'records' || !released || state.note) return false
    check(same(request.postDataJSON(), { kind: 'note', body: '', sourceRefs: [{ sourceId: target.sourceId, version: 1 }] }))
    state.note = request
    return true
  }
  return {
    async guard(route: Route) {
      try {
        if (await permitted(route.request())) { await route.fallback(); return }
      } catch { /* Report only the fixed stage, never the request or its contents. */ }
      failed = true
      await route.abort('blockedbyclient').catch(() => {})
    },
    identify(first: UploadDraft) { check(!state.first); state.first = first },
    first() { check(state.first); return state.first },
    transferring: () => uploaded && !failed && !released && !state.note,
    release() { check(uploaded && !failed && !released); released = true },
    complete: () => !failed && uploaded && released && !!state.note && checked,
  }
}

async function rehearse(page: Page, signal: AbortSignal, mark: (name: string) => void, samples: object[]) {
  const { origin, port } = new URL(page.url())
  check(origin === 'https://' + testHostname + ':' + port && Number(port) > 1023 &&
    page.url() === origin + '/' && page.context().pages().length === 1)
  const b = '合成-另写-' + randomUUID().slice(0, 8)
  const gate = network(origin, b)
  const step = () => AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const previous = page.getByRole('region', { name: '上一份草稿', exact: true })
  const editor = page.locator('[data-workspace-state="capture"]')
  const text = editor.getByLabel('文字说明或粘贴内容', { exact: true })
  const items = editor.locator('[data-capture-item-id]')

  async function verify(draft: string, state: 'synced' | 'local') {
    await editor.locator('[data-save-state="' + state + '"]').waitFor()
    check(await editor.getAttribute('data-draft-id') === draft &&
      /· v1$/.test((await editor.locator('header p').innerText()).trim()))
    if (state === 'local') check(await text.inputValue() === b && await items.count() === 0)
    else {
      check(await text.inputValue() === '' && await items.count() === 1)
      await items.getByText(gate.first().name, { exact: true }).waitFor()
    }
  }
  async function reopen(draft: string) {
    await button('本机草稿').click()
    const list = page.getByRole('region', { name: '本机草稿', exact: true })
    await list.getByRole('button', { name: new RegExp('^草稿\\s*' + draft + '\\s*版本\\s*1$') }).click()
    await text.waitFor()
  }

  try {
    signal.throwIfAborted()
    await page.route('**/*', gate.guard)
    mark('upload-first')
    const upload = await beginUpload(page, randomUUID(), signal, gate.identify)
    const active = () => upload.active() && gate.transferring() && !signal.aborted && page.url() === origin + '/'
    const first = gate.first()
    check(active() && await editor.getAttribute('data-draft-id') === first.draftId)
    mark('write-another')
    await button('另写一份').click()
    const prefix = '上一份草稿 ' + first.draftId.slice(0, 8) + ' · 第 1 版 · '
    const pending = previous.getByText(prefix + '正在后台同步。可继续记录并保存到本机。', { exact: true })
    await pending.waitFor()
    const second = await editor.getAttribute('data-draft-id')
    check(Check(id, second) && second !== first.draftId && await items.count() === 0 && active())
    const act = await prepareDraft(page, b, active, step(), mark, 'already-open')
    for (const action of ['input', 'switch', 'save'] as const) {
      mark(action)
      const start = performance.now()
      const { active: busy, textIntact, focusIntact, saved } = await act(action, step())
      const elapsed = performance.now() - start
      samples.push({ action, elapsedMs: Math.round(elapsed), active: busy, textIntact, focusIntact, saved })
      check(elapsed <= 15_000 && busy && textIntact && focusIntact && (action !== 'save' || saved))
    }
    mark('before-receipt')
    await verify(second, 'local')
    const heading = await editor.locator('header h1').elementHandle()
    const focused = () => heading.evaluate(node => node.isConnected && document.hasFocus() && document.activeElement === node)
    try {
      check(await focused() && await pending.isVisible() && active())
      mark('release-upload')
      gate.release()
      await upload.finish(step())
      mark('after-receipt')
      check(gate.complete() && !upload.active() && await focused())
      await verify(second, 'local')
      check(await focused())
    } finally { await heading.dispose() }
    mark('reopen-first')
    await reopen(first.draftId)
    await verify(first.draftId, 'synced')
    mark('reopen-second')
    await reopen(second)
    await verify(second, 'local')
    check(gate.complete() && page.context().pages().length === 1 && page.url() === origin + '/')
    signal.throwIfAborted()
  } finally {
    // Closing this isolated page also interrupts a partially consumed upload
    // on failure. Never release it just to make a failed round appear clean.
    if (!page.isClosed()) await page.close()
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
  const scope = 'G34 Windows Edge single-tab upload rehearsal only'
  const samples: object[] = []
  let stage = 'load'
  function mark(name: string) { stage = name }
  try {
    const browser = await withDesktopWorkload(signal, async work => {
      await rehearse(await work.restart(signal), signal, mark, samples)
      mark('cleanup')
      return work.browserVersion
    }, mark, 'large-upload')
    signal.throwIfAborted()
    console.log(JSON.stringify({ scope, browser, uploadBytes, uploadBytesPerSecond, samples,
      firstSynced: true, secondLocal: true, focusPreserved: true }))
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
