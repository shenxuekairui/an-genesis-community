import type { RecordDetail } from '../../../contracts/records.ts'
import type { CreateWorkflow, WorkflowReceipt } from '../../../contracts/workflows.ts'
import { formatRecordKind } from '../views/workflow/index.ts'
import type { WorkflowPage } from './workflow-client.ts'
import { validGraph } from '../../../contracts/workflow-graph.ts'
import { graphFor, relationFor, type DraftRelation } from './workflow-graph.ts'

type Step = CreateWorkflow['steps'][number]
type Source = Pick<RecordDetail, 'recordId' | 'version' | 'body' | 'kind' | 'occurred' | 'execution' | 'sections'>
export type DraftStep = Omit<Step, 'order' | 'state' | 'recordRefs'> & {
  state: Step['state'] | '', sources: Source[], relation?: DraftRelation
}
export type WorkflowDraft = {
  graph?: boolean
  savedSteps?: readonly DraftStep[]
  base?: WorkflowReceipt
  question: string
  title: string
  steps: DraftStep[]
  gaps: string[]
  todos: string[]
  confirmed: boolean
}

export function draftFor(page?: WorkflowPage): WorkflowDraft {
  if (!page) return { question: '', title: '', steps: [], gaps: [], todos: [], confirmed: false }
  const { detail, snapshot, pins } = page
  // The projection adds computed gaps and pending actions. Only edit authored
  // fields, otherwise a generated action would survive completion of its step.
  const sources = new Map(snapshot.records.map(row => [row.code, { ...row, ...pins.get(row.code)! }]))
  const steps = detail.steps.map(({ order: _order, recordRefs: _refs, ...step }, i) => ({
    ...step, sources: snapshot.steps[i]!.records.map(code => sources.get(code)!),
    ...(detail.graph ? { relation: relationFor(detail, i) } : {}),
  }))
  return {
    base: { workflowId: detail.workflowId, version: detail.version },
    ...(detail.graph ? { graph: true } : {}),
    question: detail.question, title: detail.title, gaps: detail.gaps, todos: detail.todos, confirmed: false,
    steps, savedSteps: steps,
  }
}

export function caption(record: Source) {
  const body = Array.from(record.body.trim().split(/\r?\n/, 1)[0] ?? '').slice(0, 96).join('')
  return formatRecordKind(record.kind) + ' · ' + (body || record.occurred.localDate || '无正文')
}

export function stepFor(record?: Source): DraftStep {
  const execution = record?.kind === 'discussion' ? undefined : record?.execution
  return {
    id: crypto.randomUUID(), action: record ? caption(record) : '', sources: record ? [record] : [],
    state: execution === 'running' || execution === 'aborted' || execution === 'planned' ? execution :
      execution === 'ended' ? 'done' : execution === 'cancelled' ? 'skipped' : '',
  }
}

export function chronological(steps: DraftStep[]) {
  function time({ sources }: DraftStep) {
    return sources.flatMap(({ occurred }) => occurred.localDate
      ? [occurred.localDate + ' ' + (occurred.localTime ?? '')] : []).sort()[0] ?? '~'
  }
  // Compare local calendar values without fabricating a time or UTC offset.
  return steps.toSorted((a, b) => time(a) < time(b) ? -1 : time(a) > time(b) ? 1 : 0)
}

export function pendingActions(draft: WorkflowDraft) {
  const fromRecords = new Map<string, string>()
  for (const { sources } of draft.steps) {
    for (const pin of sources) {
      if (pin.sections.todo?.trim()) {
        fromRecords.set(pin.recordId + '/' + pin.version, caption(pin) + ' · ' + pin.sections.todo)
      }
    }
  }
  const fromSteps = draft.steps.flatMap(({ state, next, action }, i) => state === 'planned' || state === 'running'
    ? ['第 ' + (i + 1) + ' 步 ' + (next?.trim() || action.trim())] : [])
  return [...fromRecords.values(), ...fromSteps]
}

export function compose(draft: WorkflowDraft): CreateWorkflow | undefined {
  const question = draft.question.trim()
  const title = draft.title.trim()
  const gaps = draft.gaps.filter(item => item.trim())
  const todos = draft.todos.filter(item => item.trim())
  if (!question || !draft.steps.length || (!draft.confirmed && (todos.length || pendingActions(draft).length))) return
  const steps: Step[] = []
  for (const { sources, id, action, state, relation: _, ...fields } of draft.steps) {
    if (!action.trim() || !state) return
    const recordRefs = sources.map(({ recordId, version }) => ({ recordId, version }))
    const optional = Object.fromEntries(Object.entries(fields).filter(([, value]) => value?.trim()))
    steps.push({ id, order: steps.length + 1, action: action.trim(), state, recordRefs, ...optional })
  }
  const graph = draft.graph || draft.steps.some(s => s.relation) ? graphFor(draft.steps) : undefined
  const body = { question, ...(title ? { title } : {}), steps, gaps, todos, ...(graph ? { graph } : {}) }
  if (validGraph(body)) return body
}
