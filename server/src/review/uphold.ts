import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { confirmedQuantity } from '../../../contracts/field-value.ts'
import { id } from '../../../contracts/identity.ts'
import { upholdInput, type UpholdRequest } from '../../../contracts/review-uphold.ts'
import { isRecordBindings, patchWithBindings } from '../../../contracts/record-bindings.ts'
import { recordReceipt, type RecordReceipt, type SourceRef } from '../../../contracts/records.ts'
import { coversReferences } from '../fields/bindings.ts'
import { bindingDetails } from '../fields/revisions.ts'
import { Failure } from '../identity/service.ts'
import { command, invalid, missing, patch, read, stale, type Context } from '../records/store.ts'
import { detail } from '../sources/service.ts'
import { ReviewError, upholdConfirmed, type ReviewSource } from './adjudication.ts'
import { evidenceIndex } from './evidence.ts'

// Validate even for callers outside the HTTP adapter. The user chooses
// evidence for a pinned field, never its value, status or other bindings.
const closed = { additionalProperties: false }
export { upholdInput }
// Callers can pass existing record pins. Validate their locators at the boundary.
export type UpholdInput = Omit<UpholdRequest, 'evidence'> & { evidence: SourceRef[] }
const result = T.Object({ record: recordReceipt, childOperationId: id }, closed)
const routes = { dispute: 'POST /api/v1/review/dispute', uphold: 'POST /api/v1/review/uphold' }
type Action = keyof typeof routes

function checkSession(actor: Context['actor']) {
  if ('sessionDeadline' in actor && (typeof actor.sessionDeadline !== 'number' ||
      !Number.isFinite(actor.sessionDeadline) || performance.now() >= actor.sessionDeadline)) {
    throw new Failure(401, 'SESSION_EXPIRED')
  }
}

// Only use page numbers after the evidence index has checked every pin.
// Duplicate registrations count as one original even with different crops.
function checkOriginals(sources: ReviewSource[], prior: SourceRef[], candidates: SourceRef[], disputePins?: SourceRef[]) {
  const heads = new Map(sources.map(({ detail }) => [detail.sourceId, detail.source]))
  function keys({ sourceId, locator }: SourceRef) {
    const source = heads.get(sourceId)!
    // Re-registering the exact same text adds no new independent source.
    // Distinct notes can quote the same excerpt, so compare the full text.
    if (source.kind === 'text') return ['text/' + source.text]
    if (source.kind !== 'managed') return []
    // Only legacy bindings may refer to a whole source or a cell without
    // identifying a page. In that case all its files may have been used.
    const files = locator?.kind === 'page' || locator?.kind === 'region'
      ? [source.files[locator.page - 1]!] : source.files
    return files.map(file => file.sha256 + '/' + file.bytes)
  }
  const used = new Set(prior.flatMap(keys))
  if (!candidates.some(ref => keys(ref).some(key => !used.has(key)))) throw invalid()
  if (disputePins && (new Set(disputePins.map(ref => ref.sourceId)).size < 2 ||
      new Set(disputePins.flatMap(keys)).size < 2)) throw invalid()
}

