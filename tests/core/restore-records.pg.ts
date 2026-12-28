import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { RecordDetail, RecordReceipt, SourceRef } from '../../contracts/records.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { planRestoreIds } from '../../server/src/recovery/restore-ids.ts'
import { readBackupRecords, remapRecords } from '../../server/src/recovery/restore-records.ts'
import { sourceFixture } from './source-fixture.ts'

let fixture: Awaited<ReturnType<typeof sourceFixture>>
beforeAll(async () => { fixture = await sourceFixture() })
afterAll(async () => { await fixture?.close() })

async function call(path: string, payload?: object, status = 200, operation = randomUUID()) {
  const { app, origin, alpha } = fixture
  const response = await app.inject({
    method: !payload ? 'GET' : /^\/records\/[^/]+$/.test(path) ? 'PATCH' : 'POST',
    url: '/api/v1' + path,
    headers: { origin, cookie: alpha.cookie, 'x-csrf-token': alpha.csrf, 'idempotency-key': operation },
    ...(payload ? { payload } : {}),
  })
  expect(response.statusCode, path).toBe(status)
  return response
}

function backup(who: typeof fixture.alpha) {
  return authorized(fixture.pool, who.cookie.slice(who.cookie.indexOf('=') + 1), 'web', async db => {
    await enterBusiness(db)
    return readBackupRecords(db)
  })
}

