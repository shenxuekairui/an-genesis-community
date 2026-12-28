import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { id } from '../../../contracts/identity.ts'
import { verifyRestoreIndexes } from './restore-indexes.ts'
import { batchHistory, remapBatches } from '../batches/history.ts'
import { readBackupBatches } from '../batches/ledger.ts'
import { validateBatchHistory } from '../batches/validate-history.ts'
import { validateBindings } from '../fields/bindings.ts'
import { hasReportHistory } from '../records/report-dependencies.ts'
import { hasRejections } from '../records/rejection-dependencies.ts'
import { backupRejection, readBackupRejections, remapRejections } from './restore-rejections.ts'
import { readBackupSources } from './backup-sources.ts'
import { readBackupFields, remapFields } from './restore-fields.ts'
import { readBackupTemplates, remapTemplates } from './restore-templates.ts'
import { readBackupAnalyses, remapAnalyses } from './restore-analyses.ts'
import { readBackupMeasurements, remapMeasurements } from './restore-measurements.ts'
import { readBackupUses, remapUses } from './restore-run-samples.ts'
import { readBackupSamples, remapSamples } from './restore-samples.ts'
import { readBackupFolders, remapFolders } from './restore-folders.ts'
import { planRestoreIds } from './restore-ids.ts'
import { readBackupRecords, remapRecords } from './restore-records.ts'
import { backupReport, readBackupReports, remapReports } from './restore-reports.ts'
import { remapSources } from './restore-sources.ts'
import { readBackupWorkflows, remapWorkflows } from './restore-workflows.ts'
import { remapTrash, type BackupTrash } from './trash-archive.ts'

// Call inside the account lock and business role. Capture no session,
// operations payload, queue entry, cached download, or runtime preference.
export async function readInventory(db: PoolClient, root: string, signal: AbortSignal) {
  signal.throwIfAborted()
  await verifyRestoreIndexes(db)
  const sources = await readBackupSources(db, root, signal)
  signal.throwIfAborted()
  const records = await readBackupRecords(db)
  signal.throwIfAborted()
  const folders = await readBackupFolders(db)
  const workflows = await readBackupWorkflows(db)
  const fields = await readBackupFields(db)
  const templates = await readBackupTemplates(db)
  const sampleEvents = await readBackupSamples(db)
  const runSamples = await readBackupUses(db)
  const analysisEvents = await readBackupAnalyses(db)
  const measurements = await readBackupMeasurements(db)
  const batches = await readBackupBatches(db, signal)
  signal.throwIfAborted()
  const reports = await hasReportHistory(db) ? await readBackupReports(db) : []
  const rejections = await hasRejections(db) ? await readBackupRejections(db) : []
  signal.throwIfAborted()
  // Restore recreates per-host handles. Keep only logical membership.
  const { rows: trash } = await db.query<BackupTrash>(`SELECT kind, object_id AS "objectId", version,
    to_char(deleted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "deletedAt"
    FROM trash_entries WHERE space_id=current_space() ORDER BY kind, object_id`)
  signal.throwIfAborted()
  return { sources, records, folders, workflows, ...(fields.length ? { fields } : {}),
    ...(batches.length ? { batches } : {}),
    ...(reports.length ? { reports } : {}),
    ...(rejections.length ? { rejections } : {}),
    ...(analysisEvents.length ? { analysisEvents } : {}),
    ...(measurements.length ? { measurements } : {}),
    ...(runSamples.length ? { runSamples } : {}),
    ...(sampleEvents.length ? { sampleEvents } : {}),
    ...(templates.length ? { templates } : {}), ...(trash.length ? { trash } : {}) }
}

