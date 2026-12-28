import { Equal } from '@sinclair/typebox/value'
import type { RecordDetail, RecordReceipt } from '../../../contracts/records.ts'
import type { AnalysisCommand, AnalysisEvent, AnalysisHistory } from '../../../contracts/analyses.ts'
import type { Measurement, MeasurementCommand } from '../../../contracts/measurements.ts'
import type { SampleUse, SampleUseCommand } from '../../../contracts/run-samples.ts'
import type { SampleState } from '../../../contracts/samples.ts'
import type { RunClient } from './run-client.ts'

export type RunCommand =
  | { kind: 'use', body: SampleUseCommand }
  | { kind: 'measure', body: MeasurementCommand }
  | { kind: 'analyse', body: AnalysisCommand }
export type RunAttempt = {
  command: RunCommand, operationId: string, receipt?: SampleUse | Measurement | AnalysisEvent,
}

export function sampleBinding(record: RecordDetail, sample: SampleState, role: SampleUse['role']): SampleUseCommand {
  const { recordId, revisionId, version, runId } = record
  if (!runId || sample.consumed) throw new Error('INVALID_INPUT')
  return { role, run: { recordId, revisionId, version, runId },
    sample: { sampleId: sample.sampleId, version: sample.version } }
}

async function collect<T>(read: (after: string | null) => Promise<{ items: T[], next: string | null }>) {
  const items: T[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    items.push(...page.items)
    if (page.next && page.next <= (after ?? '')) throw new Error('INVALID_RESPONSE')
    after = page.next
  } while (after)
  return items
}

export async function readRun(client: RunClient, record: RecordDetail, signal: AbortSignal) {
  const id = record.recordId
  const [uses, measurements, summaries] = await Promise.all([
    collect(after => client.uses(id, after, signal)),
    collect(after => client.measurements(id, after, signal)),
    collect(after => client.analyses(id, after, signal)),
  ])
  function checkPin(pin: RecordReceipt) {
    if (pin.recordId !== id || pin.version > record.version ||
        (pin.version === record.version && pin.revisionId !== record.revisionId) ||
        pin.runId !== record.runId) throw new Error('STALE_PREVIEW')
  }
  const bindings = new Map(uses.map(({ use }) => [use.eventId, use]))
  for (const { use } of uses) checkPin(use.run)
  for (const row of measurements) {
    checkPin(row.record)
    if (row.sample?.useEventId) {
      const binding = bindings.get(row.sample.useEventId)
      if (!binding || binding.sample.sampleId !== row.sample.sampleId || binding.sample.version !== row.sample.version ||
          binding.run.version > row.record.version) throw new Error('STALE_PREVIEW')
    }
  }
  const histories: AnalysisHistory[] = []
  for (const head of summaries) {
    const events: AnalysisEvent[] = []
    let after: number | null = null
    do {
      const { items, next, ...snapshot } = await client.history(head.analysisId, after, signal)
      // Never combine two generations if another session edited while paging.
      if (!Equal(head, snapshot) || (next !== null && next <= (after ?? 0))) throw new Error('STALE_PREVIEW')
      events.push(...items)
      after = next
    } while (after)
    const initial = events[0]
    if (events.length !== head.sequence || initial?.action !== 'revise' ||
        !(initial.inputs.runs.some(run => run.recordId === id && run.runId === record.runId) ||
          measurements.some(m => initial.inputs.measurementIds.includes(m.measurementId)))) {
      throw new Error('INVALID_RESPONSE')
    }
    for (const pin of initial.inputs.runs) if (pin.recordId === id) checkPin(pin)
    histories.push({ ...head, items: events, next: null })
  }
  signal.throwIfAborted()
  return { record, uses, measurements, histories }
}

export type RunSnapshot = Awaited<ReturnType<typeof readRun>>

// A lost POST response must be retried with the original body and key. After
// a receipt, including a replayed receipt, only repeat the GETs.
export async function submitRun(client: RunClient, record: RecordDetail, attempt: RunAttempt, signal: AbortSignal) {
  const { command, operationId } = attempt
  if (!attempt.receipt) {
    signal.throwIfAborted()
    attempt.receipt = command.kind === 'use' ? await client.use(command.body, operationId, signal)
      : command.kind === 'measure' ? await client.measure(command.body, operationId, signal)
        : await client.analyse(command.body, operationId, signal)
  }
  signal.throwIfAborted()
  const next = await readRun(client, record, signal)
  const saved = attempt.receipt
  const matched = 'eventId' in saved ? next.uses.some(row => Equal(row.use, saved))
    : 'measurementId' in saved ? next.measurements.some(row => Equal(row, saved))
      : next.histories.some(row => row.items.some(event => Equal(event, saved)))
  if (!matched) throw new Error('INVALID_RESPONSE')
  return next
}
