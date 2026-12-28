import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { SampleCommand, SampleState } from '../../contracts/samples.ts'
import { isTraceSnapshot, type TraceRef } from '../../contracts/trace.ts'
import { authorized, enterBusiness } from '../../server/src/identity/service.ts'
import { saveSampleEvent } from '../../server/src/lineage/store.ts'
import { sampleTracePort } from '../../server/src/lineage/sample-trace.ts'
import { sourceFixture } from './source-fixture.ts'

const ref = ({ sampleId, version }: SampleState) => ({ sampleId, version })
const trace = (s: SampleState): TraceRef => ({ kind: 'sample', id: s.sampleId, version: s.version })

test('account-bound sample projections keep two blend paths, exact versions and a closed bounded graph', async () => {
  const fixture = await sourceFixture()
  const { pool, alpha, beta, storage, owner } = fixture
  const token = (actor: typeof alpha) => actor.cookie.split('=')[1]!
  const read = (root: TraceRef, who = alpha, signal?: AbortSignal) =>
    authorized(pool, token(who), 'web', async db => {
      await enterBusiness(db)
      return sampleTracePort(db).read(root, signal)
    })
  const save = (input: SampleCommand) => authorized(pool, token(alpha), 'web', async (db, actor) => {
    await enterBusiness(db)
    return (await saveSampleEvent({ db, actor, storage, operation: randomUUID() }, input)).outputs
  })
  try {
    const parent = (await save({ action: 'create', value: { label: '父项', state: '起始' } }))[0]!
    const child = { label: '同名', state: '分装时' }
    const parts = await save({ action: 'split', parent: ref(parent), children: [child, child] })
    const mix = (await save({ action: 'combine', parents: parts.map(ref),
      value: { label: '合批', state: '混合后' } }))[0]!
    const moved = (await save({ action: 'transfer', base: ref(parent), reason: 'PRIVATE_REASON',
      value: { label: '新名', state: '移位' } }))[0]!
    const used = (await save({ action: 'consume', base: ref(moved), reason: '确认', confirmed: true }))[0]!
    const root = trace(mix)
    const graph = (await read(root))!
    expect(isTraceSnapshot(graph, root)).toBe(true)
    expect(graph.truncated).toBe(false)
    expect(graph.nodes).toHaveLength(6)
    expect(graph.edges).toHaveLength(6)
    for (const part of parts) {
      expect(graph.edges).toContainEqual({ id: expect.any(String), from: trace(parent), to: trace(part), role: '分装' })
      expect(graph.edges).toContainEqual({ id: expect.any(String), from: trace(part), to: root, role: '合批' })
    }
    expect(graph.nodes).toContainEqual({ ...trace(parent), label: '父项', state: '起始' })
    expect(graph.nodes).toContainEqual({ ...trace(used), label: '新名', state: '已消耗 · 移位' })
    expect(JSON.stringify(graph)).not.toContain('PRIVATE_REASON')
    expect(await read(root)).toEqual(graph)
    expect(await read(root, beta)).toBeNull()
    expect(await read({ ...root, version: 2 })).toBeNull()
    expect(await read({ ...root, kind: 'record' })).toBeNull()
    await expect(read(root, alpha, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })

    for (let i = 0; i < 2; i++) {
      await save({ action: 'split', parent: ref(mix), children: Array.from({ length: 128 }, () => child) })
    }
    const partial = (await read(root))!
    expect(partial.truncated).toBe(true)
    expect(partial.nodes).toHaveLength(256)
    expect(isTraceSnapshot(partial, root)).toBe(true)
    expect(await read(root, beta)).toBeNull()
  } finally {
    try {
      for (const table of ['sample_parents', 'sample_states', 'sample_events']) {
        await owner.query('DELETE FROM ' + table + ' WHERE space_id=$1', [alpha.spaceId])
      }
    } finally { await fixture.close() }
  }
})
