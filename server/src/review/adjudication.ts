import { isDeepStrictEqual as same } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import { matchesFieldValue, type FieldValue } from '../../../contracts/field-value.ts'
import { modelJob, type ModelJob } from '../../../contracts/model-job.ts'
import type { PreviewRequest } from '../../../contracts/model-preview.ts'
import { isModelSuggestions, type ModelSuggestion, type ModelSuggestions } from '../../../contracts/model-suggestions.ts'
import type { RecordReceipt, SourceRef } from '../../../contracts/records.ts'
import { equivalent, grounded, proposal, recordIndex, slot, type Alignment, type ReviewRecord } from './alignment.ts'
import { evidenceIndex, invalid, manual, missing, stale, type ReviewEvidence, type ReviewSource } from './evidence.ts'

export { ReviewError } from './evidence.ts'
export type { ReviewEvidence, ReviewSource, Alignment, ReviewRecord }

export type ReviewWorld = {
  spaceId: string, records: readonly ReviewRecord[], sources: readonly ReviewSource[],
}
export type ReviewInput = ReviewWorld & {
  job: { spaceId: string, receipt: ModelJob, scope: PreviewRequest, suggestions: ModelSuggestions },
  alignments: readonly Alignment[],
}

type Destination = { target: RecordReceipt, fieldVersionId: string }
type State = 'new' | 'same' | 'conflict' | 'disputed' | 'uncertain' | 'unassigned' | 'context' | 'relationship'
type ReviewRow = {
  suggestionId: string, role: ModelSuggestion['role'], state: State, evidence: ReviewEvidence,
  destination?: Destination, current?: FieldValue, proposed?: FieldValue,
}
export type ReviewDecision = { jobId: string, reason: string } & (
  | { action: 'accept' | 'flag', choices: readonly (Destination & { suggestionId: string })[] }
  | { action: 'reject' | 'defer', suggestionIds: readonly string[] }
)
export type FieldChange = Destination & {
  before: FieldValue | null, after: FieldValue, evidence: ReviewEvidence,
}

function key(d: Destination) {
  return d.target.recordId + '/' + d.fieldVersionId
}

function inspect(input: ReviewInput) {
  const { spaceId, job } = input
  if (job.spaceId !== spaceId) missing()
  if (!Check(modelJob, job.receipt) || job.receipt.status !== 'succeeded') stale()
  if (!isModelSuggestions(job.suggestions, job.scope) || job.receipt.modelId !== job.scope.modelId) invalid()
  const record = recordIndex(spaceId, input.records)
  const sources = evidenceIndex(spaceId, input.sources)
  // Validate the entire original preview, including unchosen context. A
  // client may not resubmit a subset to hide a conflict or a stale pin.
  sources.collect(job.scope.sourceRefs)
  const allowed = new Map<string, number>()
  for (const ref of job.scope.targetVersions) {
    record(ref.recordId, ref.version)
    allowed.set(ref.recordId, ref.version)
  }
  const links = new Map<string, Alignment>()
  const ids = new Set(job.suggestions.suggestions.map(item => item.id))
  for (const link of input.alignments) {
    if (!ids.has(link.suggestionId) || links.has(link.suggestionId)) invalid()
    if (allowed.get(link.target.recordId) !== link.target.version) stale()
    links.set(link.suggestionId, link)
  }

  const groups = new Map<string, ReviewRow[]>()
  function review(item: ModelSuggestion): ReviewRow {
    const { id: suggestionId, role } = item
    const evidence = sources.collect(item.sourceRefs)
    const base = { suggestionId, role, evidence }
    const texts = item.sourceRefs.map(sources.text).filter(t => t !== undefined)
    if (item.sourceRefs.some(sources.referenceOnly) || !grounded(item, texts)) return { ...base, state: 'uncertain' }
    if (role === 'relationship') return { ...base, state: 'relationship' }
    const link = links.get(suggestionId)
    if (!link) return { ...base, state: 'unassigned' }
    const { target, field } = link
    if (item.targetRef && item.targetRef.recordId !== target.recordId) return { ...base, state: 'context' }
    const owner = record(target.recordId, target.version)
    const current = slot(owner, target, field)
    const proposed = proposal(item, link, owner.record, current)
    if (!proposed) return { ...base, state: 'context' }
    if (link.subjectRef?.kind === 'record') record(link.subjectRef.id, link.subjectRef.version)
    if (link.subjectRef?.kind === 'source') {
      sources.collect([{ sourceId: link.subjectRef.id, version: link.subjectRef.version }])
    }
    const destination = { target, fieldVersionId: field.fieldVersionId }
    const row: ReviewRow = {
      ...base, destination, proposed, ...(current && { current }),
      evidence: sources.collect([...(current?.evidence ?? []), ...item.sourceRefs]),
      state: !current ? 'new' : current.disputed || current.status === 'disputed' ? 'disputed'
        : current.status !== 'confirmed' ? 'context' : equivalent(current, proposed) ? 'same' : 'conflict',
    }
    const k = key(destination)
    const rows = groups.get(k) ?? []
    rows.push(row)
    groups.set(k, rows)
    return row
  }
  const rows = job.suggestions.suggestions.map(review)
  for (const group of groups.values()) {
    const first = group[0]!.proposed!
    if (group.some(({ proposed: p }) => p!.reference !== first.reference || p!.timepoint !== first.timepoint ||
        !same(p!.subjectRef, first.subjectRef))) {
      for (const row of group) row.state = 'context'
    } else if (group.some(row => !equivalent(first, row.proposed!))) {
      for (const row of group) if (row.state === 'new' || row.state === 'same') row.state = 'conflict'
    }
  }
  return { rows, sources }
}

