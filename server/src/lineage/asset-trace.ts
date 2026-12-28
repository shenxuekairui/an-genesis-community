import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { usableLabel } from '../../../contracts/measurements.ts'
import type { TraceNode, TraceRef } from '../../../contracts/trace.ts'
import { privateFiles } from '../platform/private-files.ts'
import type { Storage } from '../sources/service.ts'

type FileRow = {
  space_id: string, file_id: string, bytes: string, sha256: string, verified: boolean
}
type Row = FileRow & {
  kind: 'source' | 'file', id: string, v: number, label: string | null,
  format: 'managed' | 'text' | 'external' | 'missing',
}

// A historical verified_at alone cannot vouch for a file after disk damage.
// Do not repair or finalize uploads in this read-only projection.
export function assetReader(storage?: Storage, signal?: AbortSignal) {
  const store = storage && privateFiles(storage.root)
  const checked = new Map<string, boolean>()
  async function intact(row: FileRow) {
    if (!row.file_id || !row.verified || !store) return false
    const known = checked.get(row.file_id)
    if (known !== undefined) return known
    const expected = Number(row.bytes)
    if (!Number.isSafeInteger(expected) || expected < 0) return false
    let ok = false
    try {
      const hash = createHash('sha256')
      let size = 0
      for await (const chunk of await store.open(row.space_id, row.file_id)) {
        signal?.throwIfAborted()
        size += chunk.length
        if (size > expected) break
        hash.update(chunk)
      }
      ok = size === expected && hash.digest('hex') === row.sha256
    } catch {
      signal?.throwIfAborted()
    }
    checked.set(row.file_id, ok)
    return ok
  }

  return async (db: PoolClient, refs: readonly TraceRef[]): Promise<TraceNode[]> => {
    const assets = refs.filter(r => r.kind === 'source' || r.kind === 'file')
    if (!assets.length) return []
    const { rows } = await db.query<Row>(`WITH wanted AS (
        SELECT current_space() AS space_id,id,v,kind FROM unnest($1::uuid[],$2::int[],$3::text[]) w(id,v,kind)
        WHERE current_user='eln_app'
      )
      SELECT w.kind,w.id,w.v,CASE WHEN s.source#>'{details,missing}'='true'::jsonb
          THEN 'missing' ELSE s.source->>'kind' END AS format,s.source#>>'{details,filename}' AS label,
        w.space_id,f.id AS file_id,f.bytes,f.sha256,f.verified_at IS NOT NULL AS verified
      FROM wanted w JOIN source_versions s ON (s.space_id,s.source_id,s.version)=(w.space_id,w.id,w.v)
      LEFT JOIN source_files sf ON (sf.space_id,sf.source_id,sf.version)=(w.space_id,w.id,w.v)
      LEFT JOIN files f ON (f.space_id,f.id)=(sf.space_id,sf.file_id)
      WHERE w.kind='source' AND NOT is_trashed('source',s.source_id)
      UNION ALL
      SELECT w.kind,w.id,w.v,'managed',f.name,w.space_id,f.id,f.bytes,f.sha256,f.verified_at IS NOT NULL
      FROM wanted w JOIN files f ON (f.space_id,f.id)=(w.space_id,w.id)
      WHERE w.kind='file' AND w.v=1 AND NOT is_trashed('source',f.source_id)
      ORDER BY 1,2,3,7`, [assets.map(a => a.id), assets.map(a => a.version), assets.map(a => a.kind)])
    const result = new Map<string, TraceNode>()
    for (const row of rows) {
      signal?.throwIfAborted()
      const { kind, id, v: version, format } = row
      const key = [kind, id, version].join('/')
      const earlier = result.get(key)
      if (earlier && 'availability' in earlier && earlier.availability === 'missing') continue
      const name = row.label && usableLabel(row.label) && !/[\\/:]/u.test(row.label) ? row.label : null
      const label = format === 'text' ? '文字来源' : name ?? (format === 'external' || format === 'missing' ? '外部引用' : '原件')
      const availability = format === 'managed' && !await intact(row) ? 'missing' : format
      result.set(key, { kind, id, version, label, availability })
    }
    return [...result.values()]
  }
}

