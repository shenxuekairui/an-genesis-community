import { isDeepStrictEqual as same } from 'node:util'
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { AnalysisEvent } from '../../../contracts/analyses.ts'
import { id } from '../../../contracts/identity.ts'
import { recordReceipt, type RecordReceipt } from '../../../contracts/records.ts'
import { isReportSnapshot } from '../../../contracts/report.ts'
import { bindingDetails } from '../fields/revisions.ts'
import { analysisDetail } from '../lineage/analyses.ts'
import { readMeasurement } from '../lineage/measurements.ts'
import { missing, read, type Access } from '../records/store.ts'
import { projectRecord } from './projection.ts'
import type { readReportFacts } from './read.ts'

export type ReportBaseline = Pick<Awaited<ReturnType<typeof readReportFacts>>, 'snapshot' | 'targets'>
export type ReportTarget = ReportBaseline['targets'][number]
type AnalysisPin = Extract<ReportTarget, { kind: 'analysis' }>
type AnalysisRevision = Extract<AnalysisEvent, { action: 'revise' }>
const closed = { additionalProperties: false }
const code = T.String()
const version = recordReceipt.properties.version
const pins = T.Array(T.Union([
  T.Object({ code, kind: T.Literal('record'), record: recordReceipt }, closed),
  T.Object({ code, kind: T.Literal('measurement'), measurementId: id, record: recordReceipt }, closed),
  T.Object({ code, kind: T.Literal('analysis'), analysisId: id, sequence: version,
    selectedVersion: T.Union([version, T.Null()]) }, closed),
]), { minItems: 1, maxItems: 4096 })

function covered(head: RecordReceipt | undefined, input: RecordReceipt) {
  return head && head.recordId === input.recordId && head.runId === input.runId &&
    (head.version === input.version ? head.revisionId === input.revisionId :
      head.version > input.version && head.revisionId !== input.revisionId)
}

// Structural check for the private pair, not a way to accept a client snapshot.
// K7 must additionally check every target against its own revision inventory.
export function isReportBaseline(value: unknown): value is ReportBaseline {
  if (!value || typeof value !== 'object' || !('snapshot' in value) || !('targets' in value) ||
      Object.keys(value).length !== 2) return false
  const { snapshot, targets } = value
  if (!isReportSnapshot(snapshot) || snapshot.version !== 1 || !Check(pins, targets) ||
      targets.length !== snapshot.citations.length) return false
  const records = new Map<string, RecordReceipt>()
  const measurements = new Set<string>()
  const analyses = new Set<string>()
  for (const [i, pin] of targets.entries()) {
    const citation = snapshot.citations[i]!
    if (citation.code !== pin.code) return false
    if (pin.kind === 'analysis') {
      if (analyses.has(pin.analysisId) || pin.code !== 'A-' + (analyses.size + 1) ||
          citation.version !== pin.sequence || citation.analysisVersion !== (pin.selectedVersion ?? undefined) ||
          (pin.selectedVersion !== null && pin.selectedVersion >= pin.sequence)) return false
      analyses.add(pin.analysisId)
    } else {
      if (citation.analysisVersion !== undefined || analyses.size) return false
      const record = pin.record
      if (pin.kind === 'record') {
        if (measurements.size || records.has(record.recordId) || pin.code !== 'R-' + (records.size + 1) ||
            citation.version !== record.version) return false
        records.set(record.recordId, record)
      } else {
        if (!covered(records.get(record.recordId), record) || measurements.has(pin.measurementId) ||
            pin.code !== 'M-' + (measurements.size + 1) || citation.version !== 1) return false
        measurements.add(pin.measurementId)
      }
    }
  }
  return records.size > 0 && records.size <= 100
}

// Use the same ordered transformation for K7 remapping and stable evidence
// refs. Identity-looking user text and the local R/M/A citation codes stay put.
export function mapReportTargets(targets: readonly ReportTarget[],
  ref: (kind: 'record' | 'revision' | 'run' | 'measurement' | 'analysis', id: string) => string): ReportTarget[] {
  return targets.map(pin => {
    if (pin.kind === 'analysis') return { ...pin, analysisId: ref('analysis', pin.analysisId) }
    const r = pin.record
    const record = { recordId: ref('record', r.recordId), revisionId: ref('revision', r.revisionId),
      version: r.version, ...(r.runId && { runId: ref('run', r.runId) }) }
    return pin.kind === 'measurement' ? { ...pin, measurementId: ref('measurement', pin.measurementId), record } :
      { ...pin, record }
  })
}

