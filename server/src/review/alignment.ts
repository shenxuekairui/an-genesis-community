import { isDeepStrictEqual as same } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import { isFieldVersion, type FieldVersion } from '../../../contracts/field-definition.ts'
import { matchesFieldValue, type FieldValue } from '../../../contracts/field-value.ts'
import type { ModelSuggestion } from '../../../contracts/model-suggestions.ts'
import { isRecordBindings, type BindingDetail } from '../../../contracts/record-bindings.ts'
import { recordReceipt, type RecordDetail, type RecordReceipt } from '../../../contracts/records.ts'
import { compareDecimal } from '../../../contracts/structured-search.ts'
import { classifyCandidateSemantics, detectHostileInstructionText } from '../features/candidates/index.ts'
import { supportedBySelections } from '../features/candidates/review-evidence.ts'
import { invalid, missing, stale } from './evidence.ts'

export type ReviewRecord = { spaceId: string, record: RecordDetail, fields: BindingDetail }

// Server-side alignment. C01 deliberately has no write destination. Resolve
// these pins separately from the approved attribution and K3 field history.
// In particular never guess a match from the first record, name or date.
export type Alignment = {
  suggestionId: string, target: RecordReceipt, field: FieldVersion, semantic: ModelSuggestion['role'],
  timepoint?: string, reference?: string, subjectRef?: FieldValue['subjectRef'],
}

export function recordIndex(spaceId: string, records: readonly ReviewRecord[]) {
  const byId = new Map<string, ReviewRecord>()
  for (const item of records) {
    if (item.spaceId !== spaceId) missing()
    const { record, fields } = item
    if (record.mergedInto !== null) stale()
    if (byId.has(record.recordId)) invalid()
    if (record.recordId !== fields.recordId || record.version !== fields.version ||
        record.revisionId !== fields.revisionId) stale()
    if ((fields.bindings && !isRecordBindings(fields.bindings)) ||
        fields.definitions.length !== (fields.bindings?.fields.length ?? 0)) invalid()
    byId.set(record.recordId, item)
  }
  return (recordId: string, version: number) => {
    const item = byId.get(recordId)
    if (!item) missing()
    if (item.record.version !== version) stale()
    return item
  }
}

export function slot(item: ReviewRecord, target: RecordReceipt, pin: FieldVersion) {
  const { record, fields } = item
  if (!Check(recordReceipt, target) || !isFieldVersion(pin)) invalid()
  if (record.recordId !== target.recordId || record.revisionId !== target.revisionId ||
      record.version !== target.version || record.runId !== target.runId) stale()
  const index = fields.bindings?.fields.findIndex(f => f.fieldVersionId === pin.fieldVersionId) ?? -1
  if (index < 0 || !same(fields.definitions[index], pin)) stale()
  const current = fields.bindings!.fields[index]!.entry
  if (current && (!matchesFieldValue(pin, current) || current.measurementId ||
      (current.runId && current.runId !== target.runId) ||
      current.evidence.some(e => !record.sourceRefs.some(ref => same(e, ref))))) stale()
  return current
}

const compatible: Record<ModelSuggestion['role'], readonly FieldValue['role'][]> = {
  operation: ['actual'], result: ['result'], observation: ['observation'],
  interpretation: ['interpretation'], hypothesis: ['hypothesis'], plan: ['planned'],
  timepoint: ['actual', 'observation'], duration: ['actual'], relationship: [], unknown: [],
}

// Only one exact expression is accepted. No free-form number extraction,
// unit inference, rounding or use of an adapter's explanation as a value.
function extractValue(item: ModelSuggestion, pin: FieldVersion): FieldValue['value'] {
  const { input, label } = pin.definition
  const text = item.value!.trim()
  if (input.kind === 'text') return { kind: 'text', raw: item.value! }
  if (input.kind !== 'quantity') return null
  const forms = [text]
  if (text.startsWith(label)) forms.push(text.slice(label.length).replace(/^\s*[:：=]?\s*/u, ''))
  if (item.role === 'timepoint') forms.push(text.replace(/^第\s*/u, '').replace(/\s*读数$/u, ''))
  if (item.role === 'duration') forms.push(text.replace(/^(?:本次共|本次持续|实际时长)\s*/u, ''))
  if (item.role === 'plan') forms.push(text.replace(/^(?:下次计划|计划时长)\s*/u, ''))
  for (const form of forms) {
    if (!form.endsWith(input.unit)) continue
    const raw = form.slice(0, -input.unit.length).trim()
    if (/^[+−-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/.test(raw)) {
      return { kind: 'quantity', raw, unit: input.unit }
    }
  }
  return null
}

export function grounded(item: ModelSuggestion, texts: readonly string[]) {
  if (item.uncertain || !item.value || item.role === 'unknown' ||
      !supportedBySelections(item.value, texts, item.sourceRefs.length) ||
      detectHostileInstructionText(item.value).hostile || texts.some(t => detectHostileInstructionText(t).hostile)) return false
  const meaning = classifyCandidateSemantics(item.value, texts.length === 1 ? texts[0] : undefined)
  if (meaning.ambiguousBareTime || (meaning.inferredRole && meaning.inferredRole !== item.role)) return false
  if (item.role === 'duration' || item.role === 'timepoint') return meaning.inferredRole === item.role
  return !meaning.matchedCue || !!meaning.inferredRole
}

export function proposal(
  item: ModelSuggestion, link: Alignment, record: RecordDetail, current: FieldValue | undefined,
): FieldValue | undefined {
  const { field, semantic, subjectRef } = link
  const { definition, fieldVersionId } = field
  const { role } = definition
  if (item.role !== semantic || !compatible[semantic].includes(role)) return
  if ((role === 'actual' || role === 'result') &&
      (record.kind === 'plan' || record.kind === 'experiment') && !record.runId) return
  const timepoint = link.timepoint ?? definition.timepoint
  const reference = link.reference ?? definition.reference
  if (/电位|电势|potential/i.test(definition.label + ' ' + definition.meaning) &&
      (!reference || /^(?:未知|未指定|不详|待确认|无|unknown|n\/?a|[?？-]+)$/i.test(reference.trim()))) return
  if (current && (current.timepoint !== timepoint || current.reference !== reference ||
      !same(current.subjectRef, subjectRef))) return
  // K3 currently allows record/source subject references only. Never bind a
  // reading to an arbitrary sample, another run or a bulk measurement.
  if (subjectRef && !(subjectRef.kind === 'record' && record.relatedIds.includes(subjectRef.id)) &&
      !(subjectRef.kind === 'source' && record.sourceRefs.some(ref =>
        ref.sourceId === subjectRef.id && ref.version === subjectRef.version))) return
  const value = extractValue(item, field)
  if (!value) return
  const pending: FieldValue = {
    fieldVersionId, role, value, status: 'pending', disputed: false, evidence: item.sourceRefs,
    ...(role !== 'planned' && record.runId && { runId: record.runId }), ...(subjectRef && { subjectRef }),
    ...(timepoint && { timepoint }), ...(reference && { reference }),
  }
  return matchesFieldValue(field, pending) ? pending : undefined
}

export function equivalent(a: FieldValue, b: FieldValue) {
  if (a.value?.kind === 'quantity' && b.value?.kind === 'quantity') {
    return a.value.unit === b.value.unit && compareDecimal(a.value.raw, b.value.raw) === 0
  }
  return same(a.value, b.value)
}
