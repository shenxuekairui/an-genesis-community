import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import type { RecordDetail, RecordReceipt } from '../../contracts/records.ts'
import { preparePlan } from '../../server/src/templates/plan.ts'
import { sourceFixture } from './source-fixture.ts'

// Exercise the record portion of the whitelist through the existing K3 host.
// Field bindings need their own storage; no new client endpoint is implied.
test('a fresh planned record links the source, blocks stale trash and counts only on explicit start', async () => {
  const f = await sourceFixture()
  try {
    async function request(path: string, status: number, payload?: object, key = randomUUID(), actor = f.alpha) {
      const reply = await f.app.inject({
        method: !payload ? 'GET' : path.startsWith('/records/') ? 'PATCH' : 'POST', url: '/api/v1' + path,
        headers: { origin: f.origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf, 'idempotency-key': key },
        ...(payload ? { payload } : {}),
      })
      expect(reply.statusCode, path).toBe(status)
      return reply
    }
    const count = async () => (await request('/records', 200)).json().distinctRunCount
    const ref = (await request('/sources', 201, { kind: 'text', text: '仅原实验可见的合成证据' })).json<SourceReceipt>()
    const original = (await request('/records', 201, {
      kind: 'experiment', execution: 'ended', confirmExecution: true, body: '合成结果',
      sections: { plan: '旧身份', result: '旧数值' }, sourceRefs: [{ sourceId: ref.sourceId, version: 1 }],
      occurred: { precision: 'day', localDate: '2026-12-20' },
    })).json<RecordReceipt>()
    expect(await count()).toBe(1)
    const source = (await request('/records/' + original.recordId, 200)).json<RecordDetail>()
    const { recordId, revisionId, version } = source
    const target = { kind: 'record', id: recordId, version }
    const preview = (await request('/trash/preview', 200, target)).json()
    const { record } = preparePlan(source, [], { recordId, revisionId, version, fields: [] })
    const copy = randomUUID()
    await request('/records', 404, record, copy, f.beta)
    const receipt = (await request('/records', 201, record, copy)).json<RecordReceipt>()
    expect((await request('/records', 201, record, copy)).json()).toEqual(receipt)
    expect(receipt.recordId).not.toBe(recordId)
    expect(receipt.revisionId).not.toBe(revisionId)
    const path = '/records/' + receipt.recordId
    const saved = (await request(path, 200)).json<RecordDetail>()
    expect(saved).toMatchObject({
      kind: 'plan', execution: 'planned', version: 1, relatedIds: [recordId], occurred: { precision: 'unknown', localDate: null },
      body: '', sourceRefs: [], sections: {}, events: [], filing: 'unfiled', mergedIds: [], mergedInto: null,
    })
    expect(saved).not.toHaveProperty('runId')
    await request('/trash', 409, { preview, confirm: true })
    const start = { baseVersion: 1, changes: { execution: 'running' } }
    const key = randomUUID()
    await request(path, 400, start, key)
    expect(await count()).toBe(1)
    const action = { baseVersion: 1, changes: { ...start.changes, confirmExecution: true } }
    const started = (await request(path, 200, action, key)).json<RecordReceipt>()
    expect(started.runId).toBeTruthy()
    expect(started.runId).not.toBe(original.runId)
    expect((await request(path, 200, action, key)).json()).toStrictEqual(started)
    expect(await count()).toBe(2)
    expect((await request('/records/' + original.recordId, 200)).json()).toStrictEqual(source)
  } finally { await f.close() }
})
