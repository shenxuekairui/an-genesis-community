import { Check } from '@sinclair/typebox/value'
import { planSelection as selection, type PlanSelection as Selection } from '../../../contracts/record-bindings.ts'
import { isFieldVersion, type FieldVersion } from '../../../contracts/field-definition.ts'
import { matchesFieldValue, type FieldValue } from '../../../contracts/field-value.ts'
import { recordDetail, type CreateRecord, type RecordDetail } from '../../../contracts/records.ts'

export type HistoricalField = { version: FieldVersion, entry?: FieldValue }

function proposed({ version, entry }: HistoricalField): NonNullable<FieldValue['value']> {
  if (!entry || !matchesFieldValue(version, entry) || entry.role !== 'planned' ||
      entry.disputed || entry.status !== 'confirmed' || entry.subjectRef || entry.runId || entry.measurementId ||
      entry.timepoint !== version.definition.timepoint || entry.reference !== version.definition.reference) {
    throw new Error('UNSAFE_PROPOSAL')
  }
  // Old free text, timestamps and nested content can embed sample IDs,
  // filenames and observations. They require fresh input on the new plan.
  const value = entry.value
  if (value?.kind === 'quantity') return { kind: value.kind, raw: value.raw, unit: value.unit }
  if (value?.kind === 'single') return { kind: value.kind, raw: value.raw }
  if (value?.kind === 'multiple') return { kind: value.kind, raw: [...value.raw] }
  throw new Error('UNSAFE_PROPOSAL')
}

// Internal preparation only. The host must read the source and its bindings
// together under the owning account lock. A client cannot supply either one.
export function preparePlan(source: RecordDetail, fields: readonly HistoricalField[], request: Selection) {
  if (!Check(selection, request) || !Check(recordDetail, source)) throw new Error('INVALID_PLAN')
  const { recordId, revisionId, version } = source
  if (request.recordId !== recordId || request.revisionId !== revisionId || request.version !== version) {
    throw new Error('STALE_PREVIEW')
  }
  const pinned = new Map<string, HistoricalField>()
  const stable = new Set<string>()
  for (const item of fields) {
    if (!isFieldVersion(item.version) || stable.has(item.version.fieldId) || pinned.has(item.version.fieldVersionId) ||
        (item.entry !== undefined && !matchesFieldValue(item.version, item.entry))) throw new Error('INVALID_FIELD_HISTORY')
    stable.add(item.version.fieldId)
    pinned.set(item.version.fieldVersionId, item)
  }
  const selected = request.fields.map(({ fieldVersionId, includeProposed }) => {
    const item = pinned.get(fieldVersionId)
    if (!item) throw new Error('INVALID_SELECTION')
    pinned.delete(fieldVersionId)
    return includeProposed ? { fieldVersionId, proposed: proposed(item) } : { fieldVersionId }
  })
  const record: CreateRecord = { kind: 'plan', execution: 'planned', relatedIds: [recordId] }
  return { from: { recordId, revisionId, version }, record, fields: selected }
}
