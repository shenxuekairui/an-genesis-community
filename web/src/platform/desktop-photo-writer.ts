import { Check, Equal } from '@sinclair/typebox/value'
import { isPreviewRequest, type PreviewRequest } from '../../../contracts/model-preview.ts'
import { createRecord, recordDetail, recordReceipt, type CreateRecord, type RecordReceipt } from '../../../contracts/records.ts'
import type { CatalogWorkspacePort } from '../features/catalog/types.ts'
import type { AiReport } from './photo-ai-types.ts'
import { SessionRequestError } from './request-error.ts'

type WriterCatalog = Pick<CatalogWorkspacePort, 'createRecord' | 'listRecordRevisions'>
type Attempt = { input: CreateRecord, receipt?: RecordReceipt }

function reviewedDraft(scope: PreviewRequest, report: AiReport): CreateRecord {
  const { body, sections } = report
  const input: CreateRecord = { kind: 'experiment', execution: 'draft', sourceRefs: scope.sourceRefs, body, sections }
  if (!Check(createRecord, input) || !sections || typeof body !== 'string') throw new Error('INVALID_INPUT')
  const text = [body, ...Object.values(sections)]
  if (text.some(s => typeof s !== 'string' || /[\0\p{Cs}]/u.test(s)) || !text.some(s => s.trim()) ||
      new TextEncoder().encode(JSON.stringify(input)).byteLength > 64 * 1024) throw new Error('INVALID_INPUT')
  return structuredClone(input)
}

// Bind once per reviewed job/group, with the catalog for the same login.
export function createDesktopPhotoWriter(catalog: WriterCatalog, request: PreviewRequest) {
  const scope = structuredClone(request)
  let busy = false
  let attempt: Attempt | undefined

  return async (report: AiReport, signal: AbortSignal): Promise<RecordReceipt> => {
    signal.throwIfAborted()
    if (busy || !catalog.createRecord || !catalog.listRecordRevisions) throw new Error('SAVE_UNCONFIRMED')
    if (!isPreviewRequest(scope) || scope.context !== '' || scope.targetVersions.length ||
        scope.sourceRefs.length > 4 || scope.sourceRefs.some(ref => ref.locator.kind !== 'page') ||
        !Equal(scope, request)) throw new Error('INVALID_INPUT')
    const input = reviewedDraft(scope, report)
    if (attempt && !Equal(attempt.input, input)) throw new Error('SAVE_UNCONFIRMED')
    const current: Attempt = attempt ??= { input }
    busy = true
    try {
      // catalogWrites retains the operation ID on ambiguous transport failures.
      // Once it returns, retry only verification, even if the caller cancelled.
      if (!('receipt' in current)) current.receipt = await catalog.createRecord(structuredClone(input), signal)
      signal.throwIfAborted()
      const saved = current.receipt
      if (!Check(recordReceipt, saved) || saved.version !== 1 || saved.runId) throw new Error('SAVE_UNCONFIRMED')
      const [first] = await catalog.listRecordRevisions(saved.recordId, signal)
      signal.throwIfAborted()
      const snapshot = first?.snapshot
      // catalogReads groups create under edit, retaining the original wire action.
      if (!first || !('rawAction' in first) || first.rawAction !== 'create' || first.version !== 1 ||
          first.revisionId !== saved.revisionId || !Check(recordDetail, snapshot) ||
          snapshot.revisionId !== saved.revisionId || snapshot.recordId !== saved.recordId || snapshot.version !== 1 ||
          snapshot.kind !== 'experiment' || snapshot.execution !== 'draft' || snapshot.runId ||
          snapshot.body !== input.body || !Equal(snapshot.sections, input.sections) ||
          !Equal(snapshot.sourceRefs, input.sourceRefs)) throw new Error('SAVE_UNCONFIRMED')
      return { ...saved }
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof SessionRequestError && error.kind === 'session') throw new Error('SESSION_EXPIRED')
      throw new Error('SAVE_UNCONFIRMED')
    } finally {
      busy = false
    }
  }
}
