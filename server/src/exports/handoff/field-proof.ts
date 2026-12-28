import { isDeepStrictEqual as same } from 'node:util'
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { id } from '../../../../contracts/identity.ts'
import type { FieldGrant, HandoffFieldChoice } from '../../../../contracts/handoff-fields.ts'
import type { BindingDetail } from '../../../../contracts/record-bindings.ts'
import { recordDetail, recordReceipt, type RecordDetail, type RecordReceipt } from '../../../../contracts/records.ts'
import { upholdInput } from '../../../../contracts/review-uphold.ts'
import { bindingDetails } from '../../fields/revisions.ts'
import { invalid, missing, type Access } from '../../records/store.ts'
import { projectFieldEvidence, type FieldPicker, type FieldReviewProof, type HandoffField } from './field-evidence.ts'
import { sourceKey } from './scope-selection.ts'
import type { HandoffScope } from './scope.ts'

// The selection is the server's post-cut resolver. Check membership at the
// original step positions and the exact workflow cutoff again, without
// loading a record head or the field group of a discarded revision.
const pinned = `SELECT r.id AS "revisionId",
    CASE WHEN r.field_bindings IS NOT NULL THEN r.snapshot END AS snapshot
  FROM jsonb_to_recordset($1::jsonb) AS p(record_id uuid,version int,revision_id uuid)
  JOIN revisions r ON r.space_id=current_space()
    AND (r.record_id,r.version,r.id)=(p.record_id,p.version,p.revision_id)
  WHERE current_user='eln_app' AND current_space()=$2::uuid AND EXISTS (
    SELECT FROM space_authors WHERE space_id=current_space() AND account_id=$3)
    AND NOT is_trashed('record',r.record_id) AND r.snapshot->>'kind'<>'discussion'
    AND EXISTS (SELECT FROM workflow_pins w JOIN workflow_versions v USING(space_id,workflow_id,version)
      WHERE w.space_id=r.space_id AND w.workflow_id=$4 AND w.version=$5 AND w.step_order=ANY($6::int[])
        AND v.committed_at=$7::timestamptz AND (w.record_id,w.record_version)=(r.record_id,r.version))`

// Only the edit at the pin, or the exact edit it reversed, may have a
// parent review. Match either key to catch contradictory receipts. A normal
// K3 patch or a K7 import with no parent must not acquire a review label.
// Keep child payloads and the undo reason inside SQL.
const reviews = `SELECT p.id AS "revisionId",p.action,p.undoes,
    e.operation_id AS "operationId",e.reason,e.snapshot AS edit,b.snapshot AS before,
    o.route,o.payload,o.result,
    (e.action='edit' AND e.undoes IS NULL AND e.restores IS NULL AND p.restores IS NULL
      AND e.author_id=$2 AND p.author_id=$2 AND o.operation_id<>e.operation_id
      AND c.route='PATCH /api/v1/records/' || e.record_id::text AND c.result=o.result->'record'
      AND c.payload=jsonb_build_object('baseVersion',e.version-1,'bindings',e.field_bindings,'reason',e.reason)
      AND (e.snapshot - '{version,revisionId,modifiedAt}'::text[])=(b.snapshot - '{version,revisionId,modifiedAt}'::text[])
    ) AS "childValid",
    (p.action IN ('undo','compensate') AND p.undoes=e.id AND p.version>e.version
      AND u.route='POST /api/v1/revisions/' || e.id::text || '/undo'
      AND u.payload->'baseVersion'=to_jsonb(p.version-1) AND u.payload->>'reason'=p.reason
      AND u.payload->>'preview' ~ '^[a-f0-9]{64}$' AND u.payload->>'preview'=u.result->>'preview'
      AND u.result->'blocked'='null'::jsonb AND u.result->'compensationRequired'=to_jsonb(p.action='compensate')
      AND (p.action='undo' OR u.payload->'confirmCompensation'='true'::jsonb)
      AND u.result->'targets'=jsonb_build_array(jsonb_build_object('id',p.record_id,'baseVersion',p.version-1))
      AND u.result->'items'=jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
        'recordId',p.record_id,'revisionId',p.id,'version',p.version,'runId',p.snapshot->>'runId')))
      AND a.field_bindings=e.field_bindings
      AND (p.snapshot - '{version,revisionId,modifiedAt}'::text[])=(a.snapshot - '{version,revisionId,modifiedAt}'::text[])
    ) AS "undoValid"
  FROM revisions p
  JOIN revisions e ON (e.space_id,e.record_id,e.id)=(p.space_id,p.record_id,coalesce(p.undoes,p.id))
  JOIN operations o ON o.space_id=e.space_id AND o.route IN ('POST /api/v1/review/dispute','POST /api/v1/review/uphold')
    AND (o.result->>'childOperationId'=e.operation_id::text OR o.result#>>'{record,revisionId}'=e.id::text)
  LEFT JOIN operations c ON (c.space_id,c.operation_id)=(e.space_id,e.operation_id)
  LEFT JOIN revisions b ON (b.space_id,b.record_id,b.version)=(e.space_id,e.record_id,e.version-1)
  LEFT JOIN operations u ON p.undoes IS NOT NULL AND (u.space_id,u.operation_id)=(p.space_id,p.operation_id)
  LEFT JOIN revisions a ON p.undoes IS NOT NULL AND (a.space_id,a.record_id,a.version)=(p.space_id,p.record_id,p.version-1)
  WHERE p.space_id=current_space() AND p.id=ANY($1::uuid[])`

