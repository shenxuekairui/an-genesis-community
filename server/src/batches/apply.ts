import { randomUUID } from 'node:crypto'
import { Check } from '@sinclair/typebox/value'
import { isNewBatchWrite, type NewBatchWrite } from '../../../contracts/batches.ts'
import { isMeasurement, validReading } from '../../../contracts/measurements.ts'
import { executedRevision, sampleUse } from '../../../contracts/run-samples.ts'
import { isSampleCommand, isSampleEvent } from '../../../contracts/samples.ts'
import { saveMeasurement } from '../lineage/measurements.ts'
import { saveUse } from '../lineage/run-samples.ts'
import { saveSampleEvent } from '../lineage/store.ts'
import { command, create, invalid, stale, type Context } from '../records/store.ts'
import { planBatch } from './preview.ts'
import type { BatchGroup } from './history.ts'

export { isNewBatchWrite, type NewBatchWrite } from '../../../contracts/batches.ts'

// Internal primitive only. The caller owns the account lock, transaction,
// idempotency check and batch/row reservation. Never expose this as a route.
// A child failure must escape the caller's transaction, rolling back every row.
export async function materializeBatch(ctx: Context, input: NewBatchWrite) {
  const snapshot = structuredClone(input)
  if (!isNewBatchWrite(snapshot)) throw invalid()
  const { request, execution } = snapshot
  const { preview, ordinal, readingRun } = await planBatch(ctx.db, request, { operation: ctx.operation, execution })
  if (!preview.canCommit) throw stale()
  const selected = new Set(request.selectedRowIds)
  const targets: BatchGroup['rows'] = []
  const counts = { addedRuns: 0, addedSamples: 0, addedReadings: 0 }

  // Each domain operation must retain its own route and receipt for K7.
  // Mint child keys only after validating the whole selection.
  async function save(route: string, payload: object, work: (child: Context) => Promise<object>) {
    const child = { ...ctx, operation: randomUUID() }
    const value = await command(child, 'POST /api/v1/' + route, payload, () => work(child))
    return { value, operation: child.operation }
  }
  async function startRun(body: string) {
    if (!execution) throw invalid()
    const data = { kind: 'experiment' as const, execution: execution.state, body, confirmExecution: true }
    const { value: run, operation } = await save('records', data, child => create(child, data))
    if (!Check(executedRevision, run) || run.version !== 1) throw new Error('INVALID_BATCH_RUN')
    counts.addedRuns++
    return { run, operation }
  }

  const sharedRun = request.rowKind === 'reading' ? readingRun ?? (await startRun(execution!.body!)).run : undefined
  for (const { rowId, changes } of request.rows) {
    if (!selected.has(rowId)) continue
    if (request.rowKind === 'run' && 'body' in changes) {
      const { run, operation } = await startRun(changes.body)
      const target: BatchGroup['rows'][number] = { rowId, targetId: run.runId, childOperationId: operation }
      if (changes.sample) {
        const data = { run, sample: changes.sample, role: 'input' as const }
        const { value: use } = await save('run-samples', data, child => saveUse(child, data))
        if (!Check(sampleUse, use)) throw new Error('INVALID_BATCH_INPUT')
        target.useEventId = use.eventId
      }
      targets.push(target)
    } else if (request.rowKind === 'sample' && 'state' in changes) {
      const data = { action: 'create' as const, value: changes }
      if (!isSampleCommand(data)) throw invalid()
      const { value: event, operation } = await save('sample-events', data, child => saveSampleEvent(child, data))
      if (!isSampleEvent(event) || event.outputs.length !== 1) throw new Error('INVALID_BATCH_SAMPLE')
      counts.addedSamples++
      targets.push({ rowId, targetId: event.outputs[0]!.sampleId, childOperationId: operation })
    } else if (sharedRun && 'reading' in changes && validReading(changes.reading)) {
      const data = {
        record: sharedRun, label: changes.reading.label, readings: [changes.reading], assets: [],
        ...(changes.sample ? { sample: changes.sample } : {}),
      }
      const { value: measurement, operation } = await save('measurements', data, child => saveMeasurement(child, data))
      if (!isMeasurement(measurement)) throw new Error('INVALID_BATCH_MEASUREMENT')
      counts.addedReadings++
      targets.push({ rowId, targetId: measurement.measurementId, childOperationId: operation })
    } else throw invalid()
  }
  if (counts.addedRuns !== preview.counts.addedRuns || counts.addedSamples !== preview.counts.addedSamples ||
      counts.addedReadings !== preview.counts.addedReadings || targets.length !== selected.size ||
      new Set(targets.map(row => row.targetId)).size !== targets.length) throw new Error('INVALID_BATCH_COUNTS')
  const result = { batchId: request.batchId, rowKind: request.rowKind, counts,
    rows: targets.map(({ rowId, targetId }) => ({ rowId, targetId })) }
  const group = { operationId: ctx.operation, rowCount: targets.length, rows: targets }
  return { result, group, sharedRun, ordinal }
}

export async function applyNewBatchRows(ctx: Context, input: NewBatchWrite) {
  // Continuations must always publish their group in the same transaction.
  if (input?.request?.afterOperationId) throw stale()
  return (await materializeBatch(ctx, input)).result
}
