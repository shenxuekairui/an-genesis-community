import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import { isFieldVersion } from '../../../../contracts/field-definition.ts'
import { matchesFieldValue } from '../../../../contracts/field-value.ts'
import { fieldReferences, fieldUnits, type HandoffField } from '../../../../contracts/handoff-fields.ts'
export type { HandoffField } from '../../../../contracts/handoff-fields.ts'
import { id } from '../../../../contracts/identity.ts'
import type { ProcessRecord } from '../../../../contracts/process.ts'
import { bindingDetail, isRecordBindings, type BindingDetail } from '../../../../contracts/record-bindings.ts'
import { recordDetail, recordReceipt, sourceRef, type RecordDetail, type RecordReceipt, type SourceRef } from '../../../../contracts/records.ts'
import { upholdInput } from '../../../../contracts/review-uphold.ts'

// Server-only data from review/uphold.ts. Join the parent operation to its
// exact child edit under the account lock. K7 does not restore operations:
// a binding or a plausible reason alone must never imply a review.
export type FieldReviewProof = {
  route: 'POST /api/v1/review/dispute' | 'POST /api/v1/review/uphold'
  payload: { target: RecordReceipt, fieldVersionId: string, evidence: SourceRef[], reasonHash: string }
  result: { record: RecordReceipt, childOperationId: string }
  before: BindingDetail
  edit: { action: 'edit', operationId: string, reason: string | null, fields: BindingDetail }
  undo?: { action: 'undo' | 'compensate', undoes: string, record: RecordReceipt }
}

export type FieldEvidenceInput = {
  // The post-cut record pin and retained.revision, never the choices menu.
  pin: RecordReceipt & { code: string }
  retained: RecordReceipt & Pick<RecordDetail, 'kind' | 'sourceRefs'>
  // bindingDetails(db, originalPinnedRevision) before the source cut.
  fields: BindingDetail
  // Only the matching process record's own evidence, in order, plus the
  // package resolver from scope.bindings(). No event or other-record grants.
  projected: Pick<ProcessRecord, 'code' | 'kind' | 'version' | 'evidence'>
  sources: readonly { sourceId: string, version: number, code: string }[]
  review?: FieldReviewProof
  // A server-approved opt-in for this exact revision, not a request flag.
  includeQuantity?: string
}

type Judgment = NonNullable<HandoffField['judgment']>
export type FieldPicker = (slot: number, field: HandoffField, eligible: boolean) => 'omit' | 'status' | 'quantity'

// Literal allowlists: units, references, labels and timepoints are all free
// text at rest. Never interpret a private name as a public unit or metric.
const units = new Set<string>(fieldUnits)
const references = new Set<string>(fieldReferences)
function invalid(): never { throw new Error('INVALID_HANDOFF_FIELD_EVIDENCE') }

function at(binding: BindingDetail, record: RecordReceipt) {
  return binding.recordId === record.recordId && binding.revisionId === record.revisionId &&
    binding.version === record.version
}

function validate(detail: BindingDetail, pin: RecordReceipt) {
  if (!Check(bindingDetail, detail) || !at(detail, pin)) invalid()
  const { bindings, definitions } = detail
  const slots = bindings?.fields ?? []
  if ((bindings && !isRecordBindings(bindings)) || definitions.length !== slots.length) invalid()
  const seen = new Set<string>()
  for (const [i, { entry, fieldVersionId }] of slots.entries()) {
    const def = definitions[i]
    if (!isFieldVersion(def) || def.fieldVersionId !== fieldVersionId || seen.has(def.fieldId) ||
        (entry && (!matchesFieldValue(def, entry) || entry.measurementId ||
          (entry.runId && entry.runId !== pin.runId)))) invalid()
    seen.add(def.fieldId)
  }
  return slots
}

