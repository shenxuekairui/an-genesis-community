import { Check } from '@sinclair/typebox/value'
import type { FieldDefinition } from '../../../contracts/field-definition.ts'
import type { FieldValue } from '../../../contracts/field-value.ts'
import { modelJob, type ModelJob } from '../../../contracts/model-job.ts'
import type { PreviewRequest } from '../../../contracts/model-preview.ts'
import { isModelSuggestions, type ModelSuggestion, type ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import type { RecordReceipt } from '../../../contracts/records.ts'
import type { BatchAdoption } from '../../../contracts/review-adoption.ts'
import { bindingDetails } from '../fields/revisions.ts'
import { Failure } from '../identity/service.ts'
import { invalid, missing, read, stale, type Access } from '../records/store.ts'
import { detail } from '../sources/service.ts'
import { previewReview, ReviewError, type ReviewInput, type ReviewSource } from './adjudication.ts'
import { evidenceIndex } from './evidence.ts'
import { equivalent } from './alignment.ts'

type State = 'new' | 'same' | 'conflict' | 'disputed' | 'manual'
type Field = Pick<FieldDefinition, 'label' | 'meaning' | 'subject' | 'method' | 'role'> & {
  fieldVersionId: string, unit: string | null, reference: string | null, timepoint: string | null, current: string | null,
}
export type ReviewFieldOptions = {
  jobId: string, target: RecordReceipt, fields: Field[],
  pairs: { suggestionId: string, fieldVersionId: string, state: State }[],
}

const tooLarge = () => new Failure(413, 'FILE_TOO_LARGE')
const unknown = /^(?:[?？—-]+|未(?:知|指定|确定|记录|填写|说明)|待(?:定|确认|补|核对)|不详|不明|unknown|unspecified|n\/?a)$/i

// The field's stable meaning distinguishes two actual quantities measured
// in minutes. Never infer the role from the item's position or its unit.
function semantic(field: FieldDefinition, entry?: FieldValue): ModelSuggestion['role'] | undefined {
  if (field.timepoint || field.reference || entry?.subjectRef || entry?.timepoint || entry?.reference ||
      [field.meaning, field.subject, field.method].some(text => unknown.test(text.trim())) ||
      (field.input.kind !== 'quantity' && field.input.kind !== 'text')) return
  const meaning = field.meaning.trim()
  const point = /时点|时间点|\btime[ -]?point\b/i.test(meaning)
  const duration = /时长|持续时间|经过的时间|\bduration\b/i.test(meaning)
  if (point && duration) return
  if (point) return field.role === 'actual' || field.role === 'observation' ? 'timepoint' : undefined
  if (duration) {
    if (field.role === 'planned') return 'plan'
    return field.role === 'actual' ? 'duration' : undefined
  }
  if (field.input.kind === 'quantity' && /^(?:分钟|分|小时|秒|天|s|min|h|ms)$/i.test(field.input.unit)) return
  if (field.role === 'planned') return 'plan'
  return field.role === 'actual' ? 'operation' : field.role
}

function display(entry?: FieldValue) {
  if (entry?.status !== 'confirmed') return null
  const value = entry.value
  if (value?.kind === 'quantity') return value.raw + ' ' + value.unit
  if (value?.kind !== 'text') return null
  if (value.raw.length > 4096) throw tooLarge()
  return value.raw
}

function publicState(state: ReturnType<typeof previewReview>[number]['state']): State {
  return state === 'new' || state === 'same' || state === 'conflict' || state === 'disputed' ? state : 'manual'
}

// Called under the authenticated account lock after the K6 review route
// has revalidated the job scope, original bytes and C04 projection.
// This is a matrix of possibilities, never an alignment or a write permit.
async function inspectFields(
  { db, actor }: Pick<Access, 'db' | 'actor'>, receipt: ModelJob, scope: PreviewRequest, suggestions: ModelSuggestions,
  selected?: string,
) {
  if (!Check(modelJob, receipt) || !isModelSuggestions(suggestions, scope) || scope.targetVersions.length !== 1) {
    throw invalid()
  }
  if (receipt.status !== 'succeeded' || receipt.modelId !== scope.modelId) throw stale()
  const pin = scope.targetVersions[0]!
  const record = await read(db, pin.recordId)
  if (record.recordId !== pin.recordId) throw missing()
  if (record.version !== pin.version || record.mergedInto !== null) throw stale()
  const target = { ...pin, revisionId: record.revisionId, ...(record.runId && { runId: record.runId }) }
  const bound = await bindingDetails(db, record)
  const slots = bound.bindings?.fields ?? []
  if (slots.length * suggestions.suggestions.length > 512) throw tooLarge()

  const ids = new Set(scope.sourceRefs.map(ref => ref.sourceId))
  for (const { entry } of slots) {
    for (const ref of entry?.evidence ?? []) ids.add(ref.sourceId)
    if (ids.size > 256) throw tooLarge()
  }
  const { spaceId } = actor
  const sources: ReviewSource[] = []
  for (const id of ids) sources.push({ spaceId, detail: await detail(db, id) })
  const result: ReviewFieldOptions = { jobId: receipt.jobId, target, fields: [], pairs: [] }
  const job = { spaceId, receipt, scope, suggestions }
  const records = [{ spaceId, record, fields: bound }]
  const basis = { spaceId, job, records, sources }
  let selectedInput: ReviewInput | undefined
  try {
    const evidence = evidenceIndex(spaceId, sources)
    evidence.collect(scope.sourceRefs)
    for (const [index, field] of bound.definitions.entries()) {
      const { entry } = slots[index]!
      if (entry) evidence.collect(entry.evidence)
      const { fieldVersionId, definition } = field
      const { label, meaning, method, subject, role, input } = definition
      result.fields.push({
        fieldVersionId, label, meaning, subject, method, role, unit: input.kind === 'quantity' ? input.unit : null,
        reference: entry?.reference ?? definition.reference ?? null,
        timepoint: entry?.timepoint ?? definition.timepoint ?? null, current: display(entry),
      })
      // Check the complete approved set against one hypothetical destination
      // at a time. Competing suggestions must not appear conflict-free just
      // because a user has selected only one of them.
      const expected = semantic(definition, entry)
      const alignments = suggestions.suggestions.filter(item => item.role === expected)
        .map(item => ({ suggestionId: item.id, target, field, semantic: item.role }))
      const world = { ...basis, alignments }
      if (fieldVersionId === selected) selectedInput = world
      const rows = alignments.length ? previewReview(world) : undefined
      for (const [i, item] of suggestions.suggestions.entries()) {
        const row = rows?.[i]
        // A competing value can promote a matching row to conflict. It
        // cannot be accepted in isolation or flagged against itself.
        const state = !row || (row.state === 'conflict' && row.current && row.proposed &&
          equivalent(row.current, row.proposed)) ? 'manual' : publicState(row.state)
        result.pairs.push({ suggestionId: item.id, fieldVersionId, state })
      }
    }
  } catch (error) {
    if (!(error instanceof ReviewError)) throw error
    if (error.code === 'NOT_FOUND') throw missing()
    if (error.code === 'INVALID_INPUT') throw invalid()
    if (error.code === 'REVIEW_REQUIRED') throw tooLarge()
    throw stale()
  }
  if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024) throw tooLarge()
  return { result, input: selectedInput, basis }
}

