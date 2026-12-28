import { createHash, randomUUID } from 'node:crypto'
import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { HandoffInput } from '../../../../contracts/handoff-input.ts'
import { id } from '../../../../contracts/identity.ts'
import { exportableMethod } from '../../../../contracts/workflow-method.ts'
import { renderHandoffDocuments } from '../../../../modules/render/handoff/documents.ts'
import { renderHandoff } from '../../../../modules/render/handoff/index.ts'
import { Failure } from '../../identity/service.ts'
import { invalid, stale, type Access } from '../../records/store.ts'
import { read } from '../../workflows/store.ts'
import {
  attachmentConfirmation, confirmHandoffAttachments, previewHandoffAttachments, type AttachmentRef,
} from './attachments.ts'
import { buildHandoffArchive, HandoffAttachmentError } from './index.ts'
import { fieldChoices } from './field-proof.ts'
import { readHandoffScope, type HandoffSelection } from './scope.ts'

import {
  handoffTarget, handoffBuildRequest, handoffPreviewRequest, type HandoffBuildRequest, type HandoffPreviewRequest,
} from '../../../../contracts/handoff-export.ts'
export {
  handoffTarget, handoffBuildRequest, handoffPreviewRequest, type HandoffBuildRequest, type HandoffPreviewRequest,
} from '../../../../contracts/handoff-export.ts'

const closed = { additionalProperties: false }
const sealSchema = T.Object({
  snapshotId: id, generatedAt: T.String(), attachmentToken: attachmentConfirmation.properties.preview,
}, closed)
export type HandoffSeal = Static<typeof sealSchema>

// All three entry points run inside authorized() after enterBusiness().
// Choices use the full version's codes. This owner-only menu is never used
// as the source of the export or serialized alongside the cropped preview.
export async function readHandoffChoices(ctx: Access, target: Static<typeof handoffTarget>, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (!Check(handoffTarget, target)) throw invalid()
  const { workflowId, version } = target
  const scope = await readHandoffScope(ctx, { workflowId, version, excludeRefs: [] })
  const { projection } = scope
  signal?.throwIfAborted()
  const fields = await fieldChoices(ctx, scope)
  signal?.throwIfAborted()
  // The projection intentionally has no method unless the user opted in.
  // Inspect the same authorized revision for its available version only.
  const method = (await read(ctx.db, workflowId, version)).method?.snapshot
  signal?.throwIfAborted()
  const { process, sources } = projection
  const ref = ({ code, version }: { code: string, version: number }) => ({ code, version })
  return {
    workflow: { code: process.code, version, asOf: process.asOf },
    ...(fields.length && { fields }),
    methodVersion: exportableMethod(method) ? method.version : null,
    steps: process.steps.map(({ records, state }, i) => ({ order: i + 1, state, records })),
    records: process.records.map(({ code, version, kind, evidence, events }) => ({
      code, version, kind, sources: evidence.map(ref),
      events: events.map((event, i) => ({ order: i + 1, kind: event.kind, sources: event.evidence.map(ref) })),
    })),
    discussions: process.records.filter(row => row.kind === 'discussion').map(row => row.code),
    sources: sources.map(row => ({ ...ref(row), kind: row.kind, files: row.kind === 'managed' ? row.files.length : 0 })),
  }
}

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

// Keep "default private" distinct from a manual exclusion list, even when
// both produce the same visible scope. Ignore object key and checkbox order.
function intent(selection: HandoffSelection, selected: AttachmentRef[]) {
  const { workflowId, version, steps, excludeRefs, excludeEvents, excludeSources, methodVersion } = selection
  return [
    workflowId, version, steps?.slice().sort(), excludeRefs?.slice().sort(),
    excludeEvents?.map(e => e.record + '/' + e.order).sort(),
    excludeSources?.map(s => s.code + '/' + s.version).sort(), methodVersion,
    selected.map(s => s.selectionCode + '/' + s.version + '/' + s.slot).sort(),
    ...(selection.fields ? [selection.fields.map(f => [f.record, f.version, f.slot, f.quantity].join('/')).sort()] : []),
  ]
}

function prepare(input: HandoffInput, request: HandoffPreviewRequest, seal: HandoffSeal) {
  const { snapshotId, generatedAt, attachmentToken } = seal
  const documents = renderHandoffDocuments(input)
  const { workflowJson, manifestDraft } = renderHandoff(input)
  const content = { ...documents, 'workflow.json': workflowJson }
  const pins = Object.entries(content).map(([path, text]) => ({ path, bytes: Buffer.byteLength(text), sha256: digest(text) }))
  const missing: { code: string, version: number, slot: number }[] = []
  // Account for actual UTF-8 bytes, not JS character counts. The final ZIP
  // writer enforces the tighter limit including its manifest and headers.
  let bytes = pins.reduce((sum, p) => sum + p.bytes, 0)
  for (const row of manifestDraft.entries) {
    if (!('slot' in row)) continue
    if (row.status === 'included') bytes += row.bytes
    if (row.status === 'missing') missing.push({ code: row.code, version: row.version, slot: row.slot })
  }
  if (!Number.isSafeInteger(bytes) || bytes >= 64 * 1024 * 1024) throw new Failure(413, 'FILE_TOO_LARGE')
  const token = digest(JSON.stringify(['handoff-v1', snapshotId, generatedAt, attachmentToken,
    intent(request.selection, request.selected ?? []), pins, manifestDraft]))
  return { documents, bytes, missing, token }
}

