import { expect, test, vi } from 'vitest'
import type { PreviewRequest } from '../../../contracts/model-preview.ts'
import { catalogReads } from './catalog-reads.ts'
import { catalogWrites } from './catalog-requests.ts'
import { createDesktopPhotoWriter } from './desktop-photo-writer.ts'
import type { AiReport } from './photo-ai-types.ts'
import { SessionRequestError } from './request-error.ts'

function fixture() {
  const sourceId = crypto.randomUUID()
  const scope: PreviewRequest = {
    modelId: 'vision-test', targetVersions: [], context: '',
    sourceRefs: [
      { sourceId, version: 7, locator: { kind: 'page', page: 3 } },
      { sourceId: crypto.randomUUID(), version: 1, locator: { kind: 'page', page: 1 } },
      { sourceId, version: 7, locator: { kind: 'page', page: 2 } },
    ],
  }
  const report: AiReport = { body: '核对后的记录', sections: { observation: '蓝色', todo: '待复核' },
    warnings: ['缺日期'], transcript: '原始识别内容' }
  const draft = { kind: 'experiment', execution: 'draft', body: report.body,
    sections: structuredClone(report.sections), sourceRefs: structuredClone(scope.sourceRefs) }
  const receipt = { recordId: crypto.randomUUID(), version: 1, revisionId: crypto.randomUUID() }
  const createdAt = new Date().toISOString()
  const snapshot = { ...receipt, ...draft, createdAt, modifiedAt: createdAt, filing: 'unfiled',
    occurred: { precision: 'unknown', localDate: null }, events: [], relatedIds: [], mergedIds: [], mergedInto: null }
  const row = { revisionId: receipt.revisionId, version: 1, authorId: crypto.randomUUID(), createdAt,
    reason: null, undoes: null, restores: null, action: 'create', evidence: [], snapshot }
  const post = vi.fn<Parameters<typeof catalogWrites>[0]>().mockResolvedValue(receipt)
  const get = vi.fn<Parameters<typeof catalogReads>[0]>().mockResolvedValue({ items: [row] })
  const catalog = { ...catalogWrites(post, () => {}), ...catalogReads(get, () => {}) }
  const save = createDesktopPhotoWriter(catalog, scope)
  const signal = new AbortController().signal
  return { scope, report, signal, draft, receipt, row, post, get, catalog, save }
}

test('only the reviewed draft and all selected pages in original order reach the bound catalog', async () => {
  const { save, report, signal, post, get, receipt, draft } = fixture()
  expect(post).not.toHaveBeenCalled()
  const sending = save(report, signal)
  report.sections.todo = 'later edit'
  const saved = await sending
  expect(saved).toEqual(receipt)
  expect(post).toHaveBeenCalledWith('/records', { method: 'POST', signal, body: draft, operationId: expect.any(String) }, 201)
  expect(get).toHaveBeenCalledWith('/records/' + receipt.recordId + '/revisions', expect.objectContaining({ signal }), 200)
  saved.recordId = crypto.randomUUID()
  await expect(save({ ...report, sections: draft.sections }, signal)).resolves.toEqual(receipt)
  expect(post).toHaveBeenCalledTimes(1)
})

test('uncertain create keeps the operation ID, refusing edits and overlapping writes', async () => {
  const { save, report, signal, post, receipt } = fixture()
  post.mockRejectedValueOnce(new Error('lost receipt'))
  const first = save(report, signal)
  await expect(save(report, signal)).rejects.toThrow('SAVE_UNCONFIRMED')
  await expect(first).rejects.toThrow('SAVE_UNCONFIRMED')
  await expect(save({ ...report, body: 'changed' }, signal)).rejects.toThrow('SAVE_UNCONFIRMED')
  await expect(save({ ...report, sections: { todo: '待复核', observation: '蓝色' } }, signal)).resolves.toEqual(receipt)
  expect(post).toHaveBeenCalledTimes(2)
  expect(post.mock.calls[0]![1].operationId).toBe(post.mock.calls[1]![1].operationId)
})

