import { createHash } from 'node:crypto'
import type { WorkflowDetail } from '../../../contracts/workflows.ts'

// Append to the existing K7 workflow tuple. An absent extension contributes
// no bytes to pre-graph inventories. Template UUIDs change on restore, so only
// the paired comparison refs may enter the digest.
export function workflowSupplement({ graph, method }: WorkflowDetail, templateRef?: (id: string) => string): string[] {
  if (!graph && !method) return []
  const edges = graph?.map(row => [
    row.dependsOn, row.retryOf ?? null, row.optional ?? null, row.inputs ?? null, row.outputs ?? null,
  ])
  const pins = method?.experiments?.map(({ templateId, version }) => {
    const ref = templateRef?.(templateId)
    if (!ref) throw new Error('INVALID_WORKFLOW_EVIDENCE')
    return [ref, version]
  })
  const snapshot = method?.snapshot
  const structure = snapshot && [
    snapshot.scope, snapshot.execution, snapshot.title, snapshot.version,
    snapshot.steps.map(s => [
      s.action, s.dependsOn, s.optional, s.inputs, s.outputs, s.rule ?? null,
      s.experiment ? [s.experiment.title, s.experiment.version] : null,
      s.fields.map(f => [f.label, f.unit ?? null, f.proposed ? [f.proposed.role, f.proposed.value] : null]),
    ]),
  ]
  const payload = ['workflow-graph-method/1', edges ?? null, method?.kind ?? null, structure ?? null,
    method?.kind === 'plan' ? [method.code, method.groups] : null, pins ?? null]
  return [createHash('sha256').update(JSON.stringify(payload)).digest('hex')]
}