export async function reviewFieldOptions(
  ctx: Pick<Access, 'db' | 'actor'>, receipt: ModelJob, scope: PreviewRequest, suggestions: ModelSuggestions,
): Promise<ReviewFieldOptions> {
  return (await inspectFields(ctx, receipt, scope, suggestions)).result
}

// Rebuild the *whole* column, including competing suggestions that were
// not selected. The client only tells us which cell to inspect.
export async function loadReviewColumn(
  ctx: Pick<Access, 'db' | 'actor'>, receipt: ModelJob, scope: PreviewRequest, suggestions: ModelSuggestions,
  fieldVersionId: string,
) {
  const { result, input } = await inspectFields(ctx, receipt, scope, suggestions, fieldVersionId)
  if (!input) throw stale()
  return { input, target: result.target }
}

// Evaluate every column with every competing suggestion before selecting
// destinations. Reuse those exact heads and evidence for the single K3 edit.
export async function loadReviewBatch(
  ctx: Pick<Access, 'db' | 'actor'>, receipt: ModelJob, scope: PreviewRequest, suggestions: ModelSuggestions,
  choices: BatchAdoption['decision']['choices'],
) {
  const { basis, result } = await inspectFields(ctx, receipt, scope, suggestions)
  const { target } = result
  const alignments = choices.map(({ suggestionId, fieldVersionId }) => {
    const pair = result.pairs.find(p => p.suggestionId === suggestionId && p.fieldVersionId === fieldVersionId)
    const item = suggestions.suggestions.find(s => s.id === suggestionId)
    const field = basis.records[0]!.fields.definitions.find(f => f.fieldVersionId === fieldVersionId)
    if (pair?.state !== 'new' || !field || !item ||
        !['operation', 'observation', 'result', 'timepoint', 'duration'].includes(item.role)) throw stale()
    return { suggestionId, target, field, semantic: item.role }
  })
  return { input: { ...basis, alignments }, target }
}