async function prepare({ db, actor }: Context, action: Action, decision: UpholdInput) {
  const { target, fieldVersionId, evidence } = decision
  const record = await read(db, target.recordId)
  if (record.recordId !== target.recordId) throw missing()
  if (record.version !== target.version || record.revisionId !== target.revisionId ||
      record.runId !== target.runId || record.mergedInto !== null) throw stale()

  // Resolve every slot against the original template and field versions.
  const fields = await bindingDetails(db, record)
  const bindings = structuredClone(fields.bindings)
  const slot = bindings?.fields.find(item => item.fieldVersionId === fieldVersionId)
  const prior = slot?.entry
  if (!bindings || !slot || !prior || prior.disputed !== (action === 'uphold') ||
      prior.status !== 'confirmed' || !prior.value) throw stale()
  if (action === 'dispute') {
    const pin = fields.definitions.find(field => field.fieldVersionId === fieldVersionId)
    if (!pin || !confirmedQuantity(pin, prior)) throw stale()
  }

  const added = evidence.filter(ref => !prior.evidence.some(old => same(old, ref)))
  // Both actions require an independent new source. Old pins stay in order.
  const candidates = added.filter(ref => !prior.evidence.some(old => old.sourceId === ref.sourceId))
  if (!candidates.length || prior.evidence.length + added.length > 256) throw invalid()

  const { spaceId } = actor
  const sources: ReviewSource[] = []
  const pins = [...prior.evidence, ...added]
  for (const sourceId of new Set(pins.map(ref => ref.sourceId))) {
    const head = await detail(db, sourceId)
    if (pins.some(ref => ref.sourceId === sourceId && ref.version !== head.version)) throw stale()
    if (head.files.some(file => file.state !== 'verified')) throw new Failure(409, 'ATTACHMENT_MISSING')
    // An external location is not a verified original. Never follow it.
    if (head.source.kind === 'external' && added.some(ref => ref.sourceId === sourceId)) throw invalid()
    sources.push({ spaceId, detail: head })
  }
  if (evidence.some(ref => !record.sourceRefs.some(link => same(link, ref)))) {
    throw new Failure(409, 'REVIEW_LINK_REQUIRED')
  }

  try {
    const index = evidenceIndex(spaceId, sources)
    for (const ref of added) {
      if (ref.locator?.kind === 'text' && !index.text(ref)?.trim()) throw invalid()
    }
    const independent = candidates.filter(ref => !index.referenceOnly(ref))
    if (!independent.length) throw invalid()
    if (action === 'dispute') {
      // The user identifies the discrepancy manually. Keep old
      // whole-source and cell bindings without counting them as exact pins.
      const { refs } = index.collect(pins)
      if (!same(refs, pins)) throw stale()
      const precise = refs.filter(ref => ref.locator?.kind === 'page' || ref.locator?.kind === 'region' ||
        (ref.locator?.kind === 'text' && index.text(ref)?.trim()))
      checkOriginals(sources, prior.evidence, independent, precise.filter(ref => !index.referenceOnly(ref)))
      slot.entry = { ...prior, disputed: true, evidence: refs }
    } else {
      const change = upholdConfirmed({ spaceId, records: [{ spaceId, record, fields }], sources }, decision)
      if (!same(change.before, prior) || !same(change.after, { ...prior, disputed: false, evidence: pins })) throw stale()
      checkOriginals(sources, prior.evidence, independent)
      slot.entry = change.after
    }
    const edit = { baseVersion: target.version, reason: decision.reason, bindings }
    if (!isRecordBindings(bindings) || !coversReferences(bindings, record) || !Check(patchWithBindings, edit)) throw invalid()
    return edit
  } catch (error) {
    if (!(error instanceof ReviewError)) throw error
    if (error.code === 'NOT_FOUND') throw missing()
    if (error.code === 'INVALID_INPUT') throw invalid()
    throw stale()
  }
}

// Call directly inside recordRoutes' scoped() transaction with the account
// lock held and the original Idempotency-Key in ctx.operation. The parent
// command owns retries and must not itself be wrapped in another command.
async function decideField(ctx: Context, action: Action, body: UpholdInput): Promise<RecordReceipt> {
  if (!Check(id, ctx.operation) || !Check(upholdInput, body) || body.target.version >= 2147483647 ||
      !body.reason.trim() || body.reason.length > 4096 || /[\0\p{Cs}]/u.test(body.reason)) throw invalid()
  const decision = structuredClone(body)
  const { target, fieldVersionId, evidence, reason } = decision
  const proof = { target, fieldVersionId, evidence, reasonHash: createHash('sha256').update(reason).digest('hex') }
  const childRoute = 'PATCH /api/v1/records/' + target.recordId
  checkSession(ctx.actor)
  const scope = await ctx.db.query("SELECT 1 WHERE current_space()=$1::uuid AND current_user='eln_app'", [ctx.actor.spaceId])
  if (!scope.rowCount) throw missing()
  const receipt = await command(ctx, routes[action], proof, async () => {
    // Exact replays bypass this block, even after a subsequent undo.
    const edit = await prepare(ctx, action, decision)
    const child = { ...ctx, operation: randomUUID() }
    // K3 commit links every pinned source and calls reconcile on the original
    // files (length and digest) in this transaction. A failure rolls back both
    // operations. K7 expects the evidence only inside the field bindings.
    const record = await command(child, childRoute, edit, () => patch(child, target.recordId, edit))
    return { record, childOperationId: child.operation }
  })
  if (!Check(result, receipt)) throw stale()
  const { record, childOperationId } = receipt
  if (record.recordId !== target.recordId || record.runId !== target.runId ||
      record.version !== target.version + 1 || record.revisionId === target.revisionId) throw stale()
  const saved = await read(ctx.db, record.recordId, record.version)
  if (saved.recordId !== record.recordId || saved.version !== record.version ||
      saved.revisionId !== record.revisionId || saved.runId !== record.runId) throw stale()
  const child = await ctx.db.query(`SELECT 1 FROM revisions r JOIN operations o USING(space_id,operation_id)
    WHERE r.space_id=current_space() AND r.id=$1 AND r.operation_id=$2 AND r.action='edit'
      AND o.route=$3 AND o.result=$4::jsonb AND o.payload->'bindings'=r.field_bindings
      AND o.payload->>'reason'=r.reason AND r.reason=$5`, [record.revisionId, childOperationId, childRoute, record, reason])
  if (!child.rowCount) throw stale()
  checkSession(ctx.actor)
  return record
}

export function disputeField(ctx: Context, body: UpholdInput): Promise<RecordReceipt> {
  return decideField(ctx, 'dispute', body)
}

export function upholdField(ctx: Context, body: UpholdInput): Promise<RecordReceipt> {
  return decideField(ctx, 'uphold', body)
}
