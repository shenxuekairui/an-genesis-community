import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import type { CreateWorkflow, WorkflowDetail, WorkflowReceipt } from '../../contracts/workflows.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { planRestoreIds } from '../../server/src/recovery/restore-ids.ts'
import { readBackupWorkflows, remapWorkflows } from '../../server/src/recovery/restore-workflows.ts'
import { revision } from '../../server/src/workflows/store.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { fixture = await sourceFixture() })
afterAll(async () => { await fixture?.close() })

async function send(method: 'GET' | 'POST' | 'PATCH', path: string, status: number,
  payload?: object, key = randomUUID(), actor = fixture.alpha) {
  const reply = await fixture.app.inject({
    method, url: '/api/v1' + path,
    headers: { origin: fixture.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(payload ? { 'idempotency-key': key } : {}) },
    ...(payload ? { payload } : {}),
  })
  expect(reply.statusCode, method + ' ' + path).toBe(status)
  return reply
}

test('backup preserves workflow microseconds, step identities and the order of pinned record versions', async () => {
  const { recordId } = (await send('POST', '/records', 201, { kind: 'note', body: '合成原始读数' })).json<RecordReceipt>()
  const first = { recordId, version: 1 }
  const second = { recordId, version: 2 }
  const a = randomUUID()
  const b = randomUUID()
  const create = randomUUID()
  const edit = randomUUID()
  const input: CreateWorkflow = {
    question: '两次记录有什么差异？', title: '合成复核 🧪',
    steps: [
      { id: a, order: 1, action: '读取原值', state: 'done', recordRefs: [first], output: '原值' },
      { id: b, order: 2, action: '比对版本', state: 'planned', recordRefs: [first] },
    ],
    gaps: ['待补说明'], todos: ['检查原文'],
  }
  const { workflowId } = (await send('POST', '/workflows', 201, input, create)).json<WorkflowReceipt>()
  const path = '/workflows/' + workflowId
  await send('PATCH', '/records/' + recordId, 200, { baseVersion: 1, changes: { body: '合成修订读数' } })
  const head = (await send('GET', '/records/' + recordId, 200)).json<RecordDetail>()
  expect(head.version).toBe(2)
  const changes: CreateWorkflow = {
    ...input, title: '修订后的复核', todos: ['核对步骤顺序', '保存结论'],
    steps: [
      { ...input.steps[1]!, order: 1, state: 'done', decision: '保留两版', recordRefs: [second, first] },
      { ...input.steps[0]!, order: 2 },
    ],
  }
  const patch = { baseVersion: 1, changes }
  const updated = await send('PATCH', path, 200, patch, edit)
  expect(updated.json()).toEqual({ workflowId, version: 2 })
  expect((await send('PATCH', path, 200, patch, edit)).json()).toEqual(updated.json())
  const original = (await send('GET', path + '?version=1', 200)).json<WorkflowDetail>()
  const latest = (await send('GET', path, 200)).json<WorkflowDetail>()
  expect(original).toMatchObject({ ...input, workflowId, version: 1 })
  expect(latest).toMatchObject({ ...changes, workflowId, version: 2, code: original.code })
  await send('GET', path + '?version=1', 404, undefined, undefined, fixture.beta)

  const token = (who: typeof fixture.alpha) => who.cookie.slice(who.cookie.indexOf('=') + 1)
  const foreign = await authorized(fixture.pool, token(fixture.beta), 'web', async db => {
    await enterBusiness(db)
    return readBackupWorkflows(db)
  })
  expect(foreign).toEqual([])
  const { rows, authorId, times } = await authorized(fixture.pool, token(fixture.alpha), 'web', async (db, actor) => {
    await enterBusiness(db)
    const times: string[] = []
    for (const v of [1, 2]) times.push((await revision(db, workflowId, v)).committedAt)
    return { rows: await readBackupWorkflows(db), authorId: actor.id, times }
  })
  expect(rows).toHaveLength(2)
  for (const committedAt of times) expect(committedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/)
  expect(rows).toEqual(expect.arrayContaining([
    { snapshot: original, operationId: create, authorId, committedAt: times[0] },
    { snapshot: latest, operationId: edit, authorId, committedAt: times[1] },
  ]))

  const plan = planRestoreIds([
    { kind: 'workflow', id: workflowId }, { kind: 'record', id: recordId }, { kind: 'actor', id: authorId },
  ], undefined, { operationIds: [create, edit], eventIds: [], stepIds: [a, b] })
  const before = structuredClone(rows)
  const restored = remapWorkflows(plan, rows, [head])
  expect(rows).toEqual(before)
  expect(restored).toHaveLength(2)
  for (const row of rows) {
    const { snapshot } = row
    expect(restored).toContainEqual({
      committedAt: row.committedAt, operationId: plan.privateId('operation', row.operationId),
      authorId: plan.remap('actor', authorId),
      snapshot: {
        ...snapshot, workflowId: plan.remap('workflow', workflowId),
        steps: snapshot.steps.map(step => ({
          ...step, id: plan.privateId('step', step.id),
          recordRefs: step.recordRefs.map(pin => ({ recordId: plan.remap('record', recordId), version: pin.version })),
        })),
      },
    })
  }
  const encoded = JSON.stringify(restored)
  for (const oldId of [workflowId, recordId, authorId, create, edit, a, b]) expect(encoded).not.toContain(oldId)
})
