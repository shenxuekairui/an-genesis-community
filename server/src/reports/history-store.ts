import { isDeepStrictEqual as same } from 'node:util'
import { invalid, missing } from '../records/store.ts'
import {
  isReportBaseline, isReportRevisionChain, type ReportBaseline, type ReportHistoryStore,
  type ReportRevision, type ReportWrite,
} from './history.ts'
import { insertReportPins, visibleReportTargets } from './history-store-pins.ts'

type StoredRow = ReportBaseline & ReportRevision & { spaceId: string, reportId: string }

// Use the authorized account transaction for the entire operation, including
// the visibility check and the caller's idempotency receipt. Never open a
// connection, change roles, or commit part of a report here.
const visible = `b.space_id=current_space() AND current_space()=$1::uuid
  AND b.report_id=$2 AND b.targets=$3::jsonb`

// Compare and insert in one statement. The account lock also serializes
// trash/compensation. A competing insert of the same edition may lose, but
// unrelated errors (including a reused operation ID) must abort the command.
async function writeRevision(ctx: ReportWrite, reportId: string, base: number, next: ReportRevision) {
  if (next.version !== base + 1) throw invalid()
  const targets = await visibleReportTargets(ctx, reportId)
  if (!targets) throw missing()
  const { rows: [row] } = await ctx.db.query<{ head: number, restored: boolean, written: boolean }>(
    `WITH checked AS (
      SELECT b.space_id,b.report_id,coalesce((SELECT max(v.version) FROM report_revisions v
        WHERE (v.space_id,v.report_id)=(b.space_id,b.report_id)),0) AS head,
        ($6::int IS NULL OR ($6 < $4::int AND EXISTS (SELECT FROM report_revisions r
          WHERE (r.space_id,r.report_id,r.version)=(b.space_id,b.report_id,$6) AND r.body=$5::text))) AS restored
      FROM report_baselines b WHERE ${visible}
    ), inserted AS (
      INSERT INTO report_revisions(space_id,report_id,version,body,restores,author_id,operation_id)
      SELECT current_space(),report_id,head+1,$5,$6,$7,$8 FROM checked
      WHERE head=$4 AND restored
      ON CONFLICT (space_id,report_id,version) DO NOTHING RETURNING version
    )
    SELECT head,restored,EXISTS(SELECT FROM inserted) AS written FROM checked`,
    [ctx.actor.spaceId, reportId, JSON.stringify(targets), base, next.body, next.restores, ctx.actor.id, ctx.operation])
  if (!row || (base > 0 && !row.head)) throw missing()
  if (row.head !== base) return false
  if (!row.restored) throw missing()
  return row.written
}

export const pgReportHistoryStore: ReportHistoryStore = {
  async create(ctx, reportId, baseline, first) {
    if (!isReportRevisionChain(baseline, [first])) throw invalid()
    const result = await ctx.db.query(`INSERT INTO report_baselines(space_id,report_id,snapshot,targets)
      SELECT current_space(),$3,$4::jsonb,$5::jsonb FROM space_authors
      WHERE space_id=current_space() AND current_space()=$1::uuid AND account_id=$2 AND current_user='eln_app'`,
    [ctx.actor.spaceId, ctx.actor.id, reportId, JSON.stringify(baseline.snapshot), JSON.stringify(baseline.targets)])
    if (result.rowCount !== 1) throw missing()
    await insertReportPins(ctx.db, reportId, baseline.targets.length)
    if (!await writeRevision(ctx, reportId, 0, first)) throw missing()
  },

  async read(ctx, reportId, at) {
    const targets = await visibleReportTargets(ctx, reportId)
    if (!targets) return null
    const { rows: [row] } = await ctx.db.query<StoredRow>(`SELECT b.space_id AS "spaceId",b.report_id AS "reportId",
        b.snapshot,b.targets,v.version,v.body,v.restores
      FROM report_baselines b JOIN report_revisions v USING(space_id,report_id)
      WHERE ${visible} AND ($4::int IS NULL OR v.version=$4)
      ORDER BY v.version DESC LIMIT 1`, [ctx.actor.spaceId, reportId, JSON.stringify(targets), at ?? null])
    if (!row || row.spaceId !== ctx.actor.spaceId || row.reportId !== reportId ||
        (at !== undefined && row.version !== at) || !same(row.targets, targets)) return null
    const { spaceId, snapshot, version, body, restores } = row
    const baseline = { snapshot, targets }
    if (!isReportBaseline(baseline)) return null
    return { spaceId, reportId, baseline, revision: { version, body, restores } }
  },

  async append(ctx, reportId, baseVersion, next) {
    if (!Number.isInteger(baseVersion) || baseVersion < 1) throw invalid()
    return writeRevision(ctx, reportId, baseVersion, next)
  },
}