// Include only incident edges, never all siblings of a shared configuration.
// This keeps every returned endpoint connected to the permitted frontier.
export const assetEdges = `, observed AS (
    SELECT m.measurement_id FROM wanted w JOIN measurements m
      ON (m.space_id,m.measurement_id)=(w.space_id,w.id) WHERE w.kind='measurement' AND w.v=1
    UNION
    SELECT m.measurement_id FROM samples w JOIN measurements m
      ON (m.space_id,m.sample_id,m.sample_version)=(w.space_id,w.id,w.v)
    UNION
    SELECT m.measurement_id FROM executions w JOIN runs r ON (r.space_id,r.id)=(w.space_id,w.id)
      JOIN measurements m ON (m.space_id,m.record_id)=(r.space_id,r.record_id)
      WHERE m.snapshot#>>'{record,runId}'=w.id::text
    UNION
    SELECT m.measurement_id FROM wanted w JOIN measurements m ON m.space_id=w.space_id
      AND m.snapshot->'assets' @> jsonb_build_array(jsonb_build_object('sourceId',w.id,'version',w.v))
      WHERE w.kind='source'
  ), visible AS (
    SELECT m.* FROM observed o JOIN measurements m USING(measurement_id)
    WHERE m.space_id=current_space() AND NOT is_trashed('record',m.record_id)
      AND NOT is_trashed('measurement',m.measurement_id)
  ), connections AS (
    SELECT sample_id AS src,sample_version AS v,measurement_id AS dst,1 AS n,measurement_id AS event_id,
      'specimen' AS action,'sample' AS source,'measurement' AS target FROM visible
      WHERE sample_id IS NOT NULL AND NOT is_trashed('sample',sample_id)
    UNION ALL
    SELECT (snapshot#>>'{record,runId}')::uuid,1,measurement_id,1,measurement_id,'observation','run','measurement'
      FROM visible WHERE snapshot->'record' ? 'runId'
    UNION ALL
    SELECT CASE WHEN original THEN measurement_id ELSE sid END,CASE WHEN original THEN 1 ELSE ver END,
      CASE WHEN original THEN sid ELSE measurement_id END,CASE WHEN original THEN ver ELSE 1 END,
      measurement_id,asset->>'role',CASE WHEN original THEN 'measurement' ELSE 'source' END,
      CASE WHEN original THEN 'source' ELSE 'measurement' END
    FROM visible CROSS JOIN LATERAL jsonb_array_elements(snapshot->'assets') a(asset)
    CROSS JOIN LATERAL (SELECT asset->>'role'='original' AS original,(asset->>'sourceId')::uuid AS sid,
      (asset->>'version')::int AS ver) p WHERE NOT is_trashed('source',sid)
  ), cited AS (
    -- Pins refer to a revision and an exact source version. Several locators
    -- in that revision still describe a single record-to-source relation.
    SELECT r.record_id,r.version,s.source_id,s.source_version,r.id
    FROM wanted w JOIN record_sources s
      ON (s.space_id,s.source_id,s.source_version)=(w.space_id,w.id,w.v)
      JOIN revisions r ON (r.space_id,r.id)=(s.space_id,s.revision_id)
      WHERE w.kind='source' AND s.usage='record'
    UNION
    SELECT r.record_id,r.version,s.source_id,s.source_version,r.id
    FROM wanted w JOIN revisions r
      ON (r.space_id,r.record_id,r.version)=(w.space_id,w.id,w.v)
      JOIN record_sources s ON (s.space_id,s.revision_id)=(r.space_id,r.id)
      WHERE w.kind='record' AND s.usage='record'
  ), manifests AS (
    SELECT sf.source_id,sf.version,sf.file_id FROM wanted w JOIN source_files sf
      ON (sf.space_id,sf.source_id,sf.version)=(w.space_id,w.id,w.v) WHERE w.kind='source'
    UNION
    SELECT sf.source_id,sf.version,sf.file_id FROM wanted w JOIN files f ON (f.space_id,f.id)=(w.space_id,w.id)
      JOIN source_files sf ON (sf.space_id,sf.source_id,sf.file_id)=(w.space_id,f.source_id,f.id)
      WHERE w.kind='file' AND w.v=1
  )`

export const assetSelect = `
    UNION ALL
    SELECT c.* FROM connections c WHERE EXISTS (SELECT FROM wanted w
      WHERE (w.kind,w.id,w.v)=(c.source,c.src,c.v) OR (w.kind,w.id,w.v)=(c.target,c.dst,c.n))
    UNION ALL
    SELECT record_id,version,source_id,source_version,id,'citation','record','source'
      FROM cited WHERE NOT is_trashed('record',record_id) AND NOT is_trashed('source',source_id)
    UNION ALL
    SELECT source_id,version,file_id,1,file_id,'attachment','source','file'
      FROM manifests WHERE NOT is_trashed('source',source_id)`
