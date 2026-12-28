import type { PoolClient } from 'pg'
import { expect, test } from 'vitest'
import type { RecordDetail } from '../../../contracts/records.ts'
import type { WorkflowDetail } from '../../../contracts/workflows.ts'
import { planRestoreIds } from './restore-ids.ts'
import { readBackupWorkflows, remapWorkflows, type BackupWorkflow } from './restore-workflows.ts'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const invalid = /^INVALID_RESTORE_WORKFLOWS$/
const literal = '  合成 🧪 ' + id(1) + '\n' + id(5) + '  '
const time = '2024-02-29T23:59:59.123456Z'
const head: RecordDetail = {
  recordId: id(1), revisionId: id(2), version: 2, kind: 'note', execution: 'draft', filing: 'archived',
  body: '参照', sections: {}, occurred: { precision: 'unknown', localDate: null }, events: [],
  relatedIds: [], mergedIds: [], mergedInto: null, sourceRefs: [],
  createdAt: '2024-02-25T00:00:00.000Z', modifiedAt: '2024-02-26T00:00:00.000Z',
}

function fixture() {
  const plan = planRestoreIds([
    { kind: 'record', id: id(1) }, { kind: 'actor', id: id(3) },
    { kind: 'workflow', id: id(4) }, { kind: 'workflow', id: id(8) },
  ], undefined, { operationIds: [id(10), id(11), id(12)], stepIds: [id(5), id(6), id(7)], eventIds: [] })
  const oldPin = { recordId: id(1), version: 1 }
  const first: WorkflowDetail = {
    workflowId: id(4), version: 1, code: 'WF-0007', title: literal, question: literal,
    steps: [
      { id: id(5), order: 1, action: literal, state: 'done', recordRefs: [{ recordId: id(1), version: 2 }, oldPin] },
      { id: id(6), order: 2, action: '复读', state: 'running', recordRefs: [oldPin] },
      { id: id(7), order: 3, action: '待填', state: 'planned', recordRefs: [] },
    ],
    gaps: [literal], todos: ['待查', literal],
  }
  const next = { ...first, version: 2, steps: first.steps.toReversed().map((step, i) => ({ ...step, order: i + 1 })) }
  const other = { ...first, workflowId: id(8), code: 'WF-7', steps: [] }
  const rows: BackupWorkflow[] = [first, next, other].map((snapshot, i) => ({
    snapshot: structuredClone(snapshot), authorId: id(3), operationId: id(10 + i), committedAt: time,
  }))
  return { rows, plan }
}

test('remaps every historical pin without replacing literal IDs, reordered steps or microseconds', () => {
  const { plan, rows } = fixture()
  const before = structuredClone(rows)
  const output = remapWorkflows(plan, rows.toReversed(), [head])
  expect(output).toEqual(before.map(row => ({
    committedAt: time, operationId: plan.privateId('operation', row.operationId), authorId: plan.remap('actor', id(3)),
    snapshot: {
      ...row.snapshot, workflowId: plan.remap('workflow', row.snapshot.workflowId),
      steps: row.snapshot.steps.map(step => ({
        ...step, id: plan.privateId('step', step.id),
        recordRefs: step.recordRefs.map(ref => ({ ...ref, recordId: plan.remap('record', id(1)) })),
      })),
    },
  })))
  output[0]!.snapshot.todos.push('修改返回值')
  expect(rows).toEqual(before)
})

const faults: [string, (rows: BackupWorkflow[]) => void][] = [
  ['missing workflow', rows => rows.pop()],
  ['gap', rows => { rows[1]!.snapshot.version = 3 }],
  ['duplicate version', rows => { rows[1]!.snapshot.version = 1 }],
  ['changed code', rows => { rows[1]!.snapshot.code = 'WF-1' }],
  ['reused code', rows => { rows[2]!.snapshot.code = 'WF-0007' }],
  ['reused operation', rows => { rows[2]!.operationId = rows[1]!.operationId }],
  ['missing actor', rows => { rows[0]!.authorId = id(99) }],
  ['unknown operation', rows => { rows[0]!.operationId = id(99) }],
  ['unknown step', rows => { rows[0]!.snapshot.steps[1]!.id = id(99) }],
  ['duplicate step', rows => { rows[0]!.snapshot.steps[1]!.id = id(5) }],
  ['incorrect ordinal', rows => { rows[0]!.snapshot.steps[1]!.order = 1 }],
  ['repeated pin within a step', rows => { rows[0]!.snapshot.steps[0]!.recordRefs[0]!.version = 1 }],
  ['dangling historical pin', rows => { rows[0]!.snapshot.steps[0]!.recordRefs[0]!.recordId = id(99) }],
  ['future historical pin', rows => { rows[0]!.snapshot.steps[0]!.recordRefs[0]!.version = 3 }],
  ['lost time precision', rows => { rows[0]!.committedAt = time.replace('123456', '123') }],
  ['impossible date', rows => { rows[0]!.committedAt = time.replace('2024', '2023') }],
  ['unpaired surrogate', rows => { rows[0]!.snapshot.todos = ['\ud800'] }],
  ['unexpected private field', rows => { Object.assign(rows[0]!, { session: 'synthetic-secret' }) }],
]
test.each(faults)('rejects %s', (_, corrupt) => {
  const { plan, rows } = fixture()
  corrupt(rows)
  expect(() => remapWorkflows(plan, rows, [head])).toThrow(invalid)
})

test('requires the complete old head inventory even if no workflow cites a given head', () => {
  const plan = planRestoreIds([{ kind: 'record', id: id(1) }])
  expect(remapWorkflows(plan, [], [head])).toEqual([])
  expect(() => remapWorkflows(plan, [], [])).toThrow(invalid)
  expect(() => remapWorkflows(plan, [], [{ ...head, recordId: id(9) }])).toThrow(invalid)
})

test('the authorized reader preserves UTC precision and hides private failures', async () => {
  const { rows } = fixture()
  const db = { query: async () => ({ rows }) } as unknown as PoolClient
  await expect(readBackupWorkflows(db)).resolves.toEqual(rows)
  const failed = { query: async () => { throw new Error('synthetic-secret') } } as unknown as PoolClient
  await expect(readBackupWorkflows(failed)).rejects.toThrow(invalid)
})
