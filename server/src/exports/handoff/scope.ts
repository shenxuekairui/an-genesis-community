import { isDeepStrictEqual } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import type { HandoffInput } from '../../../../contracts/handoff-input.ts'
import { containsMethodPath } from '../../../../contracts/method-path.ts'
import { processSnapshot } from '../../../../contracts/process.ts'
import { recordDetail, type RecordDetail } from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import type { WorkflowDetail } from '../../../../contracts/workflows.ts'
import { invalid, missing, type Access } from '../../records/store.ts'
import { detail } from '../../sources/service.ts'
import { read } from '../../workflows/store.ts'
import { projectPinnedWorkflow } from '../process-projection.ts'
import {
  handoffSelection, label, recordKey, refsOf, selectScope, sourceKey, type HandoffSelection,
} from './scope-selection.ts'

export { handoffSelection, type HandoffSelection }
export type HandoffProjection = Pick<HandoffInput, 'process' | 'graph' | 'method' | 'runs' | 'sources'>

type Pin = {
  recordId: string, version: number, revisionId: string, positions: [number, number][], snapshot: unknown
}

async function pinnedRecords(db: PoolClient, flow: WorkflowDetail) {
  // One snapshot per revision, but reconcile *every occurrence*, including
  // the order of references inside a step. Missing/hidden pins fail closed.
  const { rows } = await db.query<Pin>(`SELECT p.record_id AS "recordId", p.record_version AS version,
      p.positions, r.id AS "revisionId", r.snapshot
    FROM (SELECT space_id,record_id,record_version,
        jsonb_agg(jsonb_build_array(step_order,ref_order) ORDER BY step_order,ref_order) AS positions
      FROM workflow_pins WHERE space_id=current_space() AND workflow_id=$1 AND version=$2
      GROUP BY space_id,record_id,record_version) p
    JOIN revisions r ON (r.space_id,r.record_id,r.version)=(p.space_id,p.record_id,p.record_version)
    WHERE NOT is_trashed('record',r.record_id)
      AND (r.snapshot->>'runId' IS NULL OR EXISTS (SELECT FROM runs u
        WHERE u.space_id=r.space_id AND u.record_id=r.record_id AND u.id=(r.snapshot->>'runId')::uuid))`,
  [flow.workflowId, flow.version])
  const expected = new Map<string, Pin['positions']>()
  for (const step of flow.steps) {
    step.recordRefs.forEach((ref, i) => {
      const key = recordKey(ref)
      const positions = expected.get(key) ?? []
      positions.push([step.order, i + 1])
      expected.set(key, positions)
    })
  }
  const byKey = new Map<string, RecordDetail>()
  for (const pin of rows) {
    const key = recordKey(pin), row = pin.snapshot
    if (!expected.has(key) || !isDeepStrictEqual(expected.get(key), pin.positions) ||
        !Check(recordDetail, row) || recordKey(row) !== key || row.revisionId !== pin.revisionId) throw missing()
    expected.delete(key)
    byKey.set(key, row)
  }
  if (expected.size) throw missing()
  return [...byKey.keys()].sort().map(key => byKey.get(key)!)
}

async function loadSources(db: PoolClient, rows: RecordDetail[]) {
  const sources = new Map<string, SourceDetail>()
  for (const row of rows) {
    for (const ref of refsOf(row)) {
      const key = sourceKey(ref)
      if (sources.has(key)) continue
      const source = await detail(db, ref.sourceId, ref.version)
      if (sourceKey(source) !== key) throw missing()
      sources.set(key, source)
    }
  }
  return sources
}

