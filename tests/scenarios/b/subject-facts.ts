import assert from 'node:assert/strict'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { TraceRef, TraceSnapshot } from '../../../contracts/trace.ts'

// Compute from user-visible facts. Do not trust preview counts, receipt totals,
// server counts or the number of times a workflow cites the same execution.
export function executionIds(records: readonly RecordDetail[]) {
  const seen = new Set<string>(), runs = new Set<string>()
  for (const record of records) {
    assert(!seen.has(record.recordId), 'DUPLICATE_RECORD')
    seen.add(record.recordId)
    const executed = (record.kind === 'experiment' || record.kind === 'plan') &&
      ['running', 'ended', 'aborted'].includes(record.execution)
    if (!executed) assert.equal(record.runId, undefined, 'UNEXPECTED_RUN')
    else {
      assert(record.runId, 'MISSING_RUN')
      runs.add(record.runId)
    }
  }
  return runs
}

export const ref = (kind: TraceRef['kind'], id: string, version = 1): TraceRef => ({ kind, id, version })

// For a single-input leg, check identity, role, orientation AND version. Merely
// finding both endpoint labels would pass with a crossed pair of specimens.
export function singleParent(graph: TraceSnapshot, from: TraceRef, to: TraceRef, role: string) {
  assert(!graph.truncated, 'INCOMPLETE_TRACE')
  const edges = graph.edges.filter(edge => edge.role === role && edge.from.kind === from.kind &&
    edge.to.kind === to.kind && edge.to.id === to.id && edge.to.version === to.version)
  assert.deepEqual(edges.map(edge => edge.from), [from], 'WRONG_TRACE_PARENT')
}