type ReviewRow = {
  revisionId: string, action: string, undoes: string | null, operationId: string, reason: string | null,
  edit: unknown, before: unknown, route: string, payload: unknown, result: unknown,
  childValid: boolean | null, undoValid: boolean | null,
}
const closed = { additionalProperties: false }
const parentInput = T.Object({
  target: recordReceipt, fieldVersionId: id, evidence: upholdInput.properties.evidence,
  reasonHash: T.String({ pattern: '^[a-f0-9]{64}$' }),
}, closed)
const parentResult = T.Object({ record: recordReceipt, childOperationId: id }, closed)

function receipt({ recordId, revisionId, version, runId }: RecordReceipt) {
  return { recordId, revisionId, version, ...(runId && { runId }) }
}

// Several selected revisions can use the same before/edit pair. Resolve it
// once in this transaction and never reuse it for another snapshot.
function bindingsFor(db: PoolClient) {
  const seen = new Map<string, { snapshot: RecordDetail, fields: BindingDetail }>()
  return async (snapshot: RecordDetail) => {
    const prior = seen.get(snapshot.revisionId)
    if (prior) {
      if (!same(prior.snapshot, snapshot)) throw missing()
      return prior.fields
    }
    const fields = await bindingDetails(db, snapshot)
    if (!fields.bindings) throw missing()
    seen.set(snapshot.revisionId, { snapshot, fields })
    return fields
  }
}

async function assemble(
  read: ReturnType<typeof bindingsFor>, row: ReviewRow, selected: RecordDetail,
): Promise<FieldReviewProof> {
  const { action, undoes, operationId, reason, edit, before, route, payload, result } = row
  if (row.childValid !== true || !reason?.trim() ||
      (route !== 'POST /api/v1/review/dispute' && route !== 'POST /api/v1/review/uphold') ||
      !Check(parentInput, payload) || !Check(parentResult, result) || result.childOperationId !== operationId ||
      !Check(recordDetail, edit) || !Check(recordDetail, before) || !same(payload.target, receipt(before)) ||
      !same(result.record, receipt(edit)) || edit.recordId !== selected.recordId || edit.kind !== selected.kind ||
      before.recordId !== edit.recordId || before.kind !== edit.kind || before.version + 1 !== edit.version) throw missing()
  let undo: FieldReviewProof['undo']
  if (action === 'undo' || action === 'compensate') {
    if (row.undoValid !== true || undoes !== edit.revisionId || edit.version >= selected.version) throw missing()
    undo = { action, undoes, record: receipt(selected) }
  } else if (action !== 'edit' || undoes !== null || !same(edit, selected)) throw missing()

  return {
    route, payload, result, before: await read(before),
    edit: { action: 'edit', operationId, reason, fields: await read(edit) },
    ...(undo && { undo }),
  }
}

