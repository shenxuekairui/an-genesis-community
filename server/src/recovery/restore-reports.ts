import { isDeepStrictEqual as same } from 'node:util'
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { id } from '../../../contracts/identity.ts'
import { insertReportPins } from '../reports/history-store-pins.ts'
import { reportSelection } from '../reports/read.ts'
import {
  isReportRevisionChain, mapReportTargets, type ReportBaseline, type ReportRevision, type ReportTarget,
} from '../reports/history.ts'
import type { planRestoreIds } from './restore-ids.ts'
import { reportFactCheck, type ReportInventory } from './restore-reports-facts.ts'

type Revision = ReportRevision & { authorId: string, operationId: string, committedAt: string }
export type BackupReport = { reportId: string, baseline: ReportBaseline, revisions: Revision[] }
type Plan = Pick<ReturnType<typeof planRestoreIds>, 'remap' | 'privateId'>
const closed = { additionalProperties: false }
const entry = T.Object({
  authorId: id, operationId: id, committedAt: T.String({ pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{6}Z$' }),
  version: T.Unknown(), body: T.Unknown(), restores: T.Unknown(),
}, closed)
export const backupReport = T.Object({
  reportId: id, baseline: T.Unknown(), revisions: T.Array(entry, { minItems: 1 }),
}, closed)

function invalid(): never { throw new Error('INVALID_REPORT_HISTORY') }

// Keep the entire private author/operation envelope outside the editable body.
// One validator owns the prose, restore links and ordered citation contract.
function checkHistory(report: BackupReport, ids: Set<string>, operations: Set<string>) {
  if (!Check(backupReport, report) || ids.has(report.reportId) ||
      !isReportRevisionChain(report.baseline, report.revisions.map(({ version, body, restores }) =>
        ({ version, body, restores })))) invalid()
  ids.add(report.reportId)
  const { asOf } = report.baseline.snapshot
  if (new Date(asOf).toISOString() !== asOf) invalid()
  for (const { operationId, committedAt } of report.revisions) {
    const ms = Date.parse(committedAt)
    if (operations.has(operationId) || !Number.isFinite(ms) || committedAt.startsWith('0000-') ||
      new Date(ms).toISOString() !== committedAt.slice(0, 23) + 'Z') invalid()
    operations.add(operationId)
  }
  // readReportFacts uses a millisecond ISO stamp. PostgreSQL keeps six fractional
  // digits on the later revision insert. Do not compare the strings directly.
  if (Date.parse(report.revisions[0]!.committedAt) < Date.parse(asOf)) invalid()
}

function indexRow(pin: ReportTarget, i: number) {
  if (pin.kind === 'analysis') return [i + 1, pin.code, null, null, null, pin.analysisId, pin.sequence, pin.selectedVersion]
  return [i + 1, pin.code, pin.record.recordId, pin.record.revisionId,
    pin.kind === 'measurement' ? pin.measurementId : null, null, null, null]
}

// Reconcile each local write in the same pass that gathers the revisions.
// A missing tail is still a valid prefix, and a missing report may leave only
// its receipt. Keep both unmatched sides, even if there are no baselines.
// Only remapped, non-login authors have history without local receipts.
export async function readBackupReports(db: PoolClient): Promise<BackupReport[]> {
  type Row = BackupReport & { pins: unknown, verified: boolean, selection: unknown }
  const { rows } = await db.query<Row>(`WITH writes AS (
      SELECT space_id,operation_id,route,payload,result FROM operations
      WHERE space_id=current_space() AND (route='POST /api/v1/reports'
        OR route ~ '^POST /api/v1/reports/[^/]+/(edit|restore)$')
    ), history AS (
      SELECT v.space_id,v.report_id,
        jsonb_agg(jsonb_build_object('authorId',v.author_id,'operationId',v.operation_id,
          'committedAt',to_char(v.committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'version',v.version,'body',v.body,'restores',v.restores) ORDER BY v.version) AS revisions,
        (jsonb_agg(w.payload) FILTER (WHERE v.version=1 AND w.operation_id IS NOT NULL))->0 AS selection,
        bool_and(CASE
          WHEN v.operation_id IS NULL OR a.id IS NULL THEN false
          WHEN a.account_id IS NULL THEN w.operation_id IS NULL
          WHEN w.result IS DISTINCT FROM jsonb_build_object('reportId',v.report_id,'version',v.version) THEN false
          WHEN v.version=1 THEN w.route='POST /api/v1/reports' AND jsonb_typeof(w.payload)='object'
          WHEN v.restores IS NULL THEN w.route='POST /api/v1/reports/'||v.report_id::text||'/edit'
            AND w.payload=jsonb_build_object('baseVersion',v.version-1,'body',v.body)
          ELSE w.route='POST /api/v1/reports/'||v.report_id::text||'/restore'
            AND w.payload=jsonb_build_object('baseVersion',v.version-1,'fromVersion',v.restores)
        END) AS verified
      FROM (SELECT * FROM report_revisions WHERE space_id=current_space()) v
      FULL JOIN writes w USING(space_id,operation_id)
      LEFT JOIN space_authors a ON (a.space_id,a.id)=(v.space_id,v.author_id)
      GROUP BY v.space_id,v.report_id
    )
    SELECT b.report_id AS "reportId",h.revisions,h.selection,h.verified,
      jsonb_build_object('snapshot', b.snapshot, 'targets', b.targets) AS baseline,
      (SELECT jsonb_agg(jsonb_build_array(p.position,p.code,p.record_id,p.revision_id,p.measurement_id,
        p.analysis_id,p.sequence,p.selected_version) ORDER BY p.position)
        FROM report_pins p WHERE (p.space_id,p.report_id)=(b.space_id,b.report_id)) AS pins
    FROM (SELECT * FROM report_baselines WHERE space_id=current_space()) b
    FULL JOIN history h USING(space_id,report_id) ORDER BY b.report_id`)
  const ids = new Set<string>(), operations = new Set<string>()
  return rows.map(({ pins, verified, selection, ...report }) => {
    if (verified !== true) invalid()
    checkHistory(report, ids, operations)
    if (!same(pins, report.baseline.targets.map(indexRow))) invalid()
    if (selection !== null) {
      const records = report.baseline.targets.flatMap(pin => pin.kind === 'record' ? [pin.record.recordId] : [])
      if (!Check(reportSelection, selection) || !same([...new Set(selection.recordIds)], records) ||
          selection.sourceKind !== report.baseline.snapshot.sourceKind) invalid()
    }
    return report
  })
}

export function remapReports(plan: Plan, rows: readonly BackupReport[], inventory: ReportInventory,
  reportId: (original: string) => string): BackupReport[] {
  if (!rows.length) return []
  const checkFacts = reportFactCheck(inventory)
  const ids = new Set<string>(), operations = new Set<string>()
  const mapped = new Set<string>()
  return rows.map(report => {
    checkHistory(report, ids, operations)
    checkFacts(report.baseline)
    const next = reportId(report.reportId)
    if (!Check(id, next) || mapped.has(next)) invalid()
    mapped.add(next)
    return {
      reportId: next,
      baseline: {
        snapshot: structuredClone(report.baseline.snapshot),
        targets: mapReportTargets(report.baseline.targets, plan.remap),
      },
      revisions: report.revisions.map(row => ({
        ...row, authorId: plan.remap('actor', row.authorId), operationId: plan.privateId('operation', row.operationId),
      })),
    }
  })
}

// Only after the referenced record, measurement and analysis histories exist.
// Preserve the original clock, scope and prose. The live report writer would
// re-read current facts and bind each revision to the restoring account.
export async function publishReports(db: PoolClient, reports: readonly BackupReport[], signal: AbortSignal) {
  for (const { reportId, baseline, revisions } of reports) {
    signal.throwIfAborted()
    await db.query(`INSERT INTO report_baselines(space_id,report_id,snapshot,targets)
      VALUES(current_space(),$1,$2,$3)`, [reportId, baseline.snapshot, JSON.stringify(baseline.targets)])
    await insertReportPins(db, reportId, baseline.targets.length)
    for (const row of revisions) {
      signal.throwIfAborted()
      await db.query(`INSERT INTO report_revisions(space_id,report_id,version,body,restores,author_id,operation_id,committed_at)
        VALUES(current_space(),$1,$2,$3,$4,$5,$6,$7)`,
      [reportId, row.version, row.body, row.restores, row.authorId, row.operationId, row.committedAt])
    }
  }
}