const eligible = (row: ReviewRow) => row.state === 'new' || row.state === 'same'

// Never expose a confirmed proposed value in a preview. Display original
// excerpts/reasons via the separately authorized suggestion and its pins.
export function previewReview(input: ReviewInput) {
  return structuredClone(inspect(input).rows.map(row => ({ ...row, batchEligible: eligible(row) })))
}

function checkReason(reason: string) {
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 4096 || /[\u0000\p{Cs}]/u.test(reason)) invalid()
}

// Rebuild using fresh heads under the account lock. Only the host can persist
// this plan via normal K3 commands, linking evidence.refs to the same revision
// and recording the job, decisions, before/after and reason atomically.
export function decideReview(input: ReviewInput, decision: ReviewDecision) {
  if (input.job.receipt.jobId !== decision.jobId) stale()
  checkReason(decision.reason)
  const { rows, sources } = inspect(input)
  const byId = new Map(rows.map(r => [r.suggestionId, r]))
  const changes = new Map<string, FieldChange>()
  const selections = new Map<string, ReviewRow>()
  function select(id: string) {
    const row = byId.get(id)
    if (!row || selections.has(id)) invalid()
    selections.set(id, row)
    return row
  }
  if (decision.action === 'reject' || decision.action === 'defer') {
    for (const id of decision.suggestionIds) select(id)
  } else if (decision.action === 'accept' || decision.action === 'flag') {
    if (decision.action === 'flag' && decision.choices.length !== 1) manual()
    for (const { suggestionId, target, fieldVersionId } of decision.choices) {
      const row = select(suggestionId)
      if (!row.destination || !row.proposed) manual()
      if (!same(row.destination, { target, fieldVersionId })) stale()
      const { current, proposed } = row
      const k = key(row.destination)
      const previous = changes.get(k)
      const evidence = sources.collect([...(previous?.evidence.refs ?? []), ...row.evidence.refs])
      let after: FieldValue
      if (decision.action === 'flag') {
        if (row.state !== 'conflict' || !current || current.status !== 'confirmed' ||
            current.disputed || equivalent(current, proposed)) manual()
        after = { ...current, disputed: true, evidence: evidence.refs }
      } else {
        if (!eligible(row)) manual()
        // Identical readings retain the existing manual precision and provenance.
        after = { ...(previous?.after ?? current ?? proposed), status: 'confirmed', evidence: evidence.refs }
      }
      changes.set(k, { target, fieldVersionId, before: current ?? null, after, evidence })
    }
  } else invalid()
  if (!selections.size) invalid()
  return structuredClone({
    jobId: decision.jobId, action: decision.action, reason: decision.reason,
    decisions: [...selections.values()], changes: [...changes.values()],
  })
}

// Human-only follow-up after a flag has created a new revision. Never replay
// the old model job against this newer revision. Corrections of an actual
// value belong to the explicit field editor, not a re-recognition shortcut.
export function upholdConfirmed(world: ReviewWorld, decision: Destination & {
  reason: string, evidence: readonly SourceRef[],
}) {
  checkReason(decision.reason)
  const { target, fieldVersionId } = decision
  const owner = recordIndex(world.spaceId, world.records)(target.recordId, target.version)
  const pin = owner.fields.definitions.find(d => d.fieldVersionId === fieldVersionId)
  if (!pin) stale()
  const before = slot(owner, target, pin)
  if (!before || !before.disputed || before.status !== 'confirmed') manual()
  const index = evidenceIndex(world.spaceId, world.sources)
  const evidence = index.collect([...before.evidence, ...decision.evidence])
  if (decision.evidence.every(index.referenceOnly)) invalid()
  const after = { ...before, disputed: false, evidence: evidence.refs }
  if (!matchesFieldValue(pin, after)) invalid()
  return structuredClone({ target, fieldVersionId, reason: decision.reason, before, after, evidence })
}
