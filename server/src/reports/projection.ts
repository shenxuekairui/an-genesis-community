import { matchesFieldValue } from '../../../contracts/field-value.ts'
import type { BindingDetail } from '../../../contracts/record-bindings.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { RecordFact } from './facts.ts'

const labels = {
  experiment: '实验', observation: '观察', measurement: '测量', discussion: '讨论', plan: '计划',
  todo: '待办', note: '笔记', reservation: '预约',
}

// bindingDetails() has already validated the evidence and object pins in
// this account. Use the pinned definition, never the latest catalogue label.
// Keep numeric expressions and controlled context only. No section prose,
// discussion excerpts, media, source paths, or original-file metadata.
export function projectRecord(record: RecordDetail, bound: BindingDetail): RecordFact {
  const { recordId, revisionId, version, runId, kind, execution } = record
  const { bindings, definitions } = bound
  if (recordId !== bound.recordId || version !== bound.version || revisionId !== bound.revisionId ||
      (bindings?.fields.length ?? 0) !== definitions.length) throw new Error('INVALID_REPORT_REVISION')

  const fields: RecordFact['fields'][number][] = []
  const hypotheses: string[] = []
  for (const [i, { fieldVersionId, entry }] of (bindings?.fields ?? []).entries()) {
    const pin = definitions[i]
    if (!pin || pin.fieldVersionId !== fieldVersionId ||
        (entry && (!matchesFieldValue(pin, entry) || entry.measurementId ||
          (entry.runId && entry.runId !== runId)))) throw new Error('INVALID_REPORT_FIELD')
    const { label, meaning, subject, method, role, input } = pin.definition
    if (role === 'hypothesis' && entry?.status === 'confirmed' && !entry.disputed && entry.value) {
      hypotheses.push(label)
    }
    if (input.kind !== 'quantity') continue
    const reference = entry?.reference ?? pin.definition.reference
    const timepoint = entry?.timepoint ?? pin.definition.timepoint
    const target = entry?.subjectRef
    const value = entry?.value
    fields.push({
      metric: label, meaning, object: subject, method, role, unit: input.unit,
      ...(reference && { reference }), ...(timepoint && { timepoint }),
      ...(target && { target: JSON.stringify([target.kind, target.id, target.version]) }),
      decision: entry?.status ?? 'absent', disputed: entry?.disputed ?? false,
      detection: entry?.detection ?? (value?.kind === 'quantity' ? 'quantified' : 'unrecorded'),
      ...(value?.kind === 'quantity' && { raw: value.raw }),
    })
  }
  return {
    recordId, revisionId, version, ...(runId && { runId }), kind, execution,
    label: labels[kind] + ' · ' + (record.occurred.localDate ?? '日期待补'),
    returns: record.events.filter(e => e.kind === 'return').map(e => e.id), fields, hypotheses,
  }
}
