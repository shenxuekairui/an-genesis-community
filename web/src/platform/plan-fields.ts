import { Equal } from '@sinclair/typebox/value'
import { isFieldVersion, type FieldInput, type FieldVersion } from '../../../contracts/field-definition.ts'
import { matchesFieldValue, type FieldValue } from '../../../contracts/field-value.ts'
import { isRecordBindings, type BindingDetail, type RecordBindings } from '../../../contracts/record-bindings.ts'
import type { TemplateVersion } from '../../../contracts/template-version.ts'

export type Answers = ReadonlyMap<string, string | string[]>
export type Selection = ReadonlyMap<string, 'blank' | 'value'>

export function templateRows(template: TemplateVersion) {
  const rows = template.content.modules.flatMap(section => section.fields.map(field => ({
    definition: field.definition, hidden: field.hidden || section.hidden, module: section.label,
  })))
  return rows.map(({ definition, hidden, module }, i) => {
    const { fieldId, fieldVersionId, version } = template.pins[i]!
    return { hidden, module, field: { fieldId, fieldVersionId, version, definition } }
  })
}

export function aligned(detail: BindingDetail, template?: TemplateVersion) {
  const { bindings, definitions } = detail
  if (!bindings) return !template && !definitions.length
  if (!isRecordBindings(bindings) || definitions.length !== bindings.fields.length ||
      new Set(definitions.map(f => f.fieldId)).size !== definitions.length) return false
  if (template) {
    if (template.removed || template.templateId !== bindings.template?.templateId ||
        template.version !== bindings.template.version ||
        templateRows(template).some((row, i) => !Equal(row.field, definitions[i]))) return false
  } else if (bindings.template) return false
  return bindings.fields.every(({ fieldVersionId, entry }, i) => {
    const field = definitions[i]
    return isFieldVersion(field) && field.fieldVersionId === fieldVersionId &&
      (!entry || matchesFieldValue(field, entry))
  })
}

export function supported(field: FieldVersion) {
  const { role, input } = field.definition
  return role === 'planned' && (input.kind === 'quantity' || input.kind === 'single' || input.kind === 'multiple')
}

// Mirror the server's proposed-value allowlist. Historical evidence, subjects,
// and free text are never serialized into the copy command.
export function canPropose(field: FieldVersion, entry?: FieldValue) {
  return supported(field) && !!entry?.value && entry.status === 'confirmed' && !entry.disputed &&
    entry.role === 'planned' && !entry.runId && !entry.measurementId && !entry.subjectRef &&
    entry.timepoint === field.definition.timepoint && entry.reference === field.definition.reference &&
    matchesFieldValue(field, entry)
}

// An ended experiment can also record measurements. Keep these controls
// entirely separate from supported(), the plan-copy allowlist.
export function resultColumns(field: FieldVersion) {
  const { input, role } = field.definition
  return input.kind === 'table' && role === 'result'
    ? input.columns.filter(c => c.input.kind === 'text' || c.input.kind === 'quantity') : []
}

export function editableField(field: FieldVersion, experiment: boolean) {
  const { input, role } = field.definition
  return supported(field) || (experiment && (role === 'actual' || role === 'result') &&
    (input.kind === 'quantity' || input.kind === 'datetime' || resultColumns(field).length > 0))
}

function scalar(input: FieldInput, raw: string | string[]) {
  if (input.kind === 'multiple' && Array.isArray(raw)) return { kind: input.kind, raw: [...raw] }
  if (typeof raw !== 'string') return
  if (input.kind === 'quantity') return { kind: input.kind, raw, unit: input.unit }
  if (input.kind === 'single' || input.kind === 'text' || input.kind === 'datetime') return { kind: input.kind, raw }
}

function confirmed(field: FieldVersion, value: unknown): FieldValue | undefined {
  const { fieldVersionId, definition: { timepoint, reference, role } } = field
  if (!value) return
  const entry = { fieldVersionId, role, status: 'confirmed', disputed: false, evidence: [], value,
    ...(timepoint !== undefined && { timepoint }), ...(reference !== undefined && { reference }) }
  return matchesFieldValue(field, entry) ? entry : undefined
}

export function validQuantity(field: FieldVersion, raw: string | string[]) {
  return !!confirmed(field, scalar(field.definition.input, raw))
}

export function plannedEntry(field: FieldVersion, raw: string | string[]) {
  if (supported(field)) return confirmed(field, scalar(field.definition.input, raw))
}

export function draftBindings(template: TemplateVersion, answers: Answers, experiment = false): RecordBindings | undefined {
  const { templateId, version } = template
  const fields: RecordBindings['fields'] = []
  let filled = 0
  for (const { field, hidden } of templateRows(template)) {
    const { fieldVersionId } = field
    if (experiment && !hidden && field.definition.input.kind === 'table') {
      const cells = []
      for (const { key, input } of resultColumns(field)) {
        const slot = fieldVersionId + '/' + key
        if (!answers.has(slot)) continue
        cells.push({ key, value: scalar(input, answers.get(slot)!) })
      }
      if (cells.length) {
        const entry = confirmed(field, { kind: 'table', rows: [cells] })
        if (!entry) return
        fields.push({ fieldVersionId, entry })
        filled += cells.length
        continue
      }
    }
    if (!answers.has(fieldVersionId)) {
      fields.push({ fieldVersionId })
      continue
    }
    if (hidden || !editableField(field, experiment)) return
    const entry = confirmed(field, scalar(field.definition.input, answers.get(fieldVersionId)!))
    if (!entry) return
    fields.push({ fieldVersionId, entry })
    filled++
  }
  if (filled === answers.size) return { template: { templateId, version }, fields }
}

export function copySelection(detail: BindingDetail, choices: Selection) {
  const { recordId, revisionId, version, bindings, definitions } = detail
  const fields: RecordBindings['fields'] = []
  const selected = []
  for (const [index, field] of definitions.entries()) {
    const { fieldVersionId } = field
    if (!choices.has(fieldVersionId)) continue
    const mode = choices.get(fieldVersionId)
    if (!supported(field) || (mode !== 'blank' && mode !== 'value')) return
    if (mode === 'value') {
      const entry = bindings!.fields[index]!.entry
      if (!canPropose(field, entry)) return
      fields.push({ fieldVersionId, entry: { ...entry!, evidence: [] } })
    } else fields.push({ fieldVersionId })
    selected.push({ fieldVersionId, includeProposed: mode === 'value' })
  }
  if (selected.length && selected.length === choices.size) {
    return { copyPlan: { recordId, revisionId, version, fields: selected }, expected: { fields } }
  }
}
