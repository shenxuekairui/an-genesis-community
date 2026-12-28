import { randomUUID } from 'node:crypto'
import { methodGraph, exportableMethod, type SaveMethod } from '../../../contracts/workflow-method.ts'
import type { MethodBinding } from '../../../contracts/workflow-method.ts'
import type { CreateWorkflow, WorkflowDetail } from '../../../contracts/workflows.ts'
import { renderTemplate } from '../../../modules/render/template/index.ts'
import { invalid, type Context } from '../records/store.ts'
import { verifyExperiments } from './method-experiments.ts'
import { create, patch, read } from './store.ts'

export function blankWorkflow(method: MethodBinding): CreateWorkflow {
  const { snapshot } = method
  const groups = method.kind === 'plan' ? method.groups : 1
  const graph = methodGraph(snapshot)
  const steps: CreateWorkflow['steps'] = []
  const relations: NonNullable<CreateWorkflow['graph']> = []
  for (let group = 1; group <= groups; group++) {
    const offset = steps.length
    snapshot.steps.forEach(({ action }, i) => {
      const row = graph[i]!
      relations.push({ ...row, dependsOn: row.dependsOn.map(n => n + offset) })
      steps.push({ id: randomUUID(), order: steps.length + 1, state: 'planned', recordRefs: [],
        action: groups === 1 ? action : '第 ' + group + ' 组 · ' + action })
    })
  }
  const title = method.kind === 'template' ? snapshot.title : snapshot.title + ' · 新计划'
  return { title, question: title, steps, graph: relations, gaps: [], todos: [] }
}

function markdown(snapshot: SaveMethod['snapshot']) {
  if (!exportableMethod(snapshot)) throw invalid()
  try { return renderTemplate(snapshot) } catch { throw invalid() }
}

export function methodMarkdown(flow: WorkflowDetail) {
  if (flow.method?.kind !== 'template') throw invalid()
  return { markdown: markdown(flow.method.snapshot) }
}

export async function saveWorkflowMethod(ctx: Context, id: string, input: SaveMethod) {
  const source = await read(ctx.db, id, input.version)
  const previous = source.method?.kind === 'template' ? source.method.snapshot : undefined
  const { snapshot } = input
  if (snapshot.version !== (previous?.version ?? 0) + 1 || !input.approved || !source.steps.length) throw invalid()
  markdown(snapshot)
  await verifyExperiments(ctx.db, snapshot, input.experiments)
  const method = { kind: 'template', snapshot, ...(input.experiments.length ? { experiments: input.experiments } : {}) } as const
  const changes = blankWorkflow(method)
  if (previous) return patch(ctx, id, { baseVersion: input.version, changes }, method)
  return create(ctx, changes, method)
}

export async function newPlan(ctx: Context, id: string, version: number, groups: number) {
  const source = await read(ctx.db, id, version)
  if (source.method?.kind !== 'template' || !Number.isInteger(groups) || groups < 1 || groups > 20) throw invalid()
  const { snapshot } = source.method
  if (snapshot.steps.length * groups > 256) throw invalid()
  const binding = { ...source.method, kind: 'plan', groups, code: source.code } as const
  return create(ctx, blankWorkflow(binding), binding)
}
