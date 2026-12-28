import { Type as T, type Static } from '@sinclair/typebox'
import { Equal } from '@sinclair/typebox/value'
import type { CreateWorkflow, WorkflowDetail } from './workflows.ts'

// One row per step, using one-based positions within this immutable revision.
// Never persist foreign IDs inside the graph: K7 can remap step identities independently.
const ordinal = T.Integer({ minimum: 1, maximum: 2147483647 })
const roles = T.Array(T.String({ pattern: '\\S', maxLength: 96 }), { uniqueItems: true, maxItems: 32 })
export const workflowGraph = T.Array(T.Object({
  dependsOn: T.Array(ordinal, { uniqueItems: true }),
  retryOf: T.Optional(ordinal), optional: T.Optional(T.Boolean()),
  inputs: T.Optional(roles), outputs: T.Optional(roles),
}, { additionalProperties: false }))
export type WorkflowGraph = Static<typeof workflowGraph>

export function validGraph({ graph, steps }: {
  graph?: WorkflowGraph, steps: Pick<CreateWorkflow['steps'][number], 'state'>[],
}) {
  if (!graph) return true
  if (graph.length !== steps.length) return false
  const next = graph.map(() => [] as number[])
  const count = graph.map(() => 0)
  for (const [i, row] of graph.entries()) {
    if (row.retryOf && !['done', 'aborted'].includes(steps[row.retryOf - 1]?.state ?? '')) return false
    // A retry is not a prerequisite. Both links still imply a temporal order.
    const earlier = new Set(row.dependsOn)
    if (earlier.size !== row.dependsOn.length) return false
    if (row.retryOf) earlier.add(row.retryOf)
    for (const n of earlier) {
      if (!next[n - 1]) return false
      next[n - 1]!.push(i)
    }
    count[i] = earlier.size
  }
  const ready = count.flatMap((n, i) => n === 0 ? [i] : [])
  for (let i = 0; i < ready.length; i++) {
    for (const child of next[ready[i]!]!) if (--count[child]! === 0) ready.push(child)
  }
  return ready.length === graph.length
}

function attempts(flow: CreateWorkflow) {
  const byId = new Map<string, { retryOf?: string, dependencies: string[], content: object }>()
  flow.steps.forEach(({ id, order: _, ...fields }, i) => {
    const { dependsOn = [], retryOf, ...roles } = flow.graph?.[i] ?? {}
    byId.set(id, {
      ...(retryOf ? { retryOf: flow.steps[retryOf - 1]!.id } : {}),
      dependencies: dependsOn.map(n => flow.steps[n - 1]!.id).sort(),
      content: { ...fields, ...roles },
    })
  })
  return byId
}

// Called after the version check in the same authorized write transaction.
export function preservesAttempts(before: CreateWorkflow, after: CreateWorkflow) {
  if (!validGraph(after) || (before.graph && !after.graph)) return false
  const previous = attempts(before), current = attempts(after)
  const completed = new Set(before.steps.filter(s => s.state === 'aborted' || s.state === 'done').map(s => s.id))
  for (const [id, old] of previous) {
    if (old.retryOf && current.get(id)?.retryOf !== old.retryOf) return false
  }
  for (const [id, row] of current) {
    if (!row.retryOf) continue
    const old = previous.get(id)
    if (old && old.retryOf !== row.retryOf) return false
    const source = previous.get(row.retryOf)
    if (source && completed.has(row.retryOf) && !Equal(source, current.get(row.retryOf))) return false
  }
  return true
}

export function processStepFields(flow: CreateWorkflow & Pick<WorkflowDetail, 'method'>, index: number) {
  const { id: _, order: __, recordRefs: ___, ...fields } = flow.steps[index]!
  const row = flow.graph?.[index]
  if (!row || flow.method?.kind === 'template') return fields
  const notes = [
    index === 0 && flow.method?.kind === 'plan'
      ? '固定方法 ' + flow.method.code + ' 第 ' + flow.method.snapshot.version + ' 版' : '',
    row.dependsOn.length ? '前置步骤 ' + row.dependsOn.join('、') : '',
    row.retryOf ? '重做自第 ' + row.retryOf + ' 步' : '',
    row.optional ? '可选步骤' : '',
    row.inputs?.length ? '输入角色 ' + row.inputs.join('、') : '',
    row.outputs?.length ? '产出角色 ' + row.outputs.join('、') : '',
  ].filter(Boolean)
  if (notes.length) fields.action += '（' + notes.join('，') + '）'
  return fields
}
