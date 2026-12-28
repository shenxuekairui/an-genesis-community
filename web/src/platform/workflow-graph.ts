import type { WorkflowGraph } from '../../../contracts/workflow-graph.ts'
import type { WorkflowDetail } from '../../../contracts/workflows.ts'
import type { DraftStep } from './workflow-draft.ts'

export type DraftRelation = {
  deps: string[], retry?: string, optional?: boolean, inputs?: string, outputs?: string
}

export function relationFor(flow: WorkflowDetail, index: number): DraftRelation {
  const row = flow.graph![index]!
  return {
    deps: row.dependsOn.map(n => flow.steps[n - 1]!.id),
    ...(row.retryOf ? { retry: flow.steps[row.retryOf - 1]!.id } : {}),
    ...(row.optional ? { optional: true } : {}),
    ...(row.inputs ? { inputs: row.inputs.join('、') } : {}),
    ...(row.outputs ? { outputs: row.outputs.join('、') } : {}),
  }
}

export function viewRelations(flow: WorkflowDetail) {
  return flow.graph?.map((row, i) => ({
    stepId: flow.steps[i]!.id, optional: row.optional, inputRoles: row.inputs, outputRoles: row.outputs,
    dependsOnIds: row.dependsOn.map(n => flow.steps[n - 1]!.id),
    retryOfStepId: row.retryOf ? flow.steps[row.retryOf - 1]!.id : undefined,
  }))
}

export function graphFor(steps: DraftStep[]): WorkflowGraph {
  const positions = new Map(steps.map((step, i) => [step.id, i + 1]))
  const position = (id: string) => positions.get(id) ?? steps.length + 1
  const roles = (value = '') => [...new Set(value.split('、').map(text => text.trim()).filter(Boolean))]
  return steps.map(({ relation: row }) => {
    const inputs = roles(row?.inputs), outputs = roles(row?.outputs)
    return {
      dependsOn: (row?.deps ?? []).map(position),
      ...(row?.retry ? { retryOf: position(row.retry) } : {}),
      ...(row?.optional ? { optional: true } : {}),
      ...(inputs.length ? { inputs } : {}), ...(outputs.length ? { outputs } : {}),
    }
  })
}
