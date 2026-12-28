import type { RecordDetail } from '../../../contracts/records.ts'
import type { SourceDetail } from '../../../contracts/sources.ts'
import { renderProcess } from '../../../modules/render/markdown/index.ts'
import { missing, read, type Access } from '../records/store.ts'
import { detail } from '../sources/service.ts'
import { Failure } from '../identity/service.ts'
import { checkOriginal } from '../query/check-original.ts'
import type { ProcessSnapshot } from '../../../contracts/process.ts'
import { revision } from '../workflows/store.ts'
import { projectPinnedWorkflow, projectProcess } from './process-projection.ts'

type Target = { scope: 'workflow' | 'record', id: string, version: number }

// Run inside the caller's authorized transaction. Only links from the selected
// revisions can contribute evidence. No latest-version or related-record reads.
async function evidence(ctx: Access, records: RecordDetail[]) {
  const sources = new Map<string, SourceDetail>()
  const present = new Map<string, boolean>()
  for (const row of records) {
    const refs = [...row.sourceRefs, ...row.events.flatMap(event => event.sourceRefs ?? [])]
    for (const ref of refs) {
      const key = ref.sourceId + '/' + ref.version
      if (sources.has(key)) continue
      const source = await detail(ctx.db, ref.sourceId, ref.version)
      // Keep K2 receipts immutable. Only a genuinely absent slot is eligible
      // for a missing-file warning. A malformed path or digest still blocks.
      if (source.source.kind === 'managed') {
        for (const [i, file] of source.files.entries()) {
          if (!present.has(file.fileId)) {
            present.set(file.fileId, await checkOriginal(ctx.storage.root, ctx.actor.spaceId, file.fileId,
              source.source.files[i]!))
          }
          if (!present.get(file.fileId)) file.state = 'pending'
        }
      }
      sources.set(key, source)
    }
  }
  return [...sources.values()]
}

function render(snapshot: ProcessSnapshot) {
  try {
    return { snapshot, markdown: renderProcess(snapshot) }
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_PROCESS_SNAPSHOT') {
      throw new Failure(422, 'FORMAT_UNSUPPORTED')
    }
    throw error
  }
}

export async function pinnedMarkdown(ctx: Access, target: Target) {
  if (!Number.isInteger(target.version) || target.version < 1 || target.version > 2147483647) {
    throw new Error('INVALID_PROCESS_INPUT')
  }
  if (target.scope === 'record') {
    const row = await read(ctx.db, target.id, target.version)
    const snapshot = projectProcess({
      scope: 'record', title: '记录 R-01', asOf: row.modifiedAt,
    }, new Map([['R-01', row]]), await evidence(ctx, [row]))
    return render(snapshot)
  }
  if (target.scope !== 'workflow') throw new Error('INVALID_PROCESS_INPUT')
  const { detail: flow, committedAt } = await revision(ctx.db, target.id, target.version)
  const { rows } = await ctx.db.query<{ snapshot: RecordDetail, hidden: boolean }>(`SELECT r.snapshot,
    is_trashed('record',r.record_id) AS hidden
    FROM (SELECT DISTINCT space_id, record_id, record_version FROM workflow_pins
      WHERE space_id=current_space() AND workflow_id=$1 AND version=$2) p
    JOIN revisions r ON (r.space_id,r.record_id,r.version)=(p.space_id,p.record_id,p.record_version)`,
  [target.id, target.version])
  if (rows.some(row => row.hidden)) throw missing()
  const records = rows.map(row => row.snapshot)
  const snapshot = projectPinnedWorkflow(flow, committedAt, committedAt, records, await evidence(ctx, records))
  return render(snapshot)
}
