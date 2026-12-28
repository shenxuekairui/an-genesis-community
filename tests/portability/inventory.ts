import { isDeepStrictEqual } from 'node:util'
import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../contracts/identity.ts'
import { sourceDetail } from '../../contracts/sources.ts'
import { recordDetail } from '../../contracts/records.ts'
import { isRestoreEvidence } from '../../contracts/restore-snapshot.ts'
import { recordBindings } from '../../contracts/record-bindings.ts'
import { rejectionBasis, undoRejection } from '../../contracts/review-rejections.ts'
import { parseEvidenceBytes, reconcileRestoreEvidence } from '../inspect/restore/index.ts'
import { reportHistory, validReports, matchReportEvidence } from './reports.ts'
import { validRejections } from './rejections.ts'
import { validAttributions } from './attributions.ts'
import { matchAttributionEvidence } from './attribution-evidence.ts'

// Independent checks on the K7 wire inventory. Domain replays still belong to the authorized host.
const closed = { additionalProperties: false }
const timestamp = T.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{6}Z$' })
const rows = T.Array(T.Unknown())
const extension = T.Optional(T.Array(T.Unknown(), { minItems: 1 }))
const nullableId = T.Union([id, T.Null()])
// K7 has no origin, task, candidate, copied values or authorization scope.
const decision = { authorId: id, operationId: id, committedAt: timestamp, reason: undoRejection.properties.reason }
const rejection = T.Object({
  rejectionId: id, basis: rejectionBasis, ...decision, reversal: T.Union([T.Object(decision, closed), T.Null()]),
}, closed)
const manifest = T.Object({
  sources: T.Object({
    heads: T.Array(T.Object({ sourceId: id, version: T.Integer({ minimum: 1, maximum: 2147483647 }),
      createdAt: timestamp }, closed)),
    versions: T.Array(T.Object({ authorId: id, detail: sourceDetail }, closed)),
    files: T.Array(T.Object({
      fileId: id, bytes: T.Integer({ minimum: 0, maximum: 512 * 1048576 }),
      sha256: T.String({ pattern: '^[a-f0-9]{64}$' }), verifiedAt: timestamp,
    }, closed), { maxItems: 49999 }),
  }, closed),
  records: T.Object({
    heads: T.Array(recordDetail),
    revisions: T.Array(T.Object({
      operationId: id, authorId: id, createdAt: timestamp, reason: T.Union([T.String(), T.Null()]),
      undoes: nullableId, restores: nullableId, action: T.String(), snapshot: recordDetail,
      evidence: recordDetail.properties.sourceRefs, bindings: T.Optional(recordBindings),
    }, closed)),
  }, closed),
  folders: rows, workflows: rows, fields: extension, templates: extension, batches: extension,
  reports: T.Optional(T.Array(reportHistory, { minItems: 1 })),
  rejections: T.Optional(T.Array(rejection, { minItems: 1 })),
  sampleEvents: extension, runSamples: extension, measurements: extension, analysisEvents: extension,
  trash: T.Optional(rows),
}, closed)
export type Inventory = Static<typeof manifest>

export class CheckFailure extends Error {}
export function requireCheck(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new CheckFailure(reason)
}

export function parseInventory(bytes: Buffer) {
  let data: unknown
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
    // Exact re-encoding rejects duplicate keys even if the values are identical.
    requireCheck(bytes.equals(Buffer.from(JSON.stringify(data))), 'MANIFEST')
  } catch { throw new CheckFailure('MANIFEST') }
  requireCheck(Check(manifest, data), 'INVENTORY')
  return data
}

// A record command may group several revisions. A report edition, rejection
// or reversal must have its own operation, distinct from every other group.
function historyOperations(data: Inventory) {
  const operations = new Set(data.records.revisions.map(r => r.operationId))
  function reserve(row: unknown) {
    if (!row || typeof row !== 'object') return
    if ('operationId' in row && typeof row.operationId === 'string') operations.add(row.operationId)
    if ('undoOperationId' in row && typeof row.undoOperationId === 'string') operations.add(row.undoOperationId)
  }
  for (const rows of [data.fields, data.templates, data.workflows, data.measurements, data.analysisEvents,
    data.runSamples, data.sampleEvents]) {
    for (const row of rows ?? []) reserve(row)
  }
  for (const batch of data.batches ?? []) {
    if (batch && typeof batch === 'object' && 'groups' in batch && Array.isArray(batch.groups)) batch.groups.forEach(reserve)
  }
  return operations
}