// Use the same projection before deduplicating graph roles and at the final
// renderer boundary. Hide the whole field, not fragments of paths with spaces.
const privateText = /[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}|\\|:\/\/|[a-z]:\/|(?:^|[\s（("':：])(?:~|\.{1,2})?\/[^\s/]+[/.]/iu
// A short absolute filename may directly follow Chinese prose. Require a
// filename suffix here so ordinary ratios such as mg/kg/h remain readable.
const shortFile = /(?:^|[^a-z\d_.-])\/[\p{L}\p{N}_.-]+\/[\p{L}\p{N}_.-]+\.[a-z]/iu
export function displayText(value: string) {
  const text = value.normalize('NFKC')
  return privateText.test(text) || shortFile.test(text) || containsMethodPath(text) ? '（路径或标识已隐藏）' : value
}

function project(
  scope: ReturnType<typeof selectScope>, asOf: string, details: Map<string, SourceDetail>,
) {
  const { cropped, retained, oldOrders, method } = scope
  const pinned = projectPinnedWorkflow(cropped, asOf, asOf, retained.map(item => item.revision), [...details.values()])
  // The process DTO only contains display values. Do not scan or serialize
  // raw records, the private source manifests or the template binding here.
  const safe = (value: unknown): unknown => JSON.parse(JSON.stringify(value,
    (_, item) => typeof item === 'string' ? displayText(item) : item))
  const process = safe(pinned)
  if (!Check(processSnapshot.anyOf[1], process)) throw invalid()
  const graph = cropped.graph?.map(({ inputs, outputs, ...links }) => ({
    ...links,
    ...(inputs && { inputs: [...new Set(inputs.map(displayText))] }),
    ...(outputs && { outputs: [...new Set(outputs.map(displayText))] }),
  }))
  const runs = new Map<string, HandoffProjection['runs'][number]>()
  const codes = new Map<string, string>()
  const records = retained.map(({ selectionCode, revision }, i) => {
    const { recordId, revisionId, version, runId } = revision
    const row = process.records[i]
    if (!row || row.code !== label('R', i + 1) || row.version !== version) throw missing()
    if (runId) {
      const run = runs.get(runId) ?? { code: label('RUN', runs.size + 1), records: [] }
      run.records.push(row.code)
      runs.set(runId, run)
    }
    // Bind to actual projected codes, including event-only references and
    // several versions of the same source. Never use a filename as a key.
    const evidence = [row, ...row.events].flatMap(item => item.evidence)
    refsOf(revision).forEach((ref, j) => {
      const item = evidence[j], prior = codes.get(ref.sourceId)
      if (!item || ref.version !== item.version || (prior && prior !== item.code)) throw missing()
      codes.set(ref.sourceId, item.code)
    })
    return { selectionCode, code: row.code, recordId, revisionId, version, ...(runId && { runId }) }
  })
  const sources: HandoffProjection['sources'] = []
  const sourcePins = [...details.values()].map(({ sourceId, version, source, files }) => {
    const code = codes.get(sourceId), selectionCode = scope.sources.get(sourceId)
    if (!code || !selectionCode) throw missing()
    const slots = source.kind === 'managed' ? source.files.map(({ bytes, sha256 }, i) => ({
      slot: i + 1, fileId: files[i]!.fileId, state: files[i]!.state, bytes, sha256,
    })) : []
    if (source.kind === 'managed') {
      sources.push({ code, version, kind: source.kind, files: slots.map(({ slot, state }) => ({
        name: '原件 ' + slot, status: state === 'pending' ? 'missing' : 'unselected',
      })) })
    } else sources.push({ code, version, kind: source.kind })
    return { code, selectionCode, sourceId, version, slots }
  })
  const projection: HandoffProjection = {
    process, ...(graph && { graph }), ...(method && { method: structuredClone(method) }),
    runs: structuredClone([...runs.values()]), sources,
  }
  // Original selection codes can differ from the package codes after a cut.
  // Keep this server-only resolver out of JSON and the renderer's input.
  const bindings = {
    workflowId: cropped.workflowId, version: cropped.version, asOf, stepOrders: oldOrders,
    records, runs: [...runs].map(([runId, { code }]) => ({ code, runId })), sources: sourcePins,
  }
  return { projection, bindings: () => structuredClone(bindings) }
}

export type HandoffScope = ReturnType<typeof project>
export type HandoffBindings = ReturnType<HandoffScope['bindings']>

// Called inside authorized() under the account lock, after enterBusiness().
// For the owner's private selection screen only, request excludeRefs: [] so
// all discussion choices are visible. Bind the screen to this exact version.
// Never derive a new exclusion list from a previously filtered projection.
// Match original slots by (selectionCode, version, slot), not package code.
// Measurements, analyses and original verification belong to subsequent
// stages under that lock. No file reads or grants here.
export async function readHandoffScope(
  { db, actor }: Pick<Access, 'db' | 'actor'>, input: HandoffSelection,
): Promise<HandoffScope> {
  if (!Check(handoffSelection, input)) throw invalid()
  const choice = structuredClone(input)
  const { workflowId, version } = choice
  const { rows: [cutoff] } = await db.query<{ asOf: string }>(
    `SELECT to_char(committed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "asOf"
    FROM workflow_versions WHERE space_id=current_space() AND workflow_id=$1 AND version=$2
      AND current_user='eln_app' AND current_space()=$3::uuid AND EXISTS (
        SELECT FROM space_authors WHERE space_id=current_space() AND account_id=$4)`,
    [workflowId, version, actor.spaceId, actor.id])
  if (!cutoff) throw missing()
  // read(), not revision(): decorated actions can retain excluded graph edges.
  const flow = await read(db, workflowId, version)
  if (flow.version !== version || flow.method?.kind === 'template') throw missing()
  const scope = selectScope(flow, await pinnedRecords(db, flow), choice)
  const details = await loadSources(db, scope.retained.map(item => item.revision))
  return project(scope, cutoff.asOf, details)
}
