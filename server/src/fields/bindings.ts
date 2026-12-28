import { isDeepStrictEqual as same } from 'node:util'
import { isRecordBindings, type RecordBindings } from '../../../contracts/record-bindings.ts'
import { matchesFieldValue, type FieldValue } from '../../../contracts/field-value.ts'
import { isFieldVersion, type FieldVersion } from '../../../contracts/field-definition.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import { isTemplateVersion, type TemplateVersion } from '../../../contracts/template-version.ts'

type Subject = NonNullable<FieldValue['subjectRef']>
function invalid(): never { throw new Error('INVALID_BINDINGS') }

function subjects(entry: FieldValue): Subject[] {
  const refs = entry.subjectRef ? [entry.subjectRef] : []
  const value = entry.value
  if (value?.kind === 'reference') refs.push(value.raw)
  if (value?.kind === 'table') {
    for (const row of value.rows) for (const cell of row) {
      if (cell.value.kind === 'reference') refs.push(cell.value.raw)
    }
  }
  return refs
}

// References cannot create an unindexed dependency. Use the same source pins
// and record links as K3 so that trash, purge and restore observe them too.
// Preview combines two already validated histories. At write and restore
// time the host additionally supplies the authoritative target versions.
export function coversReferences(data: RecordBindings, record: RecordDetail, versions?: ReadonlyMap<string, number>) {
  const related = new Set(record.relatedIds)
  const sources = new Set(record.sourceRefs.map(p => p.sourceId + '/' + p.version))
  for (const { entry } of data.fields) {
    if (!entry) continue
    if (entry.measurementId || (entry.runId && entry.runId !== record.runId)) return false
    for (const evidence of entry.evidence) {
      if (!record.sourceRefs.some(pin => same(pin, evidence))) return false
    }
    for (const ref of subjects(entry)) {
      if (ref.kind === 'record') {
        if (!related.has(ref.id) || (versions && (versions.get(ref.id) ?? 0) < ref.version)) return false
      } else if (ref.kind === 'source') {
        if (!sources.has(ref.id + '/' + ref.version)) return false
      } else return false
    }
  }
  return true
}

export function validateBindings(data: RecordBindings, record: RecordDetail,
  fields: ReadonlyMap<string, FieldVersion>, template: TemplateVersion | undefined,
  versions: ReadonlyMap<string, number>) {
  if (!isRecordBindings(data) || !coversReferences(data, record, versions)) invalid()
  if (data.template) {
    if (!isTemplateVersion(template) || template.removed || template.templateId !== data.template.templateId ||
        template.version !== data.template.version || template.pins.length > data.fields.length) invalid()
  } else if (template) invalid()
  const stable = new Set<string>()
  return data.fields.map(({ fieldVersionId, entry }, index) => {
    const version = fields.get(fieldVersionId)
    if (!isFieldVersion(version) || version.fieldVersionId !== fieldVersionId || stable.has(version.fieldId)) invalid()
    stable.add(version.fieldId)
    const slot = template?.pins[index]
    if (slot && (slot.fieldVersionId !== fieldVersionId || slot.fieldId !== version.fieldId ||
      slot.version !== version.version)) invalid()
    if (entry && !matchesFieldValue(version, entry)) invalid()
    return version
  })
}

// Shared by restore and evidence projection. Never replace a matching string
// in user-entered text, units, table column names or other literal values.
export function mapBindings(data: RecordBindings, replace: (
  kind: 'template' | 'fieldVersion' | 'record' | 'source' | 'run', id: string,
) => string) {
  if (!isRecordBindings(data)) invalid()
  const result = structuredClone(data)
  if (result.template) result.template.templateId = replace('template', result.template.templateId)
  for (const slot of result.fields) {
    slot.fieldVersionId = replace('fieldVersion', slot.fieldVersionId)
    const entry = slot.entry
    if (!entry) continue
    entry.fieldVersionId = slot.fieldVersionId
    if (entry.measurementId) invalid()
    if (entry.runId) entry.runId = replace('run', entry.runId)
    for (const ref of subjects(entry)) {
      if (ref.kind !== 'record' && ref.kind !== 'source') invalid()
      ref.id = replace(ref.kind, ref.id)
    }
    for (const evidence of entry.evidence) evidence.sourceId = replace('source', evidence.sourceId)
  }
  return result
}

// Reverting a content-only revision must not revert a later field change.
export function inverseBindings(current: RecordBindings | null, original: RecordBindings | null,
  before: RecordBindings | null) {
  if (same(original, before)) return current
  if (!same(current, original)) return undefined
  return before
}
