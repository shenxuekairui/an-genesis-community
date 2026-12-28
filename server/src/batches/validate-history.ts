import { validBatchChange } from '../../../contracts/batches.ts'
import { validReading } from '../../../contracts/measurements.ts'
import type { RecordReceipt } from '../../../contracts/records.ts'
import { isSampleEvent, type SampleRef } from '../../../contracts/samples.ts'
import type { Inventory } from '../recovery/recovery-inventory.ts'
import { isBatchCreation, type BatchHistory } from './history.ts'

function invalid(): never { throw new Error('INVALID_BATCH_HISTORY') }

function reserve(ids: Set<string>, id: string) {
  if (ids.has(id)) invalid()
  ids.add(id)
}

function index<T>(rows: readonly T[], key: (row: T) => string | undefined) {
  const result = new Map<string, T>()
  for (const row of rows) {
    const id = key(row)
    if (id === undefined) continue
    if (result.has(id)) invalid()
    result.set(id, row)
  }
  return result
}

function sameRun(a: RecordReceipt, b: RecordReceipt) {
  return a.recordId === b.recordId && a.version === b.version &&
    a.revisionId === b.revisionId && a.runId === b.runId
}

// Ordinals describe the state just after each event. A consumed version
// closes its predecessor's interval without opening a new one.
function sampleAvailability(events: NonNullable<Inventory['sampleEvents']>) {
  const intervals = new Map<string, { start: number, end: number }>()
  for (const [ordinal, event] of events.entries()) {
    for (const { sampleId, version, consumed } of event.snapshot.outputs) {
      const previous = intervals.get(sampleId + '/' + (version - 1))
      if (previous) previous.end = ordinal
      if (!consumed) intervals.set(sampleId + '/' + version, { start: ordinal, end: events.length })
    }
  }
  return (s: SampleRef) => intervals.get(s.sampleId + '/' + s.version) ?? invalid()
}

function checkHistory(batches: readonly BatchHistory[], inventory: Inventory) {
  // Later edits, transfers and consumption must not replace the original pins.
  const runs = index(inventory.records.revisions, r => r.snapshot.version === 1 ? r.snapshot.runId : undefined)
  const samples = index(inventory.sampleEvents ?? [], e =>
    e.snapshot.command.action === 'create' ? e.snapshot.outputs[0]?.sampleId : undefined)
  const uses = index(inventory.runSamples ?? [], u => u.snapshot.eventId)
  const measurements = index(inventory.measurements ?? [], m => m.snapshot.measurementId)
  const availability = sampleAvailability(inventory.sampleEvents ?? [])

  function originalRun(id: string) {
    const revision = runs.get(id) ?? invalid()
    const s = revision.snapshot
    if (revision.action !== 'create' || revision.reason !== null || revision.undoes !== null ||
        revision.restores !== null || revision.evidence.length || revision.bindings !== undefined ||
        !isBatchCreation(s) || !validBatchChange('run', { body: s.body })) invalid()
    return revision
  }

  const batchIds = new Set<string>()
  const operations = new Set<string>()
  const targets = new Set<string>()
  for (const { batchId, rowKind, readingRun, groups } of batches) {
    reserve(batchIds, batchId)
    if (!groups.length || (rowKind === 'reading') !== (readingRun !== undefined)) invalid()
    let anchorAuthor: string | undefined
    if (readingRun) {
      reserve(targets, readingRun.runId)
      const anchor = originalRun(readingRun.runId)
      if (!sameRun(anchor.snapshot, readingRun)) invalid()
      anchorAuthor = anchor.authorId
    }
    const rowIds = new Set<string>()
    let lastCreation = -1
    let earliest = 0
    // Undo walks the tail backwards. Keep every creation pin, including
    // compensated rows, but never allow a live group after an undone one.
    const undoKeys: string[] = []
    for (const { operationId, undoOperationId, rows, rowCount } of groups) {
      reserve(operations, operationId)
      if (undoOperationId !== undefined) {
        reserve(operations, undoOperationId)
        undoKeys.push(undoOperationId)
      } else if (undoKeys.length) invalid()
      if (batchId === operationId || rowCount !== rows.length || rowCount < 1 || rowCount > 5000) invalid()
      let author = anchorAuthor
      let execution: string | undefined
      // One atomic group needs a common snapshot. Carry its earliest
      // possible ordinal forward, allowing later groups to reuse that state.
      let end = Infinity
      function requireAvailable(sample: SampleRef) {
        const interval = availability(sample)
        earliest = Math.max(earliest, interval.start)
        end = Math.min(end, interval.end)
        if (earliest >= end) invalid()
      }
      function child<T extends { operationId: string, authorId: string }>(item: T | undefined, operationId: string): T {
        if (!item || item.operationId !== operationId) invalid()
        author ??= item.authorId
        if (author !== item.authorId) invalid()
        return item
      }
      for (const [position, { rowId, targetId, childOperationId, useEventId }] of rows.entries()) {
        if (rowId === batchId || rowId === operationId || (rowKind !== 'run' && useEventId !== undefined)) invalid()
        reserve(rowIds, rowId)
        reserve(operations, childOperationId)
        reserve(targets, targetId)
        if (rowKind === 'run') {
          const s = child(originalRun(targetId), childOperationId).snapshot
          execution ??= s.execution
          if (execution !== s.execution) invalid()
          if (useEventId !== undefined) {
            const use = uses.get(useEventId) ?? invalid()
            if (use.authorId !== author || use.snapshot.role !== 'input' || !sameRun(use.snapshot.run, s)) invalid()
            requireAvailable(use.snapshot.sample)
          }
        } else if (rowKind === 'sample') {
          const s = child(samples.get(targetId), childOperationId).snapshot
          if (!isSampleEvent(s) || s.outputs[0]?.version !== 1) invalid()
          const ordinal = availability(s.outputs[0]).start
          if (position === 0 ? ordinal <= lastCreation : ordinal !== lastCreation + 1) invalid()
          lastCreation = ordinal
        } else {
          const s = child(measurements.get(targetId), childOperationId).snapshot
          if (!readingRun || !sameRun(s.record, readingRun) ||
              s.assets.length || s.readings.length !== 1 || !validReading(s.readings[0]) ||
              s.label !== s.readings[0].label || s.sample?.useEventId !== undefined) invalid()
          if (s.sample) requireAvailable(s.sample)
        }
      }
    }
    if (undoKeys.some(key => key === batchId || rowIds.has(key))) invalid()
  }
}

export function validateBatchHistory(batches: readonly BatchHistory[], inventory: Inventory): void {
  try {
    if (batches.length) checkHistory(batches, inventory)
  } catch { invalid() }
}