test('K3 backup preserves scoped heads, operation groups, reversal edges, evidence and event identity', async () => {
  const { sourceId } = (await call('/sources', { kind: 'text', text: '甲段🧪乙段剩余' }, 201)).json<{ sourceId: string }>()
  const source = (await call('/sources/' + sourceId)).json<SourceDetail>()
  const ref = { sourceId, version: 1 }
  const slice = (start: number, end: number): SourceRef => ({ ...ref, locator: { kind: 'text', start, end } })
  const parent = (await call('/records', { kind: 'note', body: '原始快记', sourceRefs: [ref] }, 201)).json<RecordReceipt>()
  const splitId = randomUUID()
  const { items } = (await call('/record-commands', {
    action: 'split', targets: [{ id: parent.recordId, baseVersion: 1 }],
    parts: [slice(0, 2), slice(2, 5)].map(part => ({ kind: 'observation', sourceRefs: [part] })),
  }, 200, splitId)).json<{ items: RecordReceipt[] }>()
  expect(items).toHaveLength(3)
  const path = '/revisions/' + items.find(row => row.recordId === parent.recordId)!.revisionId
  const { preview } = (await call(path + '/impact')).json<{ preview: string }>()
  const undoId = randomUUID()
  const undo = { baseVersion: 2, preview, reason: '重新整理' }
  const receipt = await call(path + '/undo', undo, 200, undoId)
  expect((await call(path + '/undo', undo, 200, undoId)).json()).toEqual(receipt.json())

  const event = { kind: 'return', occurred: { precision: 'day', localDate: '2026-12-24' },
    body: '次日回传', sourceRefs: [slice(2, 5)] }
  await call('/records/' + parent.recordId, {
    baseVersion: 3, evidence: [slice(5, 7), slice(0, 2)], changes: { body: '补记', event },
  })
  await call('/revisions/' + parent.revisionId + '/restore', { baseVersion: 4, reason: '恢复首版，保留回传' })
  const run = (await call('/records', {
    kind: 'experiment', execution: 'ended', confirmExecution: true, relatedIds: [parent.recordId],
  }, 201)).json<RecordReceipt>()

  expect(await backup(fixture.beta)).toEqual({ heads: [], revisions: [] })
  const snapshot = await backup(fixture.alpha)
  const { heads, revisions } = snapshot
  expect(heads).toHaveLength(4)
  expect(revisions).toHaveLength(10)
  for (const row of revisions) expect(row.createdAt).toMatch(/\.\d{6}Z$/)
  expect(heads.find(row => row.recordId === parent.recordId)).toMatchObject({
    body: '原始快记', version: 5, events: [event], sourceRefs: [ref],
  })
  expect(revisions.find(row => row.action === 'event')?.evidence).toEqual([slice(5, 7), slice(0, 2)])
  expect(revisions.find(row => row.action === 'restore')?.restores).toBe(parent.revisionId)
  for (const head of heads) {
    expect(head).toEqual((await call('/records/' + head.recordId)).json())
    const history = (await call('/records/' + head.recordId + '/revisions')).json<{ items: object[] }>()
    const rows = revisions.filter(row => row.snapshot.recordId === head.recordId)
    expect(rows.map(({ snapshot, action, authorId, createdAt, evidence, reason, undoes, restores }) => ({
      snapshot, action, authorId, createdAt: new Date(createdAt).toISOString(), evidence, reason, undoes, restores,
      revisionId: snapshot.revisionId, version: snapshot.version,
    })).sort((a, b) => a.version - b.version)).toEqual(history.items)
  }
  const splitRows = revisions.filter(row => row.operationId === splitId)
  const undoRows = revisions.filter(row => row.operationId === undoId)
  expect(splitRows).toHaveLength(3)
  expect(undoRows).toHaveLength(3)
  for (const item of items) {
    expect(splitRows).toContainEqual(expect.objectContaining({
      action: 'split', snapshot: expect.objectContaining(item),
    }))
    expect(undoRows.find(row => row.snapshot.recordId === item.recordId)).toMatchObject({
      action: 'undo', undoes: item.revisionId, reason: undo.reason,
    })
  }

  const operationIds = [...new Set(revisions.map(row => row.operationId))]
  const eventIds = [...new Set(revisions.flatMap(row => row.snapshot.events.map(entry => entry.id)))]
  const actors = [...new Set(revisions.map(row => row.authorId))]
  expect(operationIds).toHaveLength(6)
  expect(eventIds).toHaveLength(1)
  expect(actors).toHaveLength(1)
  const plan = planRestoreIds([
    ...heads.map(row => ({ kind: 'record' as const, id: row.recordId })),
    ...revisions.map(row => ({ kind: 'revision' as const, id: row.snapshot.revisionId })),
    { kind: 'actor', id: actors[0]! }, { kind: 'source', id: sourceId }, { kind: 'run', id: run.runId! },
  ], undefined, { operationIds, eventIds })

  const before = structuredClone(snapshot)
  const restored = remapRecords(plan, heads, revisions, [source])
  expect(snapshot).toEqual(before)
  expect(restored.revisions).toHaveLength(revisions.length)
  expect(restored.heads).toHaveLength(heads.length)
  const restoredSource = plan.remap('source', sourceId)
  const pin = (entry: SourceRef) => ({ ...entry, sourceId: restoredSource })
  function remapped(row: RecordDetail) {
    return {
      ...row, recordId: plan.remap('record', row.recordId), revisionId: plan.remap('revision', row.revisionId),
      ...(row.runId ? { runId: plan.remap('run', row.runId) } : {}),
      relatedIds: row.relatedIds.map(id => plan.remap('record', id)),
      sourceRefs: row.sourceRefs.map(pin),
      events: row.events.map(entry => ({
        ...entry, id: plan.privateId('event', entry.id), sourceRefs: entry.sourceRefs!.map(pin),
      })),
    }
  }
  for (const head of heads) expect(restored.heads).toContainEqual(remapped(head))
  for (const row of revisions) {
    expect(restored.revisions).toContainEqual({
      ...row, snapshot: remapped(row.snapshot), evidence: row.evidence.map(pin),
      authorId: plan.remap('actor', row.authorId), operationId: plan.privateId('operation', row.operationId),
      undoes: row.undoes && plan.remap('revision', row.undoes),
      restores: row.restores && plan.remap('revision', row.restores),
    })
  }
  const encoded = JSON.stringify(restored)
  for (const id of [...operationIds, ...eventIds, ...actors, sourceId, run.runId!, ...heads.map(row => row.recordId),
    ...revisions.map(row => row.snapshot.revisionId)]) expect(encoded).not.toContain(id)
})
