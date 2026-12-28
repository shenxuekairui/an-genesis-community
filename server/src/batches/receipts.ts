import { isDeepStrictEqual as same } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import { isNewBatchWrite, previewCounts, validBatchChange } from '../../../contracts/batches.ts'
import { recordDetail } from '../../../contracts/records.ts'
import { isSampleEvent } from '../../../contracts/samples.ts'
import { isBatchCreation, type BatchGroup, type BatchHistory } from './history.ts'

type Receipt = { route: string | null, payload: unknown, result: unknown }
type Fact = Receipt & { snapshot: unknown }
export type StoredGroup = Omit<BatchHistory, 'groups'> & BatchGroup & Receipt & {
  ordinal: number, local: boolean, mixed: boolean, anchor: Fact | null,
  facts: (Fact & { usage: Fact | null })[] | null,
}

export function corrupt(): never { throw new Error('INVALID_BATCH_LEDGER') }

function receipt(fact: Fact, route: string, payload: object, result: object) {
  if (fact.route !== 'POST /api/v1/' + route || !same(fact.payload, payload) || !same(fact.result, result)) corrupt()
}

function runReceipt(fact: Fact, body: string, state: string) {
  const s = fact.snapshot
  if (!Check(recordDetail, s) || !isBatchCreation(s) ||
      s.body !== body || s.execution !== state) corrupt()
  const pin = { recordId: s.recordId, revisionId: s.revisionId, runId: s.runId, version: 1 }
  receipt(fact, 'records', { kind: 'experiment', execution: state, body, confirmExecution: true }, pin)
  return pin
}

// Reconstruct each selected command from the original request. Neither the
// operation result nor a matching row count proves that it wrote this fact.
export function checkReceipt(stored: StoredGroup) {
  const { batchId, rowKind, rows, payload, result, facts, readingRun, anchor } = stored
  if (stored.mixed || stored.rowCount !== rows.length) corrupt()
  if (!stored.local) {
    // Restored groups keep private historical IDs but no replay authority.
    if (stored.route !== null || facts !== null || anchor?.route != null) corrupt()
    return
  }
  if (stored.route !== 'POST /api/v1/batches' || !isNewBatchWrite(payload) ||
      payload.request.batchId !== batchId || payload.request.rowKind !== rowKind ||
      !facts || facts.length !== rows.length) corrupt()
  const { execution, request } = payload
  const selected = new Set(request.selectedRowIds)
  const submitted = request.rows.filter(row => selected.has(row.rowId))
  const counts = previewCounts(rowKind, rows.length, stored.ordinal > 1)
  if (submitted.length !== rows.length || !same(result, { batchId, rowKind, counts,
    rows: rows.map(({ rowId, targetId }) => ({ rowId, targetId })) })) corrupt()
  if (rowKind === 'reading' && (!anchor || !readingRun ||
      !same(runReceipt(anchor, execution!.body!, execution!.state), readingRun))) corrupt()
  for (const [i, { rowId, targetId, useEventId }] of rows.entries()) {
    const { changes, rowId: source } = submitted[i]!
    const fact = facts[i]!
    if (rowId !== source || !validBatchChange(rowKind, changes)) corrupt()
    if (rowKind === 'run' && 'body' in changes) {
      const run = runReceipt(fact, changes.body, execution!.state)
      if (run.runId !== targetId || !!changes.sample !== !!useEventId) corrupt()
      if (changes.sample) {
        const data = { run, sample: changes.sample, role: 'input' }
        const use = { ...data, eventId: useEventId }
        if (!fact.usage || !same(fact.usage.snapshot, use)) corrupt()
        receipt(fact.usage, 'run-samples', data, use)
      }
    } else if (rowKind === 'sample' && 'state' in changes) {
      const data = { action: 'create', value: changes }
      const event = fact.snapshot
      if (!isSampleEvent(event) || !same(event.command, data) || event.outputs.length !== 1 ||
          event.outputs[0]!.sampleId !== targetId) corrupt()
      receipt(fact, 'sample-events', data, event)
    } else if (rowKind === 'reading' && 'reading' in changes) {
      const data = { record: readingRun, label: changes.reading.label, readings: [changes.reading], assets: [],
        ...(changes.sample ? { sample: changes.sample } : {}) }
      const reading = { ...data, measurementId: targetId }
      if (!same(fact.snapshot, reading)) corrupt()
      receipt(fact, 'measurements', data, reading)
    } else corrupt()
  }
  return payload
}
