import { createHash, randomUUID } from 'node:crypto'
import type {
  MarkdownConfirmation, MarkdownPreview, MarkdownResult, MarkdownSelection,
} from '../../../contracts/markdown-export.ts'
import type { ProcessSnapshot } from '../../../contracts/process.ts'
import { Failure } from '../identity/service.ts'
import { command, missing, type Access, type Context } from '../records/store.ts'
import { pinnedMarkdown } from './pinned-markdown.ts'

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function summarize(snapshot: ProcessSnapshot) {
  const records = snapshot.scope === 'workflow' ? snapshot.records : [snapshot.record]
  const counts = {
    records: records.length, steps: snapshot.scope === 'workflow' ? snapshot.steps.length : 0,
    distinctRuns: snapshot.distinctRunCount,
  }
  const evidence = records.flatMap(row => [...row.evidence, ...row.events.flatMap(event => event.evidence)])
  const external = evidence.filter(item => item.status === 'external').length
  const missingCount = evidence.filter(item => item.status === 'missing').length
  const warnings = ['请核对正文和摘录中的私人信息。本次仅导出 Markdown，不附原件。']
  if (records.some(row => row.kind === 'discussion')) warnings.push('含讨论记录，分享前请核对参与者和讨论内容。')
  return { counts, external, missingCount, warnings }
}

// All writes share the space owner's transaction lock with K3 and K5.
// Operations retain only the opaque preview reference, never a second copy of the text.
async function freeze(ctx: Context, input: MarkdownSelection) {
  const { db, actor } = ctx
  const { snapshot, markdown } = await pinnedMarkdown(ctx, {
    scope: input.kind, id: input.targets[0], version: input.versions[0],
  })
  const content = Buffer.from(markdown, 'utf8')
  if (content.length > 16 * 1024 * 1024) throw new Failure(413, 'FILE_TOO_LARGE')
  await db.query('DELETE FROM markdown_previews WHERE space_id=current_space() AND expires_at<=statement_timestamp()')
  const { rows: [usage] } = await db.query(`SELECT coalesce(sum(bytes),0) AS used
    FROM markdown_previews WHERE space_id=current_space()`)
  if (Number(usage.used) + content.length > 64 * 1024 * 1024) throw new Failure(507, 'QUOTA_EXCEEDED')
  const previewId = randomUUID()
  const summary = summarize(snapshot)
  await db.query(`INSERT INTO markdown_previews
    (space_id,actor_id,preview_id,snapshot_id,record_id,workflow_id,version,content,sha256,
      counts,external_count,missing_count,warnings)
    VALUES(current_space(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)`, [
    actor.id, previewId, randomUUID(), input.kind === 'record' ? input.targets[0] : null,
    input.kind === 'workflow' ? input.targets[0] : null, input.versions[0], content, digest(content),
    summary.counts, summary.external, summary.missingCount, JSON.stringify(summary.warnings),
  ])
  return { previewId }
}

type Frozen = Omit<MarkdownPreview, 'markdown' | 'expiresAt'> & {
  expires: Date, content: Buffer, resultId: string | null, jobId: string | null,
}

// Only the result lookup admits a download. The original target version and
// account must still exist. Neither an operation replay nor a GET extends expiry.
async function load(ctx: Access, lookup: 'preview' | 'result', id: string) {
  const { rows: [row] } = await ctx.db.query<Frozen>(`SELECT p.preview_id AS "previewId",
      p.snapshot_id AS "snapshotId", p.content, p.sha256, p.bytes, p.expires_at AS expires,
      p.counts, p.external_count AS external, p.missing_count AS missing, p.warnings AS "privateWarnings",
      e.result_id AS "resultId", e.job_id AS "jobId"
    FROM markdown_previews p LEFT JOIN markdown_exports e USING(space_id,actor_id,preview_id)
    WHERE p.space_id=current_space() AND p.actor_id=$1 AND p.expires_at > statement_timestamp()
      AND ${lookup === 'preview' ? 'p.preview_id' : 'e.result_id'}=$2
      AND (EXISTS (SELECT 1 FROM revisions r WHERE r.space_id=p.space_id
        AND r.record_id=p.record_id AND r.version=p.version)
        OR EXISTS (SELECT 1 FROM workflow_versions w WHERE w.space_id=p.space_id
          AND w.workflow_id=p.workflow_id AND w.version=p.version))`, [ctx.actor.id, id])
  if (!row) throw missing()
  if (row.content.length !== row.bytes || digest(row.content) !== row.sha256) throw new Error('INVALID_EXPORT')
  return row
}

export async function preview(ctx: Context, input: MarkdownSelection): Promise<MarkdownPreview> {
  const ref = await command(ctx, 'POST /exports/preview', input, () => freeze(ctx, input))
  if (!('previewId' in ref) || typeof ref.previewId !== 'string') throw missing()
  const { resultId: _result, jobId: _job, content, expires, ...info } = await load(ctx, 'preview', ref.previewId)
  return { ...info, markdown: content.toString('utf8'), expiresAt: expires.toISOString() }
}

export async function confirm(ctx: Context, input: MarkdownConfirmation): Promise<MarkdownResult> {
  const ref = await command(ctx, 'POST /exports', input, async () => {
    const row = await load(ctx, 'preview', input.previewId)
    if (row.missing && !input.allowMissing) throw new Failure(409, 'ATTACHMENT_MISSING')
    if (row.resultId) return { resultId: row.resultId }
    const resultId = randomUUID()
    await ctx.db.query(`INSERT INTO markdown_exports (space_id,actor_id,preview_id,job_id,result_id)
      VALUES(current_space(),$1,$2,$3,$4)`, [ctx.actor.id, input.previewId, randomUUID(), resultId])
    return { resultId }
  })
  if (!('resultId' in ref) || typeof ref.resultId !== 'string') throw missing()
  const { jobId, bytes, sha256, expires } = await load(ctx, 'result', ref.resultId)
  if (!jobId) throw missing()
  return {
    resultId: ref.resultId, jobId, kind: 'markdown', state: 'succeeded', stage: 'ready',
    bytes, sha256, expiresAt: expires.toISOString(),
  }
}

export async function download(ctx: Access, resultId: string) {
  return (await load(ctx, 'result', resultId)).content
}
