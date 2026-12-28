import { expect, test } from 'vitest'
import { isCreateWorkflow, isWorkflowDetail, type WorkflowDetail } from '../../../contracts/workflows.ts'
import { preservesAttempts } from '../../../contracts/workflow-graph.ts'
import { readBackupWorkflows, remapWorkflows } from '../recovery/restore-workflows.ts'
import { planRestoreIds } from '../recovery/restore-ids.ts'
import { projectPinnedWorkflow } from '../exports/process-projection.ts'
import { read, revision } from './store.ts'
import { workflowSupplement } from './workflow-supplement.ts'
import type { PoolClient } from 'pg'

const time = '2026-12-24T12:00:00.000000Z'
function flow(): WorkflowDetail {
  return {
    workflowId: crypto.randomUUID(), version: 1, code: 'WF-1', title: '并行', question: '如何汇合？',
    todos: [], gaps: [], steps: ['预备', '甲', '乙', '汇合', '再试'].map((action, i) => ({
      id: crypto.randomUUID(), action, order: i + 1, recordRefs: [],
      state: i === 3 ? 'aborted' : i === 4 ? 'planned' : 'done',
    })),
    graph: [{ dependsOn: [] }, { dependsOn: [1] }, { dependsOn: [1] },
      { dependsOn: [2, 3] }, { dependsOn: [], retryOf: 4 }],
  }
}

test('K7 comparison covers graph edges and retry provenance without changing the old tuple', () => {
  const original = flow()
  const { graph, ...old } = original
  expect(workflowSupplement(old)).toEqual([])
  const digest = workflowSupplement(original)
  expect(digest).toHaveLength(1)
  expect(workflowSupplement({ ...old, graph: graph!.with(1, { dependsOn: [] }) })).not.toEqual(digest)
  expect(workflowSupplement({ ...old, graph: graph!.with(4, { dependsOn: [], retryOf: 3 }) })).not.toEqual(digest)
  expect(workflowSupplement({ ...old, graph: graph!.with(4, { retryOf: 4, dependsOn: [] }) })).toEqual(digest)
})

test('requires closed acyclic dependencies and a separate, stable retry chain', () => {
  const previous = flow()
  const { question, steps, graph } = previous
  expect(isCreateWorkflow({ question, steps, graph })).toBe(true)
  for (const change of [{ dependsOn: [1] }, { dependsOn: [5] }, { dependsOn: [4] }, { dependsOn: [2, 2] },
    { dependsOn: [6] }, { dependsOn: [], retryOf: 5 }, { dependsOn: [], retryOf: 1 }]) {
    expect(isCreateWorkflow({ question, steps, graph: graph!.with(0, change) })).toBe(false)
  }
  expect(isWorkflowDetail({ ...previous, graph: graph!.slice(1) })).toBe(false)
  for (const altered of [
    (s: WorkflowDetail) => { delete s.graph },
    (s: WorkflowDetail) => { s.graph![4]!.retryOf = 3 },
    (s: WorkflowDetail) => { s.steps[3]!.action = '覆盖原步骤' },
    (s: WorkflowDetail) => { s.graph![3]!.dependsOn = [] },
  ]) {
    const next = structuredClone(previous)
    altered(next)
    expect(preservesAttempts(previous, next)).toBe(false)
  }
  const updated = structuredClone(previous)
  updated.steps[4]!.state = 'done'
  expect(preservesAttempts(previous, updated)).toBe(true)
})

test('K7 refuses individually valid snapshots that change the source of an existing retry', async () => {
  const snapshot = flow()
  const second = structuredClone(snapshot)
  second.version++
  second.graph![4]!.retryOf = 3
  expect(isWorkflowDetail(second)).toBe(true)
  const authorId = crypto.randomUUID()
  const rows = [snapshot, second].map(snapshot => ({
    snapshot, authorId, operationId: crypto.randomUUID(), committedAt: time,
  }))
  const plan = planRestoreIds([{ kind: 'workflow', id: snapshot.workflowId }, { kind: 'actor', id: authorId }],
    undefined, { stepIds: snapshot.steps.map(s => s.id), eventIds: [], operationIds: rows.map(row => row.operationId) })
  const db = { query: async () => ({ rows }) } as unknown as PoolClient
  await expect(readBackupWorkflows(db)).rejects.toThrow('INVALID_RESTORE_WORKFLOWS')
  expect(() => remapWorkflows(plan, rows, [])).toThrow('INVALID_RESTORE_WORKFLOWS')
  second.graph![4]!.retryOf = 4
  second.steps[4]!.state = 'running'
  expect(remapWorkflows(plan, rows, [])).toHaveLength(2)
})

test('K7 remaps all private identities while preserving the pinned process and empty run count', async () => {
  const snapshot = flow()
  const operationId = crypto.randomUUID(), authorId = crypto.randomUUID()
  const plan = planRestoreIds([{ kind: 'workflow', id: snapshot.workflowId }, { kind: 'actor', id: authorId }],
    undefined, { stepIds: snapshot.steps.map(s => s.id), eventIds: [], operationIds: [operationId] })
  const [row] = remapWorkflows(plan, [{ snapshot, authorId, operationId, committedAt: time }], [])
  expect(row!.snapshot.graph).toEqual(snapshot.graph)
  expect(row!.snapshot.steps[0]!.id).not.toBe(snapshot.steps[0]!.id)
  expect(isWorkflowDetail(row!.snapshot)).toBe(true)
  const db = { query: async () => ({ rows: [{ snapshot: structuredClone(snapshot), version: 1, committedAt: time }] }) } as unknown as PoolClient
  const { detail } = await revision(db, snapshot.workflowId, 1)
  const projected = projectPinnedWorkflow(detail, time, time, [], [])
  expect(projected.steps[3]!.action).toContain('前置步骤 2、3')
  expect(projected.steps[4]!.action).toContain('重做自第 4 步')
  expect(projected.distinctRunCount).toBe(0)
  expect(await read(db, snapshot.workflowId, 1)).toEqual(snapshot)
})
