import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { isRelationAdoption, relationshipEdit, type RelationDecision } from './review-relation.ts'
import type { WorkflowDetail } from './workflows.ts'

function fixture() {
  const workflow = { workflowId: randomUUID(), version: 3 }
  const target = { recordId: randomUUID(), version: 2 }
  const parent = randomUUID(), child = randomUUID()
  const decision: RelationDecision = { workflow, stepId: child, prerequisiteId: parent, target,
    suggestionId: randomUUID(), reason: '核对原始交接表后确认先制样', confirmDependency: true }
  const scope = { modelId: 'synthetic', context: '', targetVersions: [target], sourceRefs: [
    { sourceId: randomUUID(), version: 1, locator: { kind: 'text', start: 1, end: 8 } },
  ] }
  const flow: WorkflowDetail = {
    ...workflow, question: '合成问题', code: 'WF-3', title: '制样与观察', gaps: [], todos: [],
    steps: [
      { id: parent, order: 1, action: '制样', state: 'done', recordRefs: [] },
      { id: child, order: 2, action: '复核', state: 'planned', reason: '原判断', recordRefs: [target] },
    ],
  }
  return { decision, scope, flow }
}

test('step adoption selects one new dependency and retains the old observations and judgment', () => {
  const { decision, scope, flow } = fixture()
  const original = structuredClone(flow)
  expect(isRelationAdoption({ scope, decision })).toBe(true)
  const edit = relationshipEdit(flow, decision)!
  expect(flow).toStrictEqual(original)
  expect(edit.baseVersion).toBe(3)
  expect(edit.changes.graph).toStrictEqual([{ dependsOn: [] }, { dependsOn: [1] }])
  expect(edit.changes.steps[1]).toStrictEqual({ ...flow.steps[1], reason: '原判断\n前置关系核对意见　' + decision.reason })
  expect(edit.changes.steps[0]).toStrictEqual(flow.steps[0])
})

test('no graph, replacement value or unapproved target can be submitted in a decision', () => {
  const { decision, scope } = fixture()
  for (const edit of [{ confirmDependency: false }, { reason: ' ' }, { stepId: decision.prerequisiteId },
    { target: { ...decision.target, version: 3 } }, { graph: [] }, { action: '覆盖步骤' }]) {
    expect(isRelationAdoption({ decision: { ...decision, ...edit }, scope })).toBe(false)
  }
})

test('a stale version, mismatched pin, duplicate dependency or cycle cannot become a K5 edit', () => {
  const { decision, flow } = fixture()
  expect(relationshipEdit({ ...flow, version: 4 }, decision)).toBeNull()
  expect(relationshipEdit(flow, { ...decision, stepId: randomUUID() })).toBeNull()
  expect(relationshipEdit({ ...flow, graph: [{ dependsOn: [] }, { dependsOn: [1] }] }, decision)).toBeNull()
  expect(relationshipEdit({ ...flow, graph: [{ dependsOn: [2] }, { dependsOn: [] }] }, decision)).toBeNull()
  flow.steps[1]!.recordRefs = []
  expect(relationshipEdit(flow, decision)).toBeNull()
})
