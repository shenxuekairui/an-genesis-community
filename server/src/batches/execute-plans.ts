import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import {
  isExecutePlansReceipt, isExecutePlansRequest, type ExecutePlansReceipt, type ExecutePlansRequest,
} from '../../../contracts/execute-plans.ts'
import { executedRevision } from '../../../contracts/run-samples.ts'
import { Failure } from '../identity/service.ts'
import { command, invalid, patch, stale, type Context } from '../records/store.ts'

// The route has already acquired the account lock and checked the parent
// operation for replay. Validate the complete set before creating any child.
export async function executePlans(ctx: Context, input: ExecutePlansRequest): Promise<ExecutePlansReceipt> {
  const request = structuredClone(input)
  if (!isExecutePlansRequest(request)) throw invalid()
  const { plans, state } = request
  const eligible = await ctx.db.query(`SELECT r.id
    FROM jsonb_to_recordset($1::jsonb) AS p("recordId" uuid, version integer, "revisionId" uuid)
    JOIN records r ON r.space_id=current_space() AND (r.id,r.version)=(p."recordId",p.version)
    JOIN revisions v ON (v.space_id,v.record_id,v.version,v.id)=(r.space_id,r.id,r.version,p."revisionId")
    WHERE r.version<2147483647 AND v.snapshot=r.snapshot AND NOT is_trashed('record',r.id)
      AND r.snapshot @> '{"kind":"plan","execution":"planned","mergedInto":null}'::jsonb
      AND r.snapshot->'mergedIds'='[]'::jsonb AND NOT (r.snapshot ? 'runId')
      AND NOT EXISTS (SELECT FROM runs x WHERE (x.space_id,x.record_id)=(r.space_id,r.id))
      -- Restored history retains private operation IDs without replayable receipts.
      AND NOT EXISTS (SELECT FROM revisions WHERE space_id=current_space() AND operation_id=$2)
      AND NOT EXISTS (SELECT FROM batch_groups WHERE space_id=current_space() AND operation_id=$2)
      AND NOT EXISTS (SELECT FROM batch_rows WHERE space_id=current_space() AND child_operation_id=$2)`,
  [JSON.stringify(plans), ctx.operation])
  if (eligible.rowCount !== plans.length) throw stale()

  const rows: ExecutePlansReceipt['rows'] = []
  for (const { recordId, version } of plans) {
    // K7 requires one edit per operation. The ordinary PATCH preserves the
    // exact previous bindings, including planned values and their roles.
    const child = { ...ctx, operation: randomUUID() }
    const data = { baseVersion: version, changes: { execution: state, confirmExecution: true } }
    const value = await command(child, 'PATCH /api/v1/records/' + recordId, data, async () => {
      try {
        return await patch(child, recordId, data)
      } catch (error) {
        // A previously valid link or source may now be unavailable. Abort
        // the whole transaction without revealing which plan was inaccessible.
        if (error instanceof Failure && [400, 404, 409].includes(error.status)) throw stale()
        throw error
      }
    })
    if (!Check(executedRevision, value)) throw new Error('INVALID_PLAN_EXECUTION')
    rows.push(value)
  }
  const receipt = { state, addedRuns: rows.length, rows }
  if (!isExecutePlansReceipt(receipt, request)) throw new Error('INVALID_PLAN_EXECUTION')
  return receipt
}

// Child PATCH keys are retired independently on permanent erasure. Replays
// must not return the former parent receipt for a no-longer-existing revision.
// Check the immutable history, not today's head (a run may have ended since).
export async function verifyExecutedPlans(ctx: Context, input: ExecutePlansRequest, result: object) {
  if (!isExecutePlansReceipt(result, input)) throw new Failure(409, 'OPERATION_REUSED')
  const found = await ctx.db.query(`SELECT v.id
    FROM jsonb_to_recordset($1::jsonb) AS p("recordId" uuid, version integer, "revisionId" uuid, "runId" uuid)
    JOIN revisions v ON (v.space_id,v.record_id,v.version,v.id)=(current_space(),p."recordId",p.version,p."revisionId")
    WHERE v.snapshot->>'runId'=p."runId"::text AND v.snapshot->>'execution'=$2`,
  [JSON.stringify(result.rows), result.state])
  if (found.rowCount !== result.rows.length) throw new Failure(409, 'OPERATION_REUSED')
}