export type Inventory = Awaited<ReturnType<typeof readInventory>>
type Verified = ReadonlyMap<string, { bytes: number, sha256: string }>
const closed = { additionalProperties: false }
const timestamp = T.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{6}Z$' })
const entries = T.Array(T.Unknown())
// Domain validators below check the nested snapshots. Keep this envelope
// closed as well, so e.g. auth or operation data cannot hitch a ride.
const envelope = T.Object({
  sources: T.Object({
    heads: T.Array(T.Object({ sourceId: id, version: T.Integer({ minimum: 1, maximum: 2147483647 }),
      createdAt: timestamp }, closed)),
    versions: T.Array(T.Object({ authorId: id, detail: T.Unknown() }, closed)),
    files: T.Array(T.Object({ fileId: id, verifiedAt: timestamp,
      bytes: T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
      sha256: T.String({ pattern: '^[0-9a-f]{64}$' }) }, closed)),
  }, closed),
  records: T.Object({ heads: entries, revisions: entries }, closed),
  batches: T.Optional(T.Array(batchHistory, { minItems: 1 })),
  reports: T.Optional(T.Array(backupReport, { minItems: 1 })),
  rejections: T.Optional(T.Array(backupRejection, { minItems: 1 })),
  folders: entries, workflows: entries, trash: T.Optional(entries),
  fields: T.Optional(T.Array(T.Unknown(), { minItems: 1 })),
  templates: T.Optional(T.Array(T.Unknown(), { minItems: 1 })),
  analysisEvents: T.Optional(T.Array(T.Unknown(), { minItems: 1 })),
  measurements: T.Optional(T.Array(T.Unknown(), { minItems: 1 })),
  runSamples: T.Optional(T.Array(T.Unknown(), { minItems: 1 })),
  sampleEvents: T.Optional(T.Array(T.Unknown(), { minItems: 1 })),
}, closed)

function invalid(): never { throw new Error('INVALID_RECOVERY_INVENTORY') }

function checkTime(time: string) {
  if (!Check(timestamp, time) || time.startsWith('0000-')) invalid()
  const ms = time.slice(0, 23) + 'Z'
  if (new Date(ms).toISOString() !== ms) invalid()
}

function allocate({ sources, records, workflows, folders, fields = [], templates = [], sampleEvents = [], runSamples = [],
  measurements = [], analysisEvents = [], batches = [], reports = [], rejections = [] }: Inventory) {
  const authors = new Set(sources.versions.map(row => row.authorId))
  const operations = new Set<string>()
  const steps = new Set<string>()
  const flows = new Set<string>()
  for (const row of records.revisions) {
    authors.add(row.authorId)
    operations.add(row.operationId)
    checkTime(row.createdAt)
  }
  for (const row of workflows) {
    authors.add(row.authorId)
    if (operations.has(row.operationId)) invalid()
    operations.add(row.operationId)
    flows.add(row.snapshot.workflowId)
    for (const step of row.snapshot.steps) steps.add(step.id)
  }
  const fieldIds = new Set<string>()
  const fieldVersionIds: string[] = []
  for (const row of fields) {
    checkTime(row.committedAt)
    authors.add(row.authorId)
    if (operations.has(row.operationId)) invalid()
    operations.add(row.operationId)
    fieldIds.add(row.snapshot.fieldId)
    fieldVersionIds.push(row.snapshot.fieldVersionId)
  }
  if (fieldVersionIds.some(id => fieldIds.has(id))) invalid()
  const templateIds = new Set<string>()
  for (const row of templates) {
    checkTime(row.committedAt)
    authors.add(row.authorId)
    if (operations.has(row.operationId)) invalid()
    operations.add(row.operationId)
    templateIds.add(row.snapshot.templateId)
  }
  const decisions = rejections.flatMap(row => row.reversal ? [row, row.reversal] : [row])
  for (const row of [...runSamples, ...measurements, ...analysisEvents, ...reports.flatMap(r => r.revisions), ...decisions]) {
    checkTime(row.committedAt)
    authors.add(row.authorId)
    if (operations.has(row.operationId)) invalid()
    operations.add(row.operationId)
  }
  const samples = new Set<string>()
  for (const row of sampleEvents) {
    checkTime(row.committedAt)
    authors.add(row.authorId)
    if (operations.has(row.operationId)) invalid()
    operations.add(row.operationId)
    for (const out of row.snapshot.outputs) samples.add(out.sampleId)
  }
  const identities: Parameters<typeof planRestoreIds>[0][number][] = []
  for (const id of authors) identities.push({ kind: 'actor', id })
  for (const { sourceId: id } of sources.heads) identities.push({ kind: 'source', id })
  for (const { fileId: id } of sources.files) identities.push({ kind: 'file', id })
  const eventIds: string[] = sampleEvents.map(row => row.snapshot.eventId)
  for (const row of rejections) eventIds.push(row.rejectionId)
  for (const row of runSamples) eventIds.push(row.snapshot.eventId)
  for (const id of new Set(analysisEvents.map(row => row.snapshot.analysisId))) identities.push({ kind: 'analysis', id })
  for (const row of measurements) identities.push({ kind: 'measurement', id: row.snapshot.measurementId })
  for (const id of samples) identities.push({ kind: 'sample', id })
  for (const head of records.heads) {
    identities.push({ kind: 'record', id: head.recordId })
    if (head.runId) identities.push({ kind: 'run', id: head.runId })
    for (const event of head.events) eventIds.push(event.id)
  }
  for (const row of records.revisions) identities.push({ kind: 'revision', id: row.snapshot.revisionId })
  for (const { id } of folders) identities.push({ kind: 'folder', id })
  for (const id of flows) identities.push({ kind: 'workflow', id })
  for (const id of fieldIds) identities.push({ kind: 'field', id })
  for (const id of templateIds) identities.push({ kind: 'template', id })
  for (const row of reports) identities.push({ kind: 'report', id: row.reportId })
  const batchKeys = batches.map(({ batchId, groups }) => {
    const rowIds: string[] = []
    for (const group of groups) {
      if (operations.has(group.operationId)) invalid()
      operations.add(group.operationId)
      if (group.undoOperationId !== undefined) {
        if (operations.has(group.undoOperationId)) invalid()
        operations.add(group.undoOperationId)
      }
      for (const row of group.rows) rowIds.push(row.rowId)
    }
    return { batchId, rowIds }
  })
  return planRestoreIds(identities, undefined, {
    eventIds, operationIds: [...operations], stepIds: [...steps], fieldVersionIds, batches: batchKeys,
  })
}