// Call immediately after readHandoffScope under the same account lock and
// business RLS transaction. Optional quantity grants are server-owned pairs
// of revisionId -> fieldVersionId. Never accept a scope or grants from HTTP.
// The only return value is the public projection, never a proof or a reason.
export async function readHandoffFieldEvidence(
  { db, actor }: Pick<Access, 'db' | 'actor'>, scope: HandoffScope,
  quantities: ReadonlyMap<string, string> = new Map(),
  picker?: (record: string, version: number) => FieldPicker | undefined,
): Promise<HandoffField[]> {
  const pins = scope.bindings()
  const { process } = scope.projection
  if (pins.asOf !== process.asOf || pins.version !== process.version || pins.records.length !== process.records.length) {
    throw missing()
  }
  const selected = pins.records.flatMap((pin, i) => {
    const record = process.records[i]
    if (!record || record.code !== pin.code || record.version !== pin.version) throw missing()
    if (record.kind === 'discussion') return []
    const pick = picker?.(pin.selectionCode, pin.version)
    if (picker && !pick) return []
    const { code, version, kind, evidence } = record
    return [{ pin, pick, projected: { code, version, kind, evidence: structuredClone(evidence) },
      includeQuantity: quantities.get(pin.revisionId) }]
  })
  if (!selected.length) return []
  const keys = selected.map(({ pin }) => ({ record_id: pin.recordId, version: pin.version, revision_id: pin.revisionId }))
  const { rows } = await db.query<{ revisionId: string, snapshot: unknown }>(pinned,
    [JSON.stringify(keys), actor.spaceId, actor.id, pins.workflowId, pins.version, pins.stepOrders, pins.asOf])
  const found = new Map(rows.map(row => [row.revisionId, row.snapshot]))
  if (found.size !== keys.length || rows.length !== keys.length) throw missing()
  const bound = selected.flatMap(item => {
    const { pin, projected } = item
    const original = found.get(pin.revisionId)
    if (original === null) return []
    if (!Check(recordDetail, original) || !same(receipt(original), receipt(pin)) || original.kind !== projected.kind) {
      throw missing()
    }
    return [{ ...item, original }]
  })
  if (!bound.length) return []
  const ids = bound.map(({ pin }) => pin.revisionId)
  const history = await db.query<ReviewRow>(reviews, [ids, actor.id])
  const proofs = new Map(history.rows.map(row => [row.revisionId, row]))
  if (proofs.size !== history.rows.length) throw missing()

  // selectScope excludes sources by exact (id, version) across the package.
  // Retain only this record's own references in order, never its events.
  const allowed = new Map(pins.sources.map(ref => [sourceKey(ref), ref]))
  const manifest = scope.projection.sources
  if (allowed.size !== pins.sources.length || manifest.length !== pins.sources.length ||
      pins.sources.some(({ code, version }, i) => manifest[i]?.code !== code || manifest[i]?.version !== version)) {
    throw missing()
  }
  const read = bindingsFor(db)
  const content: HandoffField[] = []
  for (const { pin, pick, original, projected, includeQuantity } of bound) {
    const fields = await read(original)
    const row = proofs.get(pin.revisionId)
    const review = row && await assemble(read, row, original)
    proofs.delete(pin.revisionId)
    const sourceRefs = original.sourceRefs.filter(ref => allowed.has(sourceKey(ref)))
    const sources = [...new Set(sourceRefs.map(sourceKey))].map(key => allowed.get(key)!)
    const retained = { ...receipt(original), kind: original.kind, sourceRefs }
    const result = projectFieldEvidence({ pin, fields, projected, retained, sources,
      ...(review && { review }), ...(includeQuantity && { includeQuantity }) }, pick)
    content.push(...result.content)
  }
  if (proofs.size) throw missing()
  return content
}

export async function fieldChoices(ctx: Pick<Access, 'db' | 'actor'>, scope: HandoffScope) {
  const choices: HandoffFieldChoice[] = []
  await readHandoffFieldEvidence(ctx, scope, undefined, record => (slot, field, canShareQuantity) => {
    if (field.record !== record) throw missing()
    choices.push({ ...field, slot, canShareQuantity })
    return 'omit'
  })
  return choices
}

export async function selectedFields(ctx: Pick<Access, 'db' | 'actor'>, scope: HandoffScope, grants: FieldGrant[]) {
  const requests = new Map<string, Map<number, boolean>>()
  const key = (record: string, version: number) => record + '/' + version
  for (const { record, version, slot, quantity } of grants) {
    const id = key(record, version)
    const slots = requests.get(id) ?? new Map<number, boolean>()
    if (slots.has(slot)) throw invalid()
    slots.set(slot, quantity)
    requests.set(id, slots)
  }
  const result = await readHandoffFieldEvidence(ctx, scope, undefined, (record, version) => {
    const slots = requests.get(key(record, version))
    if (!slots) return
    return (slot, _field, eligible) => {
      const requested = slots.get(slot)
      if (requested === undefined) return 'omit'
      if (requested && !eligible) throw invalid()
      return requested ? 'quantity' : 'status'
    }
  })
  // Fail the whole selection if even one slot or required citation vanished.
  if (result.length !== grants.length) throw invalid()
  return result
}
