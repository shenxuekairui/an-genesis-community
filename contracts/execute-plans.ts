import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { executedRevision } from './run-samples.ts'

const closed = { additionalProperties: false }
const state = T.Union([T.Literal('running'), T.Literal('ended')])
const group = { minItems: 1, maxItems: 20 }
const pinned = T.Object({
  recordId: id, version: T.Integer({ minimum: 1, maximum: 2147483646 }), revisionId: id,
}, closed)

export const executePlansRequest = T.Object({
  plans: T.Array(pinned, group), confirmedRecordIds: T.Array(id, group), state,
}, closed)
export type ExecutePlansRequest = Static<typeof executePlansRequest>

export const executePlansReceipt = T.Object({
  state, addedRuns: T.Integer({ minimum: 1, maximum: 20 }), rows: T.Array(executedRevision, group),
}, closed)
export type ExecutePlansReceipt = Static<typeof executePlansReceipt>

export function isExecutePlansRequest(input: unknown): input is ExecutePlansRequest {
  if (!Check(executePlansRequest, input)) return false
  const { plans, confirmedRecordIds } = input
  const confirmed = new Set(confirmedRecordIds)
  return plans.length === confirmedRecordIds.length && confirmed.size === plans.length &&
    new Set(plans.map(p => p.revisionId)).size === plans.length &&
    plans.every(p => confirmed.delete(p.recordId))
}

export function isExecutePlansReceipt(input: unknown, request: ExecutePlansRequest): input is ExecutePlansReceipt {
  if (!isExecutePlansRequest(request) || !Check(executePlansReceipt, input) ||
      input.state !== request.state || input.addedRuns !== request.plans.length ||
      input.rows.length !== request.plans.length) return false
  const used = new Set(request.plans.flatMap(p => [p.recordId, p.revisionId]))
  return input.rows.every(({ recordId, revisionId, runId, version }, index) => {
    const pin = request.plans[index]!
    if (pin.recordId !== recordId || pin.version + 1 !== version ||
        used.has(revisionId) || used.has(runId) || revisionId === runId) return false
    used.add(revisionId).add(runId)
    return true
  })
}