export function inspectInventory(data: Inventory) {
  const { sources, records } = data
  const files = new Map(sources.files.map(f => [f.fileId, f]))
  requireCheck(files.size === sources.files.length, 'DUPLICATE_FILE')
  const owners = new Map<string, string>()
  const slots = new Map<string, string>()
  const history = new Map(sources.versions.map(({ detail: d }) => [d.sourceId + '/' + d.version, d]))
  const heads = new Map(sources.heads.map(head => [head.sourceId, head.version]))
  requireCheck(history.size === sources.versions.length && heads.size === sources.heads.length, 'SOURCE_HISTORY')
  requireCheck(validAttributions(data), 'SOURCE_ATTRIBUTION')
  const operations = data.rejections || data.reports ? historyOperations(data) : new Set<string>()
  if (data.rejections) requireCheck(validRejections(data, history, operations), 'REJECTION_HISTORY')
  let external = 0
  for (const [sourceId, current] of heads) {
    requireCheck(current <= history.size, 'SOURCE_HISTORY')
    let previous = new Set<string>()
    for (let v = 1; v <= current; v++) {
      const detail = history.get(sourceId + '/' + v)
      requireCheck(detail && !detail.duplicates && detail.parentVersion === (v === 1 ? null : v - 1), 'SOURCE_HISTORY')
      history.delete(sourceId + '/' + v)
      const src = detail.source
      if (src.kind !== 'managed') {
        requireCheck(!detail.files.length, 'UNEXPECTED_SLOT')
        if (src.kind === 'external') {
          requireCheck(src.locator.trim(), 'EXTERNAL_REFERENCE')
          external++
        }
        previous.clear()
        continue
      }
      const index = new Map(detail.files.map(slot => [slot.localFileId, slot]))
      requireCheck(index.size === src.files.length && index.size === detail.files.length, 'FILE_SLOTS')
      const currentFiles = new Set<string>()
      let retained = 0
      for (const file of src.files) {
        const slot = index.get(file.localFileId)
        requireCheck(slot?.state === 'verified' && index.delete(file.localFileId), 'FILE_SLOTS')
        const pin = files.get(slot.fileId)
        requireCheck(pin && pin.bytes === file.bytes && pin.sha256 === file.sha256, 'FILE_PIN')
        const key = sourceId + '/' + file.localFileId
        const identity = JSON.stringify([key, file.name, file.mediaType, file.relativePath, file.capturedAt])
        if (owners.has(slot.fileId)) {
          requireCheck(owners.get(slot.fileId) === identity && previous.has(slot.fileId), 'FILE_OWNER')
          retained++
        }
        requireCheck(!slots.has(key) || slots.get(key) === slot.fileId, 'FILE_OWNER')
        slots.set(key, slot.fileId)
        owners.set(slot.fileId, identity)
        currentFiles.add(slot.fileId)
      }
      requireCheck(!retained || (retained === previous.size && retained === src.files.length), 'FILE_OWNER')
      previous = currentFiles
    }
  }
  requireCheck(!history.size, 'SOURCE_HISTORY')
  requireCheck(owners.size === files.size, 'ORPHAN_FILE')

  const latest = new Map<string, Static<typeof recordDetail>>()
  const revisions = new Map<string, string>()
  for (const { snapshot, evidence, undoes, restores } of records.revisions) {
    const { recordId, revisionId } = snapshot
    requireCheck(!revisions.has(revisionId) && snapshot.version === (latest.get(recordId)?.version ?? 0) + 1,
      'RECORD_HISTORY')
    for (const previous of [undoes, restores]) {
      if (previous) requireCheck(revisions.get(previous) === recordId, 'RECORD_HISTORY')
    }
    for (const ref of [...snapshot.sourceRefs, ...evidence, ...snapshot.events.flatMap(e => e.sourceRefs ?? [])]) {
      requireCheck((heads.get(ref.sourceId) ?? 0) >= ref.version, 'SOURCE_REFERENCE')
    }
    revisions.set(revisionId, recordId)
    latest.set(recordId, snapshot)
  }
  for (const head of records.heads) {
    requireCheck(isDeepStrictEqual(latest.get(head.recordId), head), 'RECORD_HEAD')
    latest.delete(head.recordId)
  }
  requireCheck(!latest.size, 'RECORD_HEAD')
  if (data.reports) requireCheck(validReports(data, operations), 'REPORT_HISTORY')
  return external
}

function fingerprints(files: readonly { bytes: number, sha256: string }[]) {
  return files.map(f => f.bytes + '/' + f.sha256).sort()
}

// A13 verifies before/after aliases, content, versions, relationships and external flags.
// Independently match the physical multiset and counts against this backup without revealing the aliases.
export function matchRestoreEvidence(data: Inventory, external: number, bytes: Uint8Array) {
  const result = parseEvidenceBytes(bytes)
  requireCheck(result.ok && isRestoreEvidence(result.value) && reconcileRestoreEvidence(result.value).ok, 'RESTORE_EVIDENCE')
  const { before } = result.value
  requireCheck(matchAttributionEvidence(data, before), 'EVIDENCE_MISMATCH')
  requireCheck(matchReportEvidence(data.reports ?? [], before), 'EVIDENCE_MISMATCH')
  requireCheck(before.counts.external === external &&
    isDeepStrictEqual(fingerprints(data.sources.files), fingerprints(before.files)), 'EVIDENCE_MISMATCH')
  for (const kind of ['source', 'record'] as const) {
    const observed = before.objects.filter(row => row.kind === kind).map(row => row.current).sort()
    const expected = (kind === 'source' ? data.sources.heads : data.records.heads).map(row => row.version).sort()
    requireCheck(isDeepStrictEqual(observed, expected), 'EVIDENCE_MISMATCH')
  }
}