export async function previewHandoffSelection(ctx: Access, request: HandoffPreviewRequest, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (!Check(handoffPreviewRequest, request)) throw invalid()
  const choice = structuredClone(request)
  const { preview, input } = await previewHandoffAttachments(ctx, choice.selection, choice.selected ?? [], signal)
  signal?.throwIfAborted()
  const snapshotId = randomUUID(), generatedAt = new Date().toISOString()
  if (Date.parse(generatedAt) < Date.parse(input.process.asOf)) throw stale()
  const seal = { snapshotId, generatedAt, attachmentToken: preview.token }
  const { bytes, token, documents } = prepare(input, choice, seal)
  const { records, steps, distinctRunCount } = input.process
  const discussions = records.filter(row => row.kind === 'discussion').map(row => row.code)
  const counts = {
    records: records.length, steps: steps.length, distinctRuns: distinctRunCount,
    events: records.reduce((sum, row) => sum + row.events.length, 0),
    sources: input.sources.length, measurements: input.measurements.length,
    analysisVersions: input.analyses.length, discussions: discussions.length,
  }
  const { external, missing, included } = preview.totals
  const privateWarnings = ['请核对正文和摘录中的私人信息。识别出的路径和内部标识按字段隐藏，清单不列原件文件名、目录或外部位置。']
  if (input.fields) privateWarnings.push('勾选的字段可包含状态、依据和已核实的判断。附带量值需单独选择。')
  if (discussions.length) privateWarnings.push('包内包含讨论记录 ' + discussions.join('、') + '，请核对参与者和内容。')
  if (included) privateWarnings.push('所选原件将整件附带，文件内容及元数据仍可能含有私人信息。')
  if (external) privateWarnings.push('外部位置仅列为引用，未附外部文件。')
  if (missing) privateWarnings.push('存在缺失原件。可补取后重新预览，或明确确认生成缺件包。')
  signal?.throwIfAborted()
  return {
    snapshotId, generatedAt, preview: { ...preview, token }, counts, external, missing, privateWarnings,
    // Only display the already cropped documents whose bytes were sealed.
    // The default metadata preview, confirmation and cache carry no text.
    ...(choice.includeDocuments && { documents }),
    ...(input.fields && { fields: input.fields }),
    methodVersion: input.method?.version ?? null, bytes, byteScope: 'content' as const,
    // Persist privately with the scoped preview only. No JSON member grants
    // file access; never accept this metadata from an HTTP request.
    seal: (): HandoffSeal => ({ ...seal }),
  }
}

// Confirm and render under the same owner lock. No mutable reader or private
// bindings escape to a background job. Only the finished ZIP is publishable.
export async function buildSelectedHandoff(ctx: Access, request: HandoffBuildRequest,
  issued: HandoffSeal, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (!Check(handoffBuildRequest, request)) throw invalid()
  if (!Check(sealSchema, issued)) throw stale()
  const command = structuredClone(request), seal = { ...issued }
  const { snapshotId, generatedAt, attachmentToken } = seal
  const ready = await confirmHandoffAttachments(ctx, command.selection,
    { selected: command.selected, preview: attachmentToken, confirmed: true }, signal)
  signal?.throwIfAborted()
  const { documents, missing, token } = prepare(ready.input, command, seal)
  if (token !== command.preview) throw stale()
  if (missing.length && !command.allowMissing) throw new Failure(409, 'ATTACHMENT_MISSING', { missing })
  try {
    const archive = await buildHandoffArchive({ ...ready, documents, snapshotId, generatedAt, ...(signal && { signal }) })
    signal?.throwIfAborted()
    return { ...archive, snapshotId, generatedAt, bytes: archive.zip.length, sha256: digest(archive.zip),
      missing: missing.length, lineage: ready.lineage }
  } catch (error) {
    signal?.throwIfAborted()
    // Even allowMissing only covers the previously reviewed list. Never
    // silently demote a newly lost original or return a partial archive.
    if (error instanceof HandoffAttachmentError) throw new Failure(409, 'ATTACHMENT_MISSING', { missing: [error.ref] })
    if (error instanceof RangeError && error.message === 'HANDOFF_TOO_LARGE') throw new Failure(413, 'FILE_TOO_LARGE')
    throw error
  }
}