// Match the locator printed by projectProcess too. Equal source/version
// alone does not distinguish the two excerpts of one page or text.
function location({ locator }: SourceRef) {
  if (!locator) return
  if (locator.kind === 'text') return '码点 [' + locator.start + ', ' + locator.end + ')'
  if (locator.kind === 'cell') return '第 ' + locator.row + ' 行，第 ' + locator.column + ' 列'
  const page = '第 ' + locator.page + ' 页'
  return locator.kind === 'page' ? page : page + '，归一化区域 (' +
    [locator.x, locator.y, locator.w, locator.h].join(', ') + ')'
}

function grants({ retained, projected, sources, pin }: FieldEvidenceInput) {
  if (typeof pin.code !== 'string' || !/^R-(?:0[1-9]|[1-9]\d{1,11})$/.test(pin.code) || projected.code !== pin.code ||
      projected.kind !== retained.kind || projected.version !== pin.version ||
      retained.sourceRefs.length !== projected.evidence.length) invalid()
  const byVersion = new Map<string, string>()
  const byCode = new Map<string, string>()
  const byId = new Map<string, string>()
  for (const { sourceId, code, version } of sources) {
    const key = sourceId + '/' + version
    if (!Check(sourceRef, { sourceId, version }) || typeof code !== 'string' || !/^S-(?:0[1-9]|[1-9]\d{1,11})$/.test(code) ||
        byVersion.has(key) || (byCode.has(code) && byCode.get(code) !== sourceId) ||
        (byId.has(sourceId) && byId.get(sourceId) !== code)) invalid()
    byVersion.set(key, code)
    byCode.set(code, sourceId)
    byId.set(sourceId, code)
  }
  const pins = retained.sourceRefs.map((ref, i) => {
    const publicRef = projected.evidence[i]
    if (!Check(sourceRef, ref) || !publicRef || typeof publicRef.code !== 'string' || publicRef.version !== ref.version ||
        publicRef.location !== location(ref) || byVersion.get(ref.sourceId + '/' + ref.version) !== publicRef.code) invalid()
    const { code, version, status } = publicRef
    const locator = ref.locator
    const precise = locator?.kind === 'text'
      ? status === 'text' && locator.start < locator.end && !!publicRef.excerpt?.trim() &&
        publicRef.excerpt !== '（路径或标识已隐藏）'
      : (locator?.kind === 'page' || locator?.kind === 'region') && status === 'unselected'
    return { ref, citation: { code, version, position: i + 1 }, precise }
  })
  return (ref: SourceRef) => pins.find(pin => same(pin.ref, ref))
}

function verify(input: FieldEvidenceInput, allowed: ReturnType<typeof grants>): Judgment | undefined {
  const proof = input.review
  if (!proof) return
  const { route, payload, result, before, edit, undo } = proof
  const { target, evidence, fieldVersionId, reasonHash } = payload
  const saved = result.record
  const uphold = route === 'POST /api/v1/review/uphold'
  if ((!uphold && route !== 'POST /api/v1/review/dispute') || edit.action !== 'edit' ||
      !Check(id, edit.operationId) || result.childOperationId !== edit.operationId ||
      !Check(recordReceipt, target) || !Check(recordReceipt, saved) ||
      target.recordId !== saved.recordId || target.runId !== saved.runId ||
      saved.version !== target.version + 1 || saved.revisionId === target.revisionId ||
      saved.recordId !== input.pin.recordId || saved.runId !== input.pin.runId) invalid()
  const old = validate(before, target)
  validate(edit.fields, saved)
  if (undo) {
    if (!['undo', 'compensate'].includes(undo.action) || undo.undoes !== saved.revisionId ||
        !Check(recordReceipt, undo.record) || !at(input.fields, undo.record) || undo.record.runId !== saved.runId ||
        (undo.action === 'undo' && undo.record.version !== saved.version + 1) ||
        undo.record.version <= saved.version || [saved.revisionId, target.revisionId].includes(undo.record.revisionId) ||
        !same(input.fields.bindings, before.bindings)) invalid()
  } else if (!at(input.fields, saved) || !same(input.fields.bindings, edit.fields.bindings)) invalid()
  if (!same(before.definitions, edit.fields.definitions) || !same(input.fields.definitions, before.definitions)) invalid()

  // Replay only the allowed change: a flag and an ordered evidence suffix.
  // The human reason is checked against the receipt and is never copied.
  if (!edit.reason?.trim()) return
  if (!Check(upholdInput, { target, fieldVersionId, evidence, reason: edit.reason }) ||
      createHash('sha256').update(edit.reason).digest('hex') !== reasonHash) invalid()
  const index = old.findIndex(s => s.fieldVersionId === fieldVersionId)
  const prior = old[index]?.entry
  if (!prior || prior.status !== 'confirmed' || prior.disputed !== uphold || prior.value?.kind !== 'quantity' ||
      (prior.role !== 'actual' && prior.role !== 'result')) invalid()
  const added = evidence.filter(ref => !prior.evidence.some(pin => same(ref, pin)))
  if (!added.some(ref => !prior.evidence.some(pin => pin.sourceId === ref.sourceId))) invalid()
  const pins = [...prior.evidence, ...added]
  const expected = structuredClone(before.bindings)!
  expected.fields[index]!.entry = { ...prior, disputed: !uphold, evidence: pins }
  if (!same(expected, edit.fields.bindings)) invalid()
  if (pins.some(ref => !allowed(ref)?.precise) || new Set(pins.map(ref => ref.sourceId)).size < 2) return
  if (undo) return uphold ? 'undo-uphold' : 'undo-dispute'
  return uphold ? 'uphold' : 'dispute'
}