// Keep the exact validated snapshot in-process. A cloned or reconstructed
// object cannot be passed off as a successful preflight. This is separate
// from account authorization and expiry checks in the job host.
// A backup cannot introduce a hidden running experiment or hide a live
// dependency that an online move would refuse. Historical pins stay intact.
function validateMembership({ records, workflows, sources, trash, fields = [], templates = [] }: Inventory) {
  const definitions = new Map(fields.map(({ snapshot }) => [snapshot.fieldVersionId, snapshot]))
  const layouts = new Map(templates.map(({ snapshot }) => [snapshot.templateId + '/' + snapshot.version, snapshot]))
  const versions = new Map(records.heads.map(head => [head.recordId, head.version]))
  for (const { snapshot, bindings } of records.revisions) {
    if (!bindings) continue
    const pin = bindings.template
    validateBindings(bindings, snapshot, definitions, pin && layouts.get(pin.templateId + '/' + pin.version), versions)
  }
  if (!trash?.length) return
  const hidden = new Set(trash.map(row => row.kind + '/' + row.objectId))
  const pinned = new Set<string>()
  const latest = new Map(workflows.map(({ snapshot }) => [snapshot.workflowId, snapshot]))
  for (const flow of latest.values()) {
    for (const step of flow.steps) for (const pin of step.recordRefs) {
      if (hidden.has('record/' + pin.recordId)) invalid()
      pinned.add(pin.recordId + '/' + pin.version)
    }
  }
  const hiddenSource = (ref: { sourceId: string }) => hidden.has('source/' + ref.sourceId)
  for (const { detail } of sources.versions) {
    const parent = detail.source.kind === 'text' && detail.source.derivedFrom
    if (parent && !hiddenSource(detail) && hiddenSource(parent)) invalid()
  }
  const heads = new Set<string>()
  for (const r of records.heads) {
    heads.add(r.revisionId)
    if (r.execution === 'running' && hidden.has('record/' + r.recordId)) invalid()
    for (const id of [...r.relatedIds, ...r.mergedIds, r.mergedInto]) {
      if (id && hidden.has('record/' + id)) invalid()
    }
  }
  for (const { snapshot: r, evidence } of records.revisions) {
    const live = pinned.has(r.recordId + '/' + r.version)
    if (live && evidence.some(hiddenSource)) invalid()
    if (!live && !heads.has(r.revisionId)) continue
    if (r.sourceRefs.some(hiddenSource) || r.events.some(event => event.sourceRefs?.some(hiddenSource))) invalid()
  }
}