type Db = Access['db']

async function recordAt(db: Db, pin: RecordReceipt) {
  const row = await read(db, pin.recordId, pin.version)
  if (row.recordId !== pin.recordId || row.version !== pin.version ||
      row.revisionId !== pin.revisionId || row.runId !== pin.runId) throw missing()
  return row
}

async function measurementAt(db: Db, pin: Extract<ReportTarget, { kind: 'measurement' }>) {
  const m = await readMeasurement(db, pin.measurementId)
  if (!same(m.record, pin.record)) throw missing()
  await recordAt(db, pin.record)
  return m
}

// Count decisions as events, not revisions. The live page summary may
// already describe a later selection. Retain just the requested revision.
async function analysisAt(db: Db, pin: AnalysisPin) {
  let after = 0
  let latest = 0
  let choice: number | null = null
  let chosen: AnalysisRevision | undefined
  let inputs: AnalysisRevision['inputs'] | undefined
  while (after < pin.sequence) {
    const page = await analysisDetail(db, pin.analysisId, {
      limit: String(Math.min(100, pin.sequence - after)), ...(after && { after: String(after) }),
    })
    if (!page.items.length || page.sequence < pin.sequence) throw missing()
    for (const event of page.items) {
      if (event.sequence !== ++after || event.analysisId !== pin.analysisId) throw missing()
      if (event.action === 'select') {
        if (event.version > latest) throw missing()
        choice = event.version
      } else {
        if (event.version !== ++latest || (inputs && !same(inputs, event.inputs))) throw missing()
        inputs ??= event.inputs
        if (event.version === pin.selectedVersion) chosen = event
      }
    }
  }
  if (after !== pin.sequence || choice !== pin.selectedVersion || !inputs || (choice !== null && !chosen)) throw missing()
  return { inputs, chosen }
}

// Resolve only through a scoped, already validated report. No storage IDs,
// assets, operation receipts or unselected analysis text cross this boundary.
export async function resolveReportCitation(db: Db, baseline: ReportBaseline, code: string) {
  const target = baseline.targets.find(t => t.code === code)
  if (!target) throw missing()
  if (target.kind === 'record') {
    const row = await recordAt(db, target.record)
    const bound = await bindingDetails(db, row)
    // Use the same pinned definition and decision as the frozen report, before
    // unit conversion. Never spread a fact here: target can encode a private ID.
    const fields = projectRecord(row, bound).fields.map(field => ({
      metric: field.metric, role: field.role, unit: field.unit,
      decision: field.decision, disputed: field.disputed, detection: field.detection,
      ...(field.raw !== undefined && { raw: field.raw }),
      ...(field.reference && { reference: field.reference }),
      ...(field.timepoint && { timepoint: field.timepoint }),
    }))
    // projectRecord validated every binding and its pinned definition.
    // Keep the private text in this authorized response only. A label can
    // recur across fields, so never look up a value by its display name.
    const hypotheses = (bound.bindings?.fields ?? []).flatMap(({ entry }, index) => {
      const definition = bound.definitions[index]!.definition
      if (definition.role !== 'hypothesis' || entry?.role !== 'hypothesis' ||
          entry.status !== 'confirmed' || entry.disputed || entry.value?.kind !== 'text') return []
      return [{ metric: definition.label, text: entry.value.raw }]
    })
    return { kind: target.kind, code, version: row.version, body: row.body, sections: row.sections, fields,
      ...(hypotheses.length && { hypotheses }) }
  }
  if (target.kind === 'measurement') {
    const { record, label, readings } = await measurementAt(db, target)
    return { kind: target.kind, code, version: 1, recordVersion: record.version, label, readings }
  }
  const { inputs, chosen } = await analysisAt(db, target)
  for (const run of inputs.runs) {
    const owner = baseline.targets.find(p => p.kind === 'record' && p.record.recordId === run.recordId)
    if (owner?.kind !== 'record' || !covered(owner.record, run)) throw missing()
    await recordAt(db, run)
  }
  for (const id of inputs.measurementIds) {
    const m = baseline.targets.find(p => p.kind === 'measurement' && p.measurementId === id)
    if (m?.kind !== 'measurement') throw missing()
    await measurementAt(db, m)
  }
  return { kind: target.kind, code, version: target.sequence, selectedVersion: target.selectedVersion,
    ...(chosen && { label: chosen.label, body: chosen.body, readings: chosen.readings }) }
}
