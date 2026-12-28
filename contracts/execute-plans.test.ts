import { expect, test } from 'vitest'
import { isExecutePlansRequest, isExecutePlansReceipt, type ExecutePlansRequest } from './execute-plans.ts'

const uuid = () => crypto.randomUUID()
const plans = [1, 4].map(version => ({ recordId: uuid(), revisionId: uuid(), version }))
const confirmedRecordIds = plans.map(p => p.recordId).reverse()
const request: ExecutePlansRequest = { state: 'ended', plans, confirmedRecordIds }
const rows = plans.map(({ recordId, version }) => ({ recordId, version: version + 1, runId: uuid(), revisionId: uuid() }))
const receipt = { state: request.state, addedRuns: rows.length, rows }

test('only an exact set of current plan pins and explicit confirmations is accepted', () => {
  expect(isExecutePlansRequest(request)).toBe(true)
  for (const invalid of [
    { plans: [] }, { plans: [plans[0], plans[0]] }, { state: 'planned' },
    { confirmedRecordIds: [confirmedRecordIds[0], confirmedRecordIds[0]] },
    { confirmedRecordIds: [...confirmedRecordIds, uuid()] }, { confirmedRecordIds: [uuid(), uuid()] },
    { plans: [plans[0], { ...plans[1], revisionId: plans[0]!.revisionId }] },
    { plans: [{ ...plans[0], body: '替换正文' }, plans[1]] }, { plans: [{ ...plans[0], version: 2147483647 }, plans[1]] },
  ]) expect(isExecutePlansRequest({ ...request, ...invalid })).toBe(false)
})

test('receipts must match each selected version in order with a distinct new run and revision', () => {
  expect(isExecutePlansReceipt(receipt, request)).toBe(true)
  for (const invalid of [
    { state: 'running' }, { addedRuns: 1 }, { rows: [...rows].reverse() }, { rows: rows.slice(0, 1) },
    ...[{ runId: rows[0]!.runId }, { revisionId: rows[0]!.revisionId }, { revisionId: plans[0]!.revisionId },
      { runId: plans[1]!.recordId }, { version: 4 }, { version: 6 }, { runId: undefined }]
      .map(change => ({ rows: [rows[0], { ...rows[1], ...change }] })),
  ]) expect(isExecutePlansReceipt({ ...receipt, ...invalid }, request)).toBe(false)
})