const approved = new WeakSet<object>()
function freeze(value: unknown) {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return
  for (const field of Object.values(value)) freeze(field)
  Object.freeze(value)
}

export function approvedInventory(prepared: ReturnType<typeof prepareInventory>) {
  if (!approved.has(prepared)) invalid()
  return prepared.mapped
}

// Metadata is untrusted, including declared sizes, hashes and every nested
// reference. The verifier supplies measurements of the staged byte streams.
export function prepareInventory(input: Inventory, verified: Verified) {
  try {
    if (!Check(envelope, input)) invalid()
    const { sources, records, folders, workflows } = input
    validateBatchHistory(input.batches ?? [], input)
    const plan = allocate(input)
    const versions = new Map<string, number>()
    const authors = new Map<string, string>()
    for (const head of sources.heads) {
      checkTime(head.createdAt)
      versions.set(head.sourceId, head.version)
    }
    for (const { authorId, detail } of sources.versions) {
      if (Object.hasOwn(detail, 'duplicates')) invalid()
      checkTime(detail.createdAt)
      authors.set(plan.remap('source', detail.sourceId) + '/' + detail.version, plan.remap('actor', authorId))
    }
    const files = sources.files.map(({ fileId, bytes, sha256, verifiedAt }) => {
      checkTime(verifiedAt)
      const measured = verified.get(fileId)
      if (!measured || measured.bytes !== bytes || measured.sha256 !== sha256) invalid()
      return { fileId: plan.remap('file', fileId), bytes, sha256, verifiedAt }
    })
    const history = sources.versions.map(row => row.detail)
    const remapped = remapSources(plan, versions, history, verified)
    const trash = Object.hasOwn(input, 'trash')
      ? remapTrash(input.trash, { records: records.heads, sources: sources.heads }, plan) : []
    const fields = input.fields && remapFields(plan, input.fields)
    const mapped: Inventory = {
      ...(input.batches ? { batches: remapBatches(plan, input.batches) } : {}),
      ...(fields ? { fields } : {}),
      ...(input.templates ? { templates: remapTemplates(plan, input.templates, fields ?? []) } : {}),
      ...(input.analysisEvents ? { analysisEvents: remapAnalyses(plan, input.analysisEvents, records.revisions,
        input.measurements ?? []) } : {}),
      ...(input.measurements ? { measurements: remapMeasurements(plan, input.measurements, records.revisions,
        input.sampleEvents ?? [], input.runSamples ?? []) } : {}),
      ...(input.runSamples ? { runSamples: remapUses(plan, input.runSamples, records.revisions, input.sampleEvents ?? []) } : {}),
      ...(input.sampleEvents ? { sampleEvents: remapSamples(plan, input.sampleEvents) } : {}),
      ...(trash.length ? { trash } : {}),
      sources: {
        heads: sources.heads.map(h => ({ ...h, sourceId: plan.remap('source', h.sourceId) })),
        versions: remapped.sources.map(detail => ({
          detail, authorId: authors.get(detail.sourceId + '/' + detail.version) ?? invalid(),
        })),
        files,
      },
      records: remapRecords(plan, records.heads, records.revisions, history),
      folders: remapFolders(plan, folders),
      workflows: remapWorkflows(plan, workflows, records.heads),
      ...(input.reports ? { reports: remapReports(plan, input.reports, input, id => plan.remap('report', id)) } : {}),
      ...(input.rejections ? { rejections: remapRejections(plan, input.rejections, input) } : {}),
    }
    validateBatchHistory(mapped.batches ?? [], mapped)
    validateMembership(mapped)
    const prepared = { plan, mapped, external: remapped.external }
    freeze(prepared)
    approved.add(prepared)
    return prepared
  } catch { invalid() }
}