// One authorized record revision at a time. A removed citation drops the
// whole field. An unavailable receipt can only reduce the disclosure.
export function projectFieldEvidence(input: FieldEvidenceInput, pick?: FieldPicker) {
  const { retained, pin, fields, review } = input
  const { recordId, revisionId, version, runId } = pin
  if (!Check(recordReceipt, { recordId, revisionId, version, ...(runId !== undefined && { runId }) }) ||
      !Check(recordDetail.properties.kind, retained.kind) || retained.recordId !== recordId || retained.revisionId !== revisionId ||
      retained.version !== version || retained.runId !== runId) invalid()
  const content: HandoffField[] = []
  if (retained.kind === 'discussion') return { content, reviewVerified: false }
  const slots = validate(fields, pin)
  const allowed = grants(input)
  const decision = verify(input, allowed)
  for (const [i, { fieldVersionId, entry }] of slots.entries()) {
    const def = fields.definitions[i]!.definition
    if (def.input.kind !== 'quantity' || !entry || entry.subjectRef ||
        (entry.role !== 'actual' && entry.role !== 'result') ||
        (entry.status !== 'confirmed' && entry.status !== 'disputed')) continue
    const citations = entry.evidence.flatMap(ref => allowed(ref)?.citation ?? [])
    if (citations.length !== entry.evidence.length) continue
    const judgment = review?.payload.fieldVersionId === fieldVersionId ? decision : undefined
    const unit = units.has(def.input.unit) ? def.input.unit : undefined
    const reference = entry.reference
    const eligible = judgment === 'uphold' && !entry.disputed &&
      (!entry.detection || entry.detection === 'quantified') && entry.value?.kind === 'quantity' &&
      !!unit && !entry.timepoint && (!reference || references.has(reference))
    const field: HandoffField = {
      record: pin.code, version, role: entry.role, status: entry.disputed ? 'disputed' : 'confirmed',
      ...(entry.detection && { detection: entry.detection }), ...(unit && { unit }),
      sources: citations, ...(judgment && { judgment }),
    }
    // The slot is the original binding position, never an index in a list
    // shortened by a source cut. Menu visitors only see the status.
    const action = pick ? pick(i + 1, field, eligible) : input.includeQuantity === fieldVersionId ? 'quantity' : 'status'
    if (action === 'omit') continue
    if (action === 'quantity' && eligible && entry.value?.kind === 'quantity') {
      field.quantity = { raw: entry.value.raw, ...(reference && { reference }) }
    }
    content.push(field)
  }
  return { content, reviewVerified: content.some(entry => !!entry.judgment) }
}
