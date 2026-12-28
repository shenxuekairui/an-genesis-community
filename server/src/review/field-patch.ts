import { isDeepStrictEqual as same } from 'node:util'
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { isFieldVersion } from '../../../contracts/field-definition.ts'
import { matchesFieldValue } from '../../../contracts/field-value.ts'
import { id } from '../../../contracts/identity.ts'
import {
  bindingDetail, isRecordBindings, patchWithBindings, type PatchWithBindings,
} from '../../../contracts/record-bindings.ts'
import { recordDetail, recordReceipt } from '../../../contracts/records.ts'
import { coversReferences } from '../fields/bindings.ts'
import { decideReview, ReviewError, type ReviewDecision, type ReviewInput, type ReviewRecord } from './adjudication.ts'
import { invalid, missing, stale } from './evidence.ts'

const closed = { additionalProperties: false }
// A choice can identify a destination, never supply a value, pin list or replacement group.
const selection = T.Object({
  jobId: id, action: T.Union([T.Literal('accept'), T.Literal('flag')]), reason: T.String(),
  choices: T.Array(T.Object({ suggestionId: id, target: recordReceipt, fieldVersionId: id }, closed),
    { minItems: 1, maxItems: 256 }),
}, closed)

type Problem = 'SINGLE_TARGET_REQUIRED' | 'INCOMPLETE_BINDINGS' | 'LINK_EVIDENCE_FIRST'
export class FieldPatchError extends ReviewError {
  readonly reason: Problem
  constructor(reason: Problem) {
    super(reason === 'INCOMPLETE_BINDINGS' ? 'INVALID_INPUT' : 'REVIEW_REQUIRED')
    this.reason = reason
  }
}

// bindingDetails() resolves the pinned template and related versions in K3.
// Check the entire returned group here, including every unselected slot.
function completeBindings({ record, fields }: ReviewRecord) {
  const incomplete = () => new FieldPatchError('INCOMPLETE_BINDINGS')
  if (!Check(recordDetail, record) || !Check(bindingDetail, fields) ||
      !isRecordBindings(fields.bindings) || fields.bindings.fields.length !== fields.definitions.length ||
      !coversReferences(fields.bindings, record)) throw incomplete()
  const stable = new Set<string>()
  for (const [i, slot] of fields.bindings.fields.entries()) {
    const field = fields.definitions[i]
    if (!isFieldVersion(field) || field.fieldVersionId !== slot.fieldVersionId || stable.has(field.fieldId) ||
        (slot.entry && !matchesFieldValue(field, slot.entry))) throw incomplete()
    stable.add(field.fieldId)
  }
  return fields.bindings
}

// The host reloads K6 scope, approved suggestions, alignments, sources and K3
// heads under the account lock. Only decision comes from the review surface.
// Pass only patch to the normal K3 command and patch(ctx, target.recordId, patch).
// K7 checks operations.payload.bindings against the revision. Keep review separate
// for the host's audit, and skip the command entirely when patch is null.
export function prepareFieldPatch(input: ReviewInput, decision: ReviewDecision) {
  if (!Check(selection, decision)) invalid()
  if (input.job.spaceId !== input.spaceId) missing()
  const targets = input.job.scope.targetVersions
  if (targets.length !== 1) throw new FieldPatchError('SINGLE_TARGET_REQUIRED')
  const owner = input.records.find(row => row.record.recordId === targets[0]!.recordId)
  if (!owner || owner.spaceId !== input.spaceId) missing()
  const original = completeBindings(owner)
  const review = decideReview(input, decision)
  const target = review.changes[0]?.target
  if (!target) invalid()
  const bindings = structuredClone(original)
  for (const change of review.changes) {
    if (!same(change.target, target)) throw new FieldPatchError('SINGLE_TARGET_REQUIRED')
    const slot = bindings.fields.find(row => row.fieldVersionId === change.fieldVersionId)
    if (!slot || !same(slot.entry ?? null, change.before)) stale()
    // Provenance traversal can encounter an old parent in a different order.
    // Append genuinely new pins only, so another reading cannot reorder history.
    const prior = change.before?.evidence ?? []
    const added = change.evidence.refs.filter(ref => !prior.some(old => same(old, ref)))
    change.evidence.refs = structuredClone([...prior, ...added])
    change.after.evidence = change.evidence.refs
    slot.entry = structuredClone(change.after)
  }
  // A K3 field edit cannot also link sources. Link the exact ranges in a
  // separate revision first and obtain a fresh review for that version.
  if (!coversReferences(bindings, owner.record)) throw new FieldPatchError('LINK_EVIDENCE_FIRST')
  const request = { baseVersion: target.version, reason: review.reason, bindings } satisfies PatchWithBindings
  if (!isRecordBindings(bindings) || !Check(patchWithBindings, request)) invalid()
  return { target: { ...target }, patch: same(bindings, original) ? null : request, review }
}
