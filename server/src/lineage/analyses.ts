import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { PoolClient } from 'pg'
import { isAnalysisCommand, isAnalysisEvent, type AnalysisCommand, type AnalysisEvent,
  type AnalysisHistory, type AnalysisPage, type AnalysisQuery } from '../../../contracts/analyses.ts'
import type { SampleQuery } from '../../../contracts/samples.ts'
import { invalid, missing, read, stale, type Context } from '../records/store.ts'
import { readMeasurement } from './measurements.ts'

type Summary = AnalysisPage['items'][number]
const summaries = `SELECT v.analysis_id AS "analysisId",max(e.seq) AS sequence,
    max(e.version) FILTER (WHERE e.snapshot->>'action'='revise') AS "latestVersion",
    (SELECT version FROM analysis_events s WHERE (s.space_id,s.analysis_id)=(v.space_id,v.analysis_id)
      AND s.snapshot->>'action'='select' ORDER BY s.seq DESC LIMIT 1) AS "selectedVersion"
  FROM visible_analyses v JOIN analysis_events e USING(space_id,analysis_id)`
const group = ' GROUP BY v.space_id,v.analysis_id'

async function summary(db: PoolClient, id: string) {
  const { rows: [head] } = await db.query<Summary>(summaries + ' WHERE v.analysis_id=$1' + group, [id])
  if (!head) throw missing()
  return head
}

export async function saveAnalysis(ctx: Context, cmd: AnalysisCommand) {
  if (!isAnalysisCommand(cmd)) throw invalid()
  const { db, actor, operation } = ctx
  let event: AnalysisEvent
  if ('analysisId' in cmd) {
    const { analysisId } = cmd
    const head = await summary(db, analysisId)
    if (head.sequence !== cmd.baseSequence) throw stale()
    const sequence = head.sequence + 1
    if (cmd.action === 'select') {
      if (cmd.version > head.latestVersion) throw invalid()
      event = { ...cmd, sequence }
    } else {
      const { rows: [first] } = await db.query(`SELECT snapshot->'inputs' AS inputs FROM analysis_events
        WHERE space_id=current_space() AND analysis_id=$1 AND seq=1`, [analysisId])
      if (!first || !isDeepStrictEqual(cmd.inputs, first.inputs)) throw invalid()
      event = { ...cmd, sequence, version: head.latestVersion + 1 }
    }
  } else {
    for (const id of cmd.inputs.measurementIds) await readMeasurement(db, id)
    for (const run of cmd.inputs.runs) {
      const pinned = await read(db, run.recordId, run.version)
      if (pinned.revisionId !== run.revisionId || pinned.runId !== run.runId) throw invalid()
    }
    event = { ...cmd, sequence: 1, version: 1, analysisId: randomUUID() }
  }
  await db.query(`INSERT INTO analysis_events(space_id,author_id,operation_id,snapshot)
    VALUES(current_space(),$1,$2,$3)`, [actor.id, operation, event])
  return event
}

function pageSize(limit?: string) {
  const size = Number(limit ?? '50')
  if (!Number.isInteger(size) || size < 1 || size > 100) throw invalid()
  return size
}

export async function analysisDetail(db: PoolClient, id: string, query: AnalysisQuery): Promise<AnalysisHistory> {
  const size = pageSize(query.limit)
  const after = Number(query.after ?? 0)
  if (!Number.isInteger(after) || after < 0 || after > 2147483647) throw invalid()
  const head = await summary(db, id)
  const { rows } = await db.query<{ snapshot: AnalysisEvent }>(`SELECT snapshot FROM analysis_events
    WHERE space_id=current_space() AND analysis_id=$1 AND seq>$2 ORDER BY seq LIMIT $3`, [id, after, size + 1])
  const items = rows.slice(0, size).map(row => row.snapshot)
  if (!items.every((item, i) => isAnalysisEvent(item) && item.analysisId === id && item.sequence === after + i + 1)) {
    throw new Error('INVALID_ANALYSIS')
  }
  return { ...head, items, next: rows.length > size ? items[size - 1]!.sequence : null }
}

export async function listAnalyses(db: PoolClient, id: string, query: SampleQuery): Promise<AnalysisPage> {
  const size = pageSize(query.limit)
  await read(db, id)
  const { rows } = await db.query<Summary>(summaries + `
    WHERE EXISTS (SELECT FROM analysis_inputs i WHERE (i.space_id,i.analysis_id)=(v.space_id,v.analysis_id)
      AND i.record_id=$1) AND ($2::uuid IS NULL OR v.analysis_id>$2)` + group + ' ORDER BY v.analysis_id LIMIT $3',
  [id, query.after ?? null, size + 1])
  return { items: rows.slice(0, size), next: rows.length > size ? rows[size - 1]!.analysisId : null }
}
