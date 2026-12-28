import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from './identity.ts'
import { processSnapshot } from './process.ts'
import { recordReceipt } from './records.ts'
import { validGraph, workflowGraph } from './workflow-graph.ts'
import { methodBinding, validMethodBinding } from './workflow-method.ts'

const closed = { additionalProperties: false }
const version = recordReceipt.properties.version
const display = processSnapshot.anyOf[1].properties
const fields = T.Omit(display.steps.items, ['records']).properties
const pin = T.Object({ recordId: id, version }, closed)
const step = T.Object({
  id, order: version, ...fields, recordRefs: T.Array(pin, { uniqueItems: true }),
}, closed)

const content = {
  question: display.question, title: T.Optional(display.title), steps: T.Array(step),
  gaps: T.Optional(display.gaps), todos: T.Optional(display.todos),
  graph: T.Optional(workflowGraph),
}
export const createWorkflow = T.Object(content, closed)
export const editWorkflow = T.Object({ baseVersion: version, changes: createWorkflow }, closed)
export const workflowReceipt = T.Object({ workflowId: id, version }, closed)
export const workflowDetail = T.Object({
  ...workflowReceipt.properties, ...content,
  method: T.Optional(methodBinding),
  code: T.String({ pattern: '^WF-[0-9]{1,12}$' }),
  title: display.title, gaps: display.gaps, todos: display.todos,
}, closed)
const summary = T.Pick(workflowDetail, ['workflowId', 'version', 'code', 'title'], closed)
export const workflowList = T.Object({ items: T.Array(summary) }, closed)
export type WorkflowList = Static<typeof workflowList>

export type CreateWorkflow = Static<typeof createWorkflow>
export type EditWorkflow = Static<typeof editWorkflow>
export type WorkflowDetail = Static<typeof workflowDetail>
export type WorkflowReceipt = Static<typeof workflowReceipt>

function safeText(value: unknown): boolean {
  if (typeof value === 'string') return !/[\u0000\ud800-\udfff]/u.test(value)
  if (value && typeof value === 'object') return Object.values(value).every(safeText)
  return value !== undefined
}

// IDs are stable across reordering. order is a display ordinal, never a
// date, a record identity or a link to an execution.
function consistent(value: CreateWorkflow) {
  if (!safeText(value)) return false
  const seen = new Set<string>()
  for (const [index, step] of value.steps.entries()) {
    if (!step || step.order !== index + 1 || seen.has(step.id)) return false
    seen.add(step.id)
    const refs = new Set<string>()
    for (const ref of step.recordRefs) {
      if (!ref) return false
      const key = ref.recordId + '/' + ref.version
      if (refs.has(key)) return false
      refs.add(key)
    }
  }
  return validGraph(value)
}

export function isCreateWorkflow(value: unknown): value is CreateWorkflow {
  return Check(createWorkflow, value) && consistent(value)
}

export function isEditWorkflow(value: unknown): value is EditWorkflow {
  return Check(editWorkflow, value) && consistent(value.changes)
}

export function isWorkflowDetail(value: unknown): value is WorkflowDetail {
  return Check(workflowDetail, value) && consistent(value) && validMethodBinding(value)
}
