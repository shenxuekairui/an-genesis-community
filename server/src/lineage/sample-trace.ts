import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { Check } from '@sinclair/typebox/value'
import { isTraceSnapshot, traceRef, type TraceEdge, type TraceNode, type TracePort,
  type TraceRef } from '../../../contracts/trace.ts'
import type { Storage } from '../sources/service.ts'
import { assetEdges, assetReader, assetSelect } from './asset-trace.ts'

const maxNodes = 256
const maxEdges = 512
const maxDepth = 24
const ref = (kind: TraceRef['kind'], id: string, version: number): TraceRef => ({ kind, id, version })
const key = (ref: TraceRef) => [ref.kind, ref.id, ref.version].join('/')
const roles = new Map([
  ['split', '分装'], ['combine', '合批'], ['change', '状态变更'], ['transfer', '转移'],
  ['consume', '确认消耗'], ['restore', '更正'], ['input', '输入'], ['output', '产出'],
  ['specimen', '受测样品'], ['observation', '测量'], ['original', '原始数据'],
  ['citation', '记录引用'],
  ['configuration', '配置'], ['station', '站点'], ['attachment', '原件'], ['analysis', '分析输入'], ['record', '记录修订'],
])

// A stable display key for a directed relation. Never used as a credential
// or as a database identifier. Each ordered pair has one creating event.
function edgeId(event: string, from: TraceRef, to: TraceRef) {
  const bytes = createHash('sha256').update([event, key(from), key(to)].join('/')).digest()
  bytes[6] = (bytes[6]! & 15) | 64
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = bytes.toString('hex', 0, 16)
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

const params = (refs: readonly TraceRef[]) => [refs.map(r => r.id), refs.map(r => r.version), refs.map(r => r.kind)]
const frontier = `WITH wanted AS (
  SELECT current_space() AS space_id, id, v, kind FROM unnest($1::uuid[], $2::int[], $3::text[]) AS w(id,v,kind)
  WHERE current_user='eln_app'
), samples AS (SELECT * FROM wanted WHERE kind='sample' AND NOT is_trashed('sample',id)),
executions AS (SELECT * FROM wanted WHERE kind='run' AND v=1)`

async function nodes(db: PoolClient, refs: readonly TraceRef[], assets: ReturnType<typeof assetReader>): Promise<TraceNode[]> {
  const { rows } = await db.query<{ kind: 'sample' | 'run' | 'measurement' | 'analysis' | 'record', id: string, version: number, label: string, state: string, consumed: boolean }>(
    frontier + ` SELECT w.kind,w.id,w.v AS version,p.item->>'label' AS label,p.item->>'state' AS state,
      (p.item->>'consumed')::boolean AS consumed
    FROM samples w JOIN sample_states s ON (s.space_id,s.sample_id,s.version)=(w.space_id,w.id,w.v)
    JOIN sample_events e ON (e.space_id,e.event_id)=(s.space_id,s.event_id)
    CROSS JOIN LATERAL (SELECT e.snapshot->'outputs'->(s.position-1) AS item) p
    WHERE p.item->>'sampleId'=w.id::text AND p.item->'version'=to_jsonb(w.v)
      AND p.item->>'eventId'=s.event_id::text
    UNION ALL
    SELECT w.kind,w.id,w.v,coalesce(substring(left(v.snapshot->>'body',64)
      FROM '^[[:space:]]*([A-Za-z]{1,8}-[0-9]{1,12})(?:[[:space:]]|$)'), '运行 '||left(w.id::text,8)),NULL,false
    FROM executions w JOIN runs r ON (r.space_id,r.id)=(w.space_id,w.id)
    CROSS JOIN LATERAL (
      SELECT snapshot FROM revisions WHERE space_id=r.space_id AND record_id=r.record_id
        AND snapshot->>'runId'=r.id::text ORDER BY version LIMIT 1
    ) v WHERE NOT is_trashed('record',r.record_id)
    UNION ALL
    SELECT w.kind,w.id,w.v,m.snapshot->>'label',NULL,false
    FROM wanted w JOIN measurements m ON (m.space_id,m.measurement_id)=(w.space_id,w.id)
    WHERE w.kind='measurement' AND w.v=1 AND NOT is_trashed('record',m.record_id)
      AND NOT is_trashed('measurement',m.measurement_id)
    UNION ALL
    SELECT w.kind,w.id,w.v,a.snapshot->>'label',NULL,false
    FROM wanted w JOIN analysis_events a ON (a.space_id,a.analysis_id,a.version)=(w.space_id,w.id,w.v)
    JOIN visible_analyses va ON (va.space_id,va.analysis_id)=(a.space_id,a.analysis_id)
    WHERE w.kind='analysis' AND a.snapshot->>'action'='revise'
    UNION ALL
    SELECT w.kind,w.id,w.v,'记录 '||left(w.id::text,8),NULL,false
    FROM wanted w JOIN revisions r ON (r.space_id,r.record_id,r.version)=(w.space_id,w.id,w.v)
    WHERE w.kind='record' AND NOT is_trashed('record',r.record_id)
    ORDER BY 1,2,3`, params(refs))
  const result = rows.map<TraceNode>(row => row.kind !== 'sample' ? {
    kind: row.kind, id: row.id, version: row.version, label: row.label,
  } : ({
    kind: 'sample', id: row.id, version: row.version, label: row.label,
    state: row.consumed ? '已消耗 · ' + row.state : row.state,
  }))
  return result.concat(await assets(db, refs))
}

type Pair = { source: TraceRef['kind'], target: TraceRef['kind'], src: string, v: number, dst: string, n: number, event_id: string, action: string }

async function incident(db: PoolClient, refs: readonly TraceRef[]) {
  // Traverse both directions, always return the original upstream -> downstream
  // orientation. A split has several outputs. A blend has several parents.
  const { rows } = await db.query<Pair>(frontier + `, pairs AS (
    SELECT s.sample_id AS src,s.version-1 AS v,s.sample_id AS dst,s.version AS n,s.event_id
    FROM samples w JOIN sample_states s ON s.space_id=w.space_id AND s.sample_id=w.id
      AND s.version IN (w.v,w.v::bigint+1) AND s.version>1
    UNION
    SELECT p.sample_id,p.version,c.sample_id,c.version,c.event_id
    FROM samples w JOIN sample_parents p ON (p.space_id,p.sample_id,p.version)=(w.space_id,w.id,w.v)
    JOIN sample_states c ON (c.space_id,c.event_id)=(p.space_id,p.event_id)
    UNION
    SELECT p.sample_id,p.version,c.sample_id,c.version,c.event_id
    FROM samples w JOIN sample_states c ON (c.space_id,c.sample_id,c.version)=(w.space_id,w.id,w.v)
    JOIN sample_parents p ON (p.space_id,p.event_id)=(c.space_id,c.event_id)
  ), uses AS (
    SELECT u.* FROM samples w JOIN run_samples u ON (u.space_id,u.sample_id,u.sample_version)=(w.space_id,w.id,w.v)
    UNION
    SELECT u.* FROM executions w JOIN run_samples u ON (u.space_id,u.run_id)=(w.space_id,w.id)
  )${assetEdges}
    SELECT q.*,e.snapshot#>>'{command,action}' AS action,'sample' AS source,'sample' AS target
    FROM pairs q JOIN sample_events e ON e.space_id=current_space() AND e.event_id=q.event_id
    WHERE NOT is_trashed('sample',q.src) AND NOT is_trashed('sample',q.dst)
    UNION ALL
    SELECT sample_id,sample_version,run_id,1,event_id,role,'sample','run'
    FROM uses WHERE role='input' AND NOT is_trashed('record',record_id) AND NOT is_trashed('sample',sample_id)
    UNION ALL
    SELECT run_id,1,sample_id,sample_version,event_id,role,'run','sample'
    FROM uses WHERE role='output' AND NOT is_trashed('record',record_id) AND NOT is_trashed('sample',sample_id)
    ${assetSelect}
    UNION ALL
    SELECT i.input_id,1,i.analysis_id,a.version,a.operation_id,'analysis',i.kind,'analysis'
      FROM analysis_inputs i JOIN visible_analyses v USING(space_id,analysis_id)
      JOIN analysis_events a USING(space_id,analysis_id)
      WHERE a.snapshot->>'action'='revise' AND EXISTS (SELECT FROM wanted w
        WHERE (w.kind,w.id,w.v)=(i.kind,i.input_id,1) OR (w.kind,w.id,w.v)=('analysis',i.analysis_id,a.version))
    UNION ALL
    SELECT m.record_id,r.version,m.measurement_id,1,m.measurement_id,'record','record','measurement'
      FROM measurements m JOIN revisions r ON (r.space_id,r.id)=(m.space_id,m.revision_id)
      WHERE m.space_id=current_space() AND NOT is_trashed('record',m.record_id)
        AND NOT is_trashed('measurement',m.measurement_id)
        AND EXISTS (SELECT FROM wanted w WHERE (w.kind,w.id,w.v)=('record',m.record_id,r.version)
          OR (w.kind,w.id,w.v)=('measurement',m.measurement_id,1))
    ORDER BY source,src,v,target,dst,n,event_id,action LIMIT $4`, [...params(refs), maxEdges + 1])
  return rows
}

// Legacy labels can contain directional marks that a trace consumer must reject.
// Quote the marker's opening bracket too, so literal text cannot impersonate a mark.
// Apply once, after validation, only to the outgoing display projection.
function displayText(text: string) {
  return text.replace(/[\u061C\u200E\u200F]|\[(?=U\+(?:005B|061C|200E|200F)\])/gu,
    char => '[U+' + char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0') + ']')
}

function displayNode(node: TraceNode): TraceNode {
  const label = displayText(node.label)
  return node.kind === 'sample'
    ? { ...node, label, state: displayText(node.state) }
    : { ...node, label }
}

// Internal sample slice. The caller owns the authenticated account lock
// and the business-role transaction until read() settles.
export function sampleTracePort(db: PoolClient, storage?: Storage): TracePort {
  return { async read(request, signal) {
    signal?.throwIfAborted()
    if (!Check(traceRef, request)) return null
    const root = ref(request.kind, request.id, request.version)
    const assets = assetReader(storage, signal)
    const [first] = await nodes(db, [root], assets)
    signal?.throwIfAborted()
    if (!first) return null
    const found = new Map([[key(root), root]])
    const edges = new Map<string, TraceEdge>()
    let batch = [root], truncated = false
    for (let level = 0; batch.length; level++) {
      const rows = await incident(db, batch)
      signal?.throwIfAborted()
      const next: TraceRef[] = []
      for (const row of rows) {
        const from = ref(row.source, row.src, row.v), to = ref(row.target, row.dst, row.n)
        const event = row.source === 'source' ? row.event_id + '/' + row.action : row.event_id
        const id = edgeId(event, from, to)
        if (edges.has(id)) continue
        const role = roles.get(row.action)
        if (!role) throw new Error('INVALID_SAMPLE_INDEX')
        const other = found.has(key(from)) ? to : from
        const unseen = !found.has(key(other))
        if (edges.size >= maxEdges || (unseen && (found.size >= maxNodes || level >= maxDepth))) {
          truncated = true
          continue
        }
        if (unseen) {
          found.set(key(other), other)
          next.push(other)
        }
        edges.set(id, { id, from, to, role })
      }
      if (rows.length > maxEdges) truncated = true
      batch = next
    }
    const rest = [...found.values()].slice(1)
    const result = { root, nodes: [first, ...(rest.length ? await nodes(db, rest, assets) : [])],
      edges: [...edges.values()], truncated }
    signal?.throwIfAborted()
    if (result.nodes.length !== found.size || !isTraceSnapshot(result, root)) throw new Error('INVALID_SAMPLE_TRACE')
    return { ...result, nodes: result.nodes.map(displayNode) }
  } }
}
