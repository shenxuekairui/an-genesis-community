import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { RecordReceipt } from '../../contracts/records.ts'
import type { SampleUse } from '../../contracts/run-samples.ts'
import type { SampleEvent, SampleState } from '../../contracts/samples.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { migrate } from '../../infra/local/database.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { sampleTracePort } from '../../server/src/lineage/sample-trace.ts'
import { insertUse } from '../../server/src/lineage/run-samples.ts'
import { verifyRestoreIndexes } from '../../server/src/recovery/restore-indexes.ts'
import { sourceFixture } from './source-fixture.ts'

const uses = '/run-samples'
const ref = ({ sampleId, version }: SampleState) => ({ sampleId, version })
type Options = { actor?: Awaited<ReturnType<typeof sourceFixture>>['alpha'], key?: string, patch?: boolean }

test('two runs pin different states of the same sample through edits, consumption and trash recovery', async () => {
  const f = await sourceFixture()
  const { alpha, beta, app, owner, origin } = f
  async function send(path: string, status: number, payload?: object, options: Options = {}) {
    const { actor = alpha, key = randomUUID(), patch } = options
    const method = patch ? 'PATCH' : payload ? 'POST' : 'GET'
    const reply = await app.inject({
      method, url: '/api/v1' + path,
      headers: {
        origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
        ...(payload && key ? { 'idempotency-key': key } : {}),
      }, ...(payload ? { payload } : {}),
    })
    expect(reply.statusCode, method + ' ' + path).toBe(status)
    expect(reply.headers['cache-control']).toBe('no-store')
    if (status >= 400) {
      expect(reply.json()).toMatchObject({ error: { code: expect.any(String), requestId: expect.any(String) } })
    }
    return reply
  }
  async function sample(body: object) {
    return (await send('/sample-events', 201, body)).json<SampleEvent>().outputs[0]!
  }
  const experiment = { kind: 'experiment', execution: 'ended', confirmExecution: true }
  try {
    const initial = await sample({ action: 'create', value: { label: '同名', state: '首次使用' } })
    const product = await sample({ action: 'create', value: { label: '同名', state: '运行产出' } })
    const first = (await send('/records', 201, { ...experiment, body: 'P-06 合成运行一 PRIVATE_BODY' })).json<RecordReceipt>()
    const path = '/records/' + first.recordId
    const run = (await send(path, 200, { baseVersion: 1, changes: { body: '补充编号' } },
      { patch: true })).json<RecordReceipt>()
    expect(run).toMatchObject({ version: 2, runId: expect.any(String) })
    const revision = '/revisions/' + run.revisionId
    const before = (await send(revision + '/impact', 200)).json()
    expect(before).toMatchObject({ blocked: null, compensationRequired: false })
    const input = { role: 'input', run, sample: ref(initial) }
    const output = { role: 'output', run, sample: ref(product) }
    await send(uses, 400, input, { key: '' })
    await send(uses, 400, { ...input, spaceId: beta.spaceId })
    await send(uses, 400, { ...input, run: { ...run, revisionId: first.revisionId } })
    await send(uses, 400, { ...input, run: { ...run, runId: randomUUID() } })
    await send(uses, 409, { ...input, run: first })
    const key = randomUUID()
    const [created, replay] = await Promise.all([send(uses, 201, input, { key }), send(uses, 201, input, { key })])
    const saved = created.json<SampleUse>()
    expect(saved).toEqual({ ...input, eventId: expect.any(String) })
    expect(replay.json()).toEqual(saved)
    await send(uses, 409, input)
    expect((await send(uses, 409, output, { key })).json().error.code).toBe('OPERATION_REUSED')
    const after = (await send(revision + '/impact', 200)).json()
    expect(after.preview).not.toBe(before.preview)
    expect(after.compensationRequired).toBe(true)
    await send(revision + '/undo', 409, {
      baseVersion: run.version, preview: before.preview, reason: '过期撤销', confirmCompensation: true,
    })
    const produced = (await send(uses, 201, output)).json<SampleUse>()
    expect(produced).toEqual({ ...output, eventId: expect.any(String) })
    expect(produced.eventId).not.toBe(saved.eventId)
    const list = path + '/samples'
    const expected = [{ use: saved, state: initial }, { use: produced, state: product }]
      .sort((a, b) => a.use.eventId.localeCompare(b.use.eventId))
    const page = (await send(list + '?limit=1', 200)).json()
    expect(page).toEqual({ items: [expected[0]], next: expected[0]!.use.eventId })
    expect((await send(list + '?limit=1&after=' + page.next, 200)).json()).toEqual({ items: [expected[1]], next: null })
    await send(list, 404, undefined, { actor: beta })
    await send(uses, 404, input, { actor: beta, key })
    const foreign = (await send('/records', 201, { ...experiment, body: '异号' }, { actor: beta })).json<RecordReceipt>()
    await send(uses, 404, { ...input, run: foreign }, { actor: beta })

    const moved = await sample({ action: 'transfer', base: ref(initial), reason: '合成转移',
      value: { label: '新编号', state: '第二次使用' } })
    const second = (await send('/records', 201, { ...experiment, body: 'E-018 合成运行二' })).json<RecordReceipt>()
    expect(second.runId).not.toBe(first.runId)
    await send(uses, 409, { ...input, run: second })
    const later = { role: 'input', run: second, sample: ref(moved) }
    const current = (await send(uses, 201, later)).json<SampleUse>()
    expect(current).toEqual({ ...later, eventId: expect.any(String) })
    const consumed = await sample({ action: 'consume', base: ref(moved), confirmed: true, reason: '结束使用' })
    await send(uses, 409, { ...later, sample: ref(consumed) })
    expect((await send(uses, 201, input, { key })).json()).toEqual(saved)
    expect((await send('/records/' + second.recordId + '/samples', 200)).json())
      .toEqual({ items: [{ use: current, state: moved }], next: null })
    const edited = (await send(path, 200, { baseVersion: run.version, changes: { body: '完成后追加' } },
      { patch: true })).json<RecordReceipt>()
    expect((await send(list, 200)).json()).toEqual({ items: expected, next: null })
    expect((await send('/records', 200)).json().distinctRunCount).toBe(2)

    await expect(migrate(cluster('test'), 17)).rejects.toThrow('Cannot roll back nonempty sample uses')
    const prep = { kind: 'run', id: first.runId!, version: 1 } as const
    const follow = { kind: 'run', id: second.runId!, version: 1 } as const
    const trace = (id: string, actor = alpha, version = 1) =>
      authorized(f.pool, actor.cookie.split('=')[1]!, 'web', async db => {
        await enterBusiness(db)
        return sampleTracePort(db).read({ kind: 'run', id, version })
      })
    const graph = (await trace(prep.id))!
    expect(graph.nodes).toContainEqual({ ...prep, label: 'P-06' })
    expect(graph.nodes).toContainEqual({ ...follow, label: 'E-018' })
    expect(JSON.stringify(graph)).not.toContain('PRIVATE_BODY')
    for (const [runRef, pinned] of [[prep, initial], [follow, moved]] as const) {
      expect(graph.edges).toContainEqual({ from: { kind: 'sample', id: pinned.sampleId, version: pinned.version },
        to: runRef, id: expect.any(String), role: '输入' })
    }
    expect(graph.edges).toContainEqual({ from: prep, to: { kind: 'sample', id: product.sampleId, version: 1 },
      id: expect.any(String), role: '产出' })
    expect(await trace(prep.id, beta)).toBeNull()
    expect(await trace(prep.id, alpha, 2)).toBeNull()
    const direct = (who: typeof alpha, binding: SampleUse) =>
      authorized(f.pool, who.cookie.split('=')[1]!, 'web', async (db, actor) => {
        await enterBusiness(db)
        await insertUse(db, { ...binding, eventId: randomUUID() }, actor.id, randomUUID())
      })
    await expect(direct(beta, saved)).rejects.toMatchObject({ code: '23514' })
    // Stale state, swapped revision and wrong run all fail below HTTP.
    const now = { ...saved.run, revisionId: edited.revisionId, version: edited.version }
    await expect(direct(alpha, { ...saved, run: now, role: 'output' })).rejects.toMatchObject({ code: '23514' })
    await expect(direct(alpha, { ...produced, role: 'input', run: { ...now, revisionId: run.revisionId } }))
      .rejects.toMatchObject({ code: '23514' })
    await expect(direct(alpha, { ...produced, role: 'input', run: { ...now, runId: second.runId! } }))
      .rejects.toMatchObject({ code: '23514' })
    const target = { kind: 'record', id: edited.recordId, version: edited.version }
    const preview = (await send('/trash/preview', 200, target)).json()
    expect(preview.counts.historicalRecords).toBe(1)
    const entry = (await send('/trash', 201, { preview, confirm: true })).json()
    const bin = '/trash/' + entry.trashId
    try {
      await send(list, 404)
      expect(await trace(prep.id)).toBeNull()
      expect(JSON.stringify(await trace(follow.id))).not.toContain(prep.id)
      const holds = (await send(bin + '/holds', 200)).json()
      expect(holds.holds).toContain('HISTORY')
      await send(bin + '/purge', 409, { preview: holds, confirmPermanent: true, acknowledgeCopies: true })
    } finally {
      await send(bin + '/restore', 200, { confirm: true })
    }
    expect((await send(list, 200)).json()).toEqual({ items: expected, next: null })
    expect((await send('/records', 200)).json().distinctRunCount).toBe(2)
    expect(await trace(prep.id)).toEqual(graph)
    const inspect = () => authorized(f.pool, alpha.cookie.split('=')[1]!, 'web', async db => {
      await enterBusiness(db)
      await verifyRestoreIndexes(db)
    })
    await inspect()
    const lost = await owner.query('DELETE FROM run_samples WHERE space_id=$1 AND event_id=$2',
      [alpha.spaceId, produced.eventId])
    expect(lost.rowCount).toBe(1)
    await expect(inspect()).rejects.toThrow('INVALID_RESTORE_INDEXES')
  } finally {
    try {
      for (const table of ['run_samples', 'sample_parents', 'sample_states', 'sample_events']) {
        await owner.query('DELETE FROM ' + table + ' WHERE space_id=ANY($1::uuid[])', [[alpha.spaceId, beta.spaceId]])
      }
    } finally { await f.close() }
  }
})
