import { isDeepStrictEqual as same } from 'node:util'
import { isAnalysisEvent, type AnalysisEvent } from '../../../contracts/analyses.ts'
import type { FieldVersion } from '../../../contracts/field-definition.ts'
import { isMeasurement, type Measurement } from '../../../contracts/measurements.ts'
import type { RecordReceipt } from '../../../contracts/records.ts'
import { describeSelection } from '../../../contracts/report.ts'
import { buildReportFacts, type AnalysisFact, type RecordFact } from '../reports/facts.ts'
import type { ReportBaseline } from '../reports/history.ts'
import { projectRecord } from '../reports/projection.ts'
import type { BackupRevision } from './restore-records.ts'

type Dated<T> = { snapshot: T, committedAt: string }
export type ReportInventory = {
  records: { revisions: readonly Pick<BackupRevision, 'snapshot' | 'bindings'>[] }
  fields?: readonly { snapshot: FieldVersion }[]
  measurements?: readonly Dated<Measurement>[]
  analysisEvents?: readonly Dated<AnalysisEvent>[]
}
type Revision = Extract<AnalysisEvent, { action: 'revise' }>

function invalid(): never { throw new Error('INVALID_REPORT_FACTS') }

function index<T>(rows: readonly T[], key: (row: T) => string) {
  const entries = new Map(rows.map(row => [key(row), row]))
  if (entries.size !== rows.length) invalid()
  return entries
}

// A selection is an event, not another revision. Each prefix keeps the last
// selection as it was then, even after a later revision or a different choice.
function analysisIndex(rows: readonly Dated<AnalysisEvent>[]) {
  type Prefix = { committedAt: string, latestVersion: number, selected: Revision | null }
  const histories = new Map<string, { revisions: Revision[], prefixes: Prefix[] }>()
  for (const { snapshot: event, committedAt } of rows) {
    if (!isAnalysisEvent(event)) invalid()
    const history = histories.get(event.analysisId) ?? { revisions: [], prefixes: [] }
    const { revisions, prefixes } = history
    if (prefixes.length !== event.baseSequence) invalid()
    let selected = prefixes.at(-1)?.selected ?? null
    if (event.action === 'revise') {
      if (event.version !== revisions.length + 1 || (revisions.length && !same(event.inputs, revisions[0]!.inputs))) invalid()
      revisions.push(event)
    } else selected = revisions[event.version - 1] ?? invalid()
    prefixes.push({ committedAt, latestVersion: revisions.length, selected })
    histories.set(event.analysisId, history)
  }
  return histories
}

// Other K7 validators check complete field, record and lineage histories. This
// extra join checks only the immutable facts each report actually referenced.
export function reportFactCheck(inventory: ReportInventory) {
  const records = index(inventory.records.revisions, r => r.snapshot.revisionId)
  const versions = index(inventory.records.revisions, r => r.snapshot.recordId + '/' + r.snapshot.version)
  const fields = index(inventory.fields ?? [], f => f.snapshot.fieldVersionId)
  const measured = index(inventory.measurements ?? [], m => m.snapshot.measurementId)
  const histories = analysisIndex(inventory.analysisEvents ?? [])

  return ({ snapshot, targets }: ReportBaseline) => {
    const cutoff = Date.parse(snapshot.asOf)
    const scope = new Map<string, RecordReceipt>()
    const codes = new Map<string, string>()
    const selected = new Map<string, Measurement>()
    const facts: RecordFact[] = []
    const analyses: AnalysisFact[] = []
    const references = new Map<string, readonly string[]>()
    for (const { refs } of snapshot.statements) {
      const code = refs[0]
      if (code?.startsWith('A-') && !references.has(code)) references.set(code, refs)
    }

    function at(pin: RecordReceipt) {
      const row = records.get(pin.revisionId) ?? invalid()
      const r = row.snapshot
      if (r.recordId !== pin.recordId || r.version !== pin.version || r.runId !== pin.runId ||
          !(Date.parse(r.modifiedAt) <= cutoff)) invalid()
      return row
    }

    for (const pin of targets) {
      if (pin.kind === 'record') {
        const { record, code } = pin
        const { snapshot: r, bindings = null } = at(record)
        // R is the head at freeze time. M and analysis inputs legitimately
        // cite older revisions. Same-millisecond writes cannot be ordered by
        // the truncated report stamp, so only a strictly earlier successor conflicts.
        const successor = versions.get(r.recordId + '/' + (r.version + 1))
        if (r.mergedInto !== null || (successor && Date.parse(successor.snapshot.modifiedAt) < cutoff)) invalid()
        const definitions = (bindings?.fields ?? []).map(slot => fields.get(slot.fieldVersionId)?.snapshot ?? invalid())
        facts.push(projectRecord(r, {
          recordId: r.recordId, revisionId: r.revisionId, version: r.version, bindings, definitions,
        }))
        scope.set(record.recordId, record)
        codes.set(code, record.recordId)
      } else if (pin.kind === 'measurement') {
        const { snapshot: m, committedAt } = measured.get(pin.measurementId) ?? invalid()
        if (!isMeasurement(m) || !same(m.record, pin.record) || !(Date.parse(committedAt) <= cutoff)) invalid()
        at(pin.record)
        selected.set(pin.measurementId, m)
      } else {
        const { analysisId, sequence, selectedVersion } = pin
        const history = histories.get(analysisId) ?? invalid()
        const prefix = history.prefixes[sequence - 1] ?? invalid()
        const successor = history.prefixes[sequence]
        if ((prefix.selected?.version ?? null) !== selectedVersion || !(Date.parse(prefix.committedAt) <= cutoff) ||
          (successor && Date.parse(successor.committedAt) < cutoff)) invalid()
        const { inputs } = history.revisions[0] ?? invalid()
        const owners = new Set<string>()
        for (const run of inputs.runs) {
          at(run)
          const owner = scope.get(run.recordId)
          if (!owner || owner.runId !== run.runId || owner.version < run.version ||
              (owner.version === run.version && owner.revisionId !== run.revisionId)) invalid()
          owners.add(run.recordId)
        }
        for (const id of inputs.measurementIds) owners.add(selected.get(id)?.record.recordId ?? invalid())
        // UUID order can change after a restore. Retain the original owner
        // order only after proving exact membership, even for an unchosen A.
        const refs = references.get(pin.code) ?? invalid()
        const recordIds = refs.filter(code => code.startsWith('R-')).map(code => codes.get(code) ?? invalid())
        if (recordIds.length !== owners.size || !same(new Set(recordIds), owners)) invalid()
        analyses.push({ analysisId, sequence, selectedVersion, recordIds,
          latestVersion: prefix.latestVersion, selected: prefix.selected })
      }
    }

    // Re-project the original pinned inputs as a check only. Never replace
    // the saved snapshot, recompute the cutoff or query today's visible heads.
    const expected = buildReportFacts({
      title: '实验简报', version: 1, asOf: snapshot.asOf,
      selection: describeSelection(facts.length, snapshot.sourceKind),
      ...(snapshot.sourceKind && { sourceKind: snapshot.sourceKind }),
      records: facts, measurements: [...selected.values()], analyses,
    })
    if (!same(expected.targets, targets) || !same(expected.snapshot, snapshot)) invalid()
  }
}
