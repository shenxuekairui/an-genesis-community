import { Type as T } from '@sinclair/typebox'
import { Check, Equal } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import { id } from '../../../contracts/identity.ts'
import { recordReceipt, type RecordDetail } from '../../../contracts/records.ts'
import { isWorkflowDetail, type WorkflowDetail } from '../../../contracts/workflows.ts'
import { preservesAttempts } from '../../../contracts/workflow-graph.ts'
import { verifyExperiments } from '../workflows/method-experiments.ts'
import { workflowSupplement } from '../workflows/workflow-supplement.ts'
import type { TemplateVersion } from '../../../contracts/template-version.ts'
import type { planRestoreIds } from './restore-ids.ts'

type Plan = ReturnType<typeof planRestoreIds>
export type BackupWorkflow = {
  snapshot: WorkflowDetail, operationId: string, authorId: string, committedAt: string,
}
const rowSchema = T.Object({
  snapshot: T.Unknown(), operationId: id, authorId: id,
  committedAt: T.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{6}Z$' }),
}, { additionalProperties: false })

function invalid(): never { throw new Error('INVALID_RESTORE_WORKFLOWS') }

function history(rows: readonly BackupWorkflow[]) {
  if (!Array.isArray(rows)) invalid()
  const ordered: BackupWorkflow[] = []
  const operations = new Set<string>()
  for (const input of rows) {
    const row: BackupWorkflow = structuredClone(input)
    if (!Check(rowSchema, row) || !isWorkflowDetail(row.snapshot) || operations.has(row.operationId)) invalid()
    operations.add(row.operationId)
    // Round-trip the calendar fields only. Keep all six original fractional digits.
    const millis = row.committedAt.slice(0, 23) + 'Z'
    if (millis.startsWith('0000-') || new Date(millis).toISOString() !== millis) invalid()
    ordered.push(row)
  }
  ordered.sort(({ snapshot: a }, { snapshot: b }) =>
    a.workflowId.localeCompare(b.workflowId) || a.version - b.version)
  const codes = new Set<string>()
  const versions = new Map<string, WorkflowDetail>()
  let previous: WorkflowDetail | undefined
  for (const { snapshot } of ordered) {
    if (previous?.workflowId === snapshot.workflowId) {
      if (snapshot.version !== previous.version + 1 || snapshot.code !== previous.code ||
          snapshot.method?.kind !== previous.method?.kind ||
          (snapshot.method?.kind === 'plan' && !Equal(snapshot.method, previous.method)) ||
          !preservesAttempts(previous, snapshot)) invalid()
    } else {
      if (snapshot.version !== 1 || codes.has(snapshot.code)) invalid()
      codes.add(snapshot.code)
    }
    previous = snapshot
    versions.set(snapshot.code + '/' + snapshot.version, snapshot)
  }
  for (const { snapshot: { method } } of ordered) {
    if (method?.kind !== 'plan') continue
    const pinned = versions.get(method.code + '/' + method.snapshot.version)?.method
    if (pinned?.kind !== 'template' || !Equal(method.snapshot, pinned.snapshot) ||
        !Equal(method.experiments, pinned.experiments)) invalid()
  }
  return { ordered, count: codes.size }
}

// Use the caller's authenticated, locked backup transaction. The immutable
// step arrays are authoritative. Migration 007 derives workflow_pins on insert.
export async function readBackupWorkflows(db: PoolClient): Promise<BackupWorkflow[]> {
  try {
    const { rows } = await db.query<BackupWorkflow>(`SELECT snapshot, operation_id AS "operationId",
      author_id AS "authorId", to_char(committed_at AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "committedAt"
      FROM workflow_versions WHERE space_id=current_space() ORDER BY workflow_id, version`)
    const { ordered } = history(rows)
    const cache = new Map<string, TemplateVersion>()
    for (const { snapshot: { method } } of ordered) {
      if (method?.kind === 'template' && method.experiments) {
        await verifyExperiments(db, method.snapshot, method.experiments, cache)
      }
    }
    return ordered
  } catch { invalid() }
}

// Use the original heads from the same backup after remapRecords has
// established a contiguous revision chain for each record.
export function remapWorkflows(plan: Plan, rows: readonly BackupWorkflow[],
  heads: readonly RecordDetail[]): BackupWorkflow[] {
  try {
    const { ordered, count } = history(rows)
    if (count !== plan.count('workflow') || !Array.isArray(heads) || heads.length !== plan.count('record')) invalid()
    const records = new Map<string, { recordId: string, version: number }>()
    for (const { recordId, version } of heads) {
      if (!Check(recordReceipt.properties.version, version) || records.has(recordId)) invalid()
      records.set(recordId, { recordId: plan.remap('record', recordId), version })
    }
    for (const row of ordered) {
      row.authorId = plan.remap('actor', row.authorId)
      row.operationId = plan.privateId('operation', row.operationId)
      const workflow = row.snapshot
      const before = workflowSupplement(workflow, id => plan.before('template', id).ref)
      workflow.workflowId = plan.remap('workflow', workflow.workflowId)
      for (const pin of workflow.method?.experiments ?? []) pin.templateId = plan.remap('template', pin.templateId)
      for (const step of workflow.steps) {
        step.id = plan.privateId('step', step.id)
        step.recordRefs = step.recordRefs.map(({ recordId, version }) => {
          const record = records.get(recordId)
          if (!record || version > record.version) invalid()
          return { recordId: record.recordId, version }
        })
      }
      if (!Equal(before, workflowSupplement(workflow, id => plan.after('template', id).ref))) invalid()
    }
    return ordered
  } catch { invalid() }
}
