import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { isPreviewRequest, modelTarget, previewRequest } from './model-preview.ts'
import { preservesAttempts } from './workflow-graph.ts'
import {
  isEditWorkflow, isWorkflowDetail, workflowReceipt, type EditWorkflow, type WorkflowDetail,
} from './workflows.ts'

const closed = { additionalProperties: false }
const relation = T.Object({
  suggestionId: id, workflow: workflowReceipt, target: modelTarget, stepId: id, prerequisiteId: id,
  reason: T.String({ minLength: 1, maxLength: 4096 }), confirmDependency: T.Literal(true),
}, closed)
export const relationAdoption = T.Object({ scope: previewRequest, decision: relation }, closed)
export type RelationAdoption = Static<typeof relationAdoption>
export type RelationDecision = Static<typeof relation>
export const relationUndo = T.Object({ saved: workflowReceipt, suggestionId: id }, closed)
export type RelationUndo = Static<typeof relationUndo>

export function isRelationAdoption(value: unknown): value is RelationAdoption {
  if (!Check(relationAdoption, value) || !isPreviewRequest(value.scope)) return false
  const { target, stepId, prerequisiteId, reason } = value.decision
  return stepId !== prerequisiteId && !!reason.trim() && !/[\u0000\p{Cs}]/u.test(reason) &&
    value.scope.targetVersions.some(item => item.recordId === target.recordId && item.version === target.version)
}

// Only the human selects the steps and the direction. Never interpret an
// identifier, a retry or an instruction embedded in a candidate's free text.
export function relationshipEdit(flow: WorkflowDetail, decision: RelationDecision): EditWorkflow | null {
  if (!isWorkflowDetail(flow) || flow.method?.kind === 'template' || !Check(relation, decision) ||
      flow.workflowId !== decision.workflow.workflowId || flow.version !== decision.workflow.version ||
      !decision.reason.trim()) return null
  const child = flow.steps.findIndex(item => item.id === decision.stepId)
  const parent = flow.steps.findIndex(item => item.id === decision.prerequisiteId)
  const { target } = decision
  if (child < 0 || parent < 0 || child === parent || !flow.steps[child]!.recordRefs.some(ref =>
    ref.recordId === target.recordId && ref.version === target.version)) return null
  const { question, title, gaps, todos } = flow
  const steps = structuredClone(flow.steps)
  const graph = structuredClone(flow.graph ?? steps.map(() => ({ dependsOn: [] as number[] })))
  const dependencies = graph[child]!.dependsOn
  if (dependencies.includes(parent + 1)) return null
  dependencies.push(parent + 1)
  const step = steps[child]!
  step.reason = [step.reason, '前置关系核对意见　' + decision.reason].filter(Boolean).join('\n')
  const changes = { question, title, steps, graph, gaps, todos }
  const edit = { baseVersion: flow.version, changes }
  return isEditWorkflow(edit) && preservesAttempts(flow, changes) ? edit : null
}
