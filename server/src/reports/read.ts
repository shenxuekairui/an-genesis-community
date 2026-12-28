import { Check } from '@sinclair/typebox/value'
import { isAnalysisEvent } from '../../../contracts/analyses.ts'
import { reportSelection, type ReportSelection } from '../../../contracts/report-history.ts'
import type { Measurement, MeasurementPage } from '../../../contracts/measurements.ts'
import { describeSelection, type ReportSnapshot } from '../../../contracts/report.ts'
import { bindingDetails } from '../fields/revisions.ts'
import { Failure } from '../identity/service.ts'
import { listMeasurements } from '../lineage/measurements.ts'
import { invalid, missing, read, type Access } from '../records/store.ts'
import { buildReportFacts, type AnalysisFact, type RecordFact } from './facts.ts'
import { projectRecord } from './projection.ts'

// Only a selection crosses the trust boundary. The server owns the cutoff,
// membership, versions, decisions, labels and all numeric/statistical inputs.
export { reportSelection, type ReportSelection }

const pageSize = 16
const tooLarge = () => new Failure(413, 'FILE_TOO_LARGE')

// Same visibility and selection rules as lineage/analyses.ts. Restrict the
// WHOLE input set before reading the chosen revision. A cross-selection
// analysis cannot be attributed to just the runs included in the report.
const analysisPage = `WITH eligible AS (
  SELECT v.space_id, v.analysis_id, array_agg(DISTINCT i.record_id ORDER BY i.record_id) AS owners
  FROM visible_analyses v JOIN analysis_inputs i USING(space_id, analysis_id)
  WHERE v.space_id=current_space() AND ($2::uuid IS NULL OR v.analysis_id>$2)
  GROUP BY v.space_id,v.analysis_id HAVING bool_and(i.record_id=ANY($1::uuid[]))
  ORDER BY v.analysis_id LIMIT $3
), heads AS (
  SELECT a.space_id,a.analysis_id,max(e.seq) AS sequence,
    max(e.version) FILTER (WHERE e.snapshot->>'action'='revise') AS latest,
    max(e.seq) FILTER (WHERE e.snapshot->>'action'='select') AS choice
  FROM eligible a JOIN analysis_events e USING(space_id,analysis_id)
  GROUP BY a.space_id,a.analysis_id
)
SELECT a.analysis_id AS "analysisId", a.owners AS "recordIds", h.sequence, h.latest AS "latestVersion",
  s.version AS "selectedVersion", r.snapshot AS selected
FROM eligible a JOIN heads h USING(space_id,analysis_id)
LEFT JOIN analysis_events s ON (s.space_id,s.analysis_id,s.seq)=(a.space_id,a.analysis_id,h.choice)
LEFT JOIN analysis_events r ON (r.space_id,r.analysis_id,r.version)=(a.space_id,a.analysis_id,s.version)
  AND r.snapshot->>'action'='revise'
ORDER BY a.analysis_id`

// Invoke inside recordRoutes' scoped() transaction after authorized() has
// acquired the account lock and enterBusiness() has enabled RLS. No files
// or models are accessed. This is a current, unsaved v1 preview. Saving an
// edited report must persist the returned pins and original cutoff together.
export async function readReportFacts({ db, actor }: Pick<Access, 'db' | 'actor'>, input: ReportSelection) {
  if (!Check(reportSelection, input)) throw invalid()
  const ids = [...new Set(input.recordIds)]
  const { rows: [clock] } = await db.query<{ stamp: Date }>(
    "SELECT statement_timestamp() AS stamp WHERE current_space()=$1::uuid AND current_user='eln_app'",
    [actor.spaceId])
  if (!clock) throw missing()
  const asOf = clock.stamp.toISOString()
  const records: RecordFact[] = []
  const measurements: Measurement[] = []
  const analyses: AnalysisFact[] = []
  // Refuse an overlarge selection in its entirety. No first-page totals.
  let remaining = 4096
  function reserve(n: number) {
    remaining -= n
    if (remaining < 0) throw tooLarge()
  }
  for (const id of ids) {
    const head = await read(db, id)
    if (head.recordId !== id || head.mergedInto !== null) throw missing()
    const record = projectRecord(head, await bindingDetails(db, head))
    reserve(1 + record.fields.length + record.returns.length + (record.hypotheses?.length ?? 0))
    records.push(record)
    let after: string | null = null
    do {
      const page: MeasurementPage = await listMeasurements(db, id, { limit: String(pageSize), ...(after && { after }) })
      for (const item of page.items) {
        if (item.record.recordId !== id) throw missing()
        reserve(1 + item.readings.length)
        measurements.push(item)
      }
      after = page.next
    } while (after)
  }
  let cursor: string | null = null
  for (;;) {
    const { rows }: { rows: AnalysisFact[] } = await db.query<AnalysisFact>(analysisPage, [ids, cursor, pageSize])
    for (const item of rows) {
      if (item.selected !== null && (!isAnalysisEvent(item.selected) || item.selected.action !== 'revise')) {
        throw new Error('INVALID_REPORT_ANALYSIS')
      }
      reserve(1 + (item.selected?.readings.length ?? 0))
      analyses.push(item)
    }
    if (rows.length < pageSize) break
    cursor = rows.at(-1)!.analysisId
  }
  const result = buildReportFacts({
    title: '实验简报', version: 1, asOf, records, measurements, analyses,
    selection: describeSelection(ids.length, input.sourceKind),
    ...(input.sourceKind && { sourceKind: input.sourceKind }),
  })
  if (Buffer.byteLength(JSON.stringify(result.snapshot)) > 4 * 1024 * 1024) throw tooLarge()
  return result
}

// K4 response / restricted input for G31. Never serialize the internal
// target index as part of the printable snapshot.
export async function readReportSnapshot(
  ctx: Pick<Access, 'db' | 'actor'>, input: ReportSelection,
): Promise<ReportSnapshot> {
  return (await readReportFacts(ctx, input)).snapshot
}
