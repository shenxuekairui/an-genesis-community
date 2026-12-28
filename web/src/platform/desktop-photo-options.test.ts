import { expect, test, vi } from 'vitest'
import type { Receipt } from './ModelReceipts.tsx'
import type { CatalogWorkspacePort } from '../features/catalog/index.ts'
import { desktopPhotoOptions } from './desktop-photo-options.ts'

function ticket(): Receipt {
  const sourceRefs = [2, 1].map(version => ({ sourceId: crypto.randomUUID(), version,
    locator: { kind: 'page' as const, page: 1 } }))
  const modelId = 'synthetic.test'
  const items = sourceRefs.map(() => ({ kind: 'image' as const, pngBase64: 'iVBORw0KGgo=' }))
  return {
    job: { jobId: crypto.randomUUID(), modelId, status: 'succeeded', elapsedMs: 1, failure: null },
    request: { sourceRefs, context: '', modelId, targetVersions: [] },
    preview: { previewId: crypto.randomUUID(), scopeDigest: 'a'.repeat(64), modelId,
      expiresAt: new Date().toISOString(), renderedInputs: { context: '', items } },
    result: { transcript: '纸条平整', suggestions: [{ id: crypto.randomUUID(), value: '纸条平整',
      role: 'observation', uncertain: false, sourceRefs: [sourceRefs[1]!], reason: '原文' }] },
  }
}

test('two page-one sources display as separate images and retain their original page and version in the write', async () => {
  const receipt = ticket()
  const initial = structuredClone(receipt)
  const createRecord = vi.fn().mockRejectedValue(new Error('NETWORK'))
  const library = { createRecord, listRecordRevisions: vi.fn() } as unknown as CatalogWorkspacePort
  const options = desktopPhotoOptions(receipt, library)
  expect(options).toHaveLength(1)
  const [draft] = options
  expect(draft!.report.sections.observation).toBe('图 2 · 纸条平整')
  expect(createRecord).not.toHaveBeenCalled()
  await expect(draft!.save(draft!.report, new AbortController().signal)).rejects.toThrow('SAVE_UNCONFIRMED')
  expect(createRecord.mock.calls[0]![0].sourceRefs).toEqual(initial.request.sourceRefs)
  expect(receipt).toEqual(initial)
})

test('does not extend editing to a targeted, partial, foreign, text, pending or mismatched request', () => {
  const library = {} as CatalogWorkspacePort
  for (const change of [
    (r: Receipt) => { r.request.targetVersions.push({ recordId: crypto.randomUUID(), version: 1 }) },
    (r: Receipt) => { r.request.context = '上下文' },
    (r: Receipt) => { r.request.sourceRefs[0]!.locator = { kind: 'region', page: 1, x: 0, y: 0, w: .5, h: 1 } },
    (r: Receipt) => { r.result!.suggestions[0]!.sourceRefs = ticket().request.sourceRefs },
    (r: Receipt) => { r.preview.renderedInputs.items[1] = { kind: 'text', text: '内容' } },
    (r: Receipt) => { r.job.status = 'running' },
    (r: Receipt) => { r.preview.modelId = 'other' },
    (r: Receipt) => { r.preview.renderedInputs.items.pop() },
  ]) {
    const r = ticket()
    change(r)
    expect(desktopPhotoOptions(r, library)).toEqual([])
  }
})