test('verification rejects mismatched creation details, with read-only retries', async () => {
  const { save, report, signal, row, post, get, receipt } = fixture()
  const { snapshot } = row
  const changes = [
    { sourceRefs: [...snapshot.sourceRefs].reverse() }, { sourceRefs: snapshot.sourceRefs.slice(1) },
    { body: 'other' }, { sections: {} }, { execution: 'running' }, { kind: 'note' },
    { recordId: crypto.randomUUID() }, { runId: crypto.randomUUID() },
  ]
  for (const wrong of [{ ...row, action: 'edit' }, { ...row, revisionId: crypto.randomUUID() },
    ...changes.map(change => ({ ...row, snapshot: { ...snapshot, ...change } }))]) {
    get.mockResolvedValueOnce({ items: [wrong] })
    await expect(save(report, signal)).rejects.toThrow('SAVE_UNCONFIRMED')
  }
  await expect(save(report, signal)).resolves.toEqual(receipt)
  expect(post).toHaveBeenCalledTimes(1)
})

test('rejects invalid and changed scopes, without creating a record', async () => {
  const { catalog, scope, report, signal, save, post } = fixture()
  const ref = scope.sourceRefs[0]!
  const invalid: Partial<PreviewRequest>[] = [
    { context: 'other' }, { targetVersions: [{ recordId: crypto.randomUUID(), version: 1 }] },
    { sourceRefs: [] }, { sourceRefs: [ref, ref] },
    { sourceRefs: Array.from({ length: 5 }, (_, i) => ({ ...ref, locator: { kind: 'page', page: i + 1 } })) },
    { sourceRefs: [{ ...ref, locator: { kind: 'region', page: 1, x: 0, y: 0, w: 1, h: 1 } }] },
    { sourceRefs: [{ ...ref, locator: { kind: 'text', start: 0, end: 1 } }] },
  ]
  for (const patch of invalid) {
    await expect(createDesktopPhotoWriter(catalog, { ...scope, ...patch })(report, signal)).rejects.toThrow('INVALID_INPUT')
  }
  scope.sourceRefs.reverse()
  await expect(save(report, signal)).rejects.toThrow('INVALID_INPUT')
  await expect(createDesktopPhotoWriter({ createRecord: catalog.createRecord }, scope)(report, signal))
    .rejects.toThrow('SAVE_UNCONFIRMED')
  expect(post).not.toHaveBeenCalled()
})

test('invalid text or JSON over 64 KiB is editable before any dispatch', async () => {
  const { save, report, signal, receipt, post } = fixture()
  for (const invalid of [{ body: '  ', sections: {} }, { body: '\0' }, { sections: { todo: '\ud800' } },
    { body: '字'.repeat(21845) }]) {
    await expect(save({ ...report, ...invalid }, signal)).rejects.toThrow('INVALID_INPUT')
  }
  expect(post).not.toHaveBeenCalled()
  await expect(save(report, signal)).resolves.toEqual(receipt)
})

test('cancellation and session expiration cannot turn a history retry into a second create', async () => {
  const { save, report, signal, receipt, get, post } = fixture()
  const controller = new AbortController()
  controller.abort(new Error('stopped'))
  await expect(save(report, controller.signal)).rejects.toThrow('stopped')
  expect(post).not.toHaveBeenCalled()
  const duringRead = new AbortController()
  get.mockImplementationOnce(async () => { duringRead.abort(new Error('stopped')) })
  await expect(save(report, duringRead.signal)).rejects.toThrow('stopped')
  get.mockRejectedValueOnce(new SessionRequestError('STALE_SESSION'))
  await expect(save(report, signal)).rejects.toThrow('SESSION_EXPIRED')
  await expect(save(report, signal)).resolves.toEqual(receipt)
  expect(post).toHaveBeenCalledTimes(1)
})

test('a returned execution receipt is never confirmed or resubmitted', async () => {
  const { save, report, signal, receipt, post, get } = fixture()
  post.mockResolvedValueOnce({ ...receipt, runId: crypto.randomUUID() })
  await expect(save(report, signal)).rejects.toThrow('SAVE_UNCONFIRMED')
  await expect(save(report, signal)).rejects.toThrow('SAVE_UNCONFIRMED')
  expect(post).toHaveBeenCalledTimes(1)
  expect(get).not.toHaveBeenCalled()
})
