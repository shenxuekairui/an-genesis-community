import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { MatchedValue, StructuredRequest } from '../../../../contracts/structured-search.ts'
import type { Candidate } from './candidates.ts'
import { queryPage, searchScope } from './query.ts'

const key = randomBytes(32)
const actor = { spaceId: randomUUID(), sessionId: randomUUID() }
const scope = searchScope(key, actor)
const input: StructuredRequest = {
  criteria: { field: { label: 'pH', unit: 'pH', min: '2.5', max: '2.5' } }, mode: 'confirmed', limit: 1,
}
const base: MatchedValue = { status: 'confirmed', label: 'pH', unit: 'pH', detection: 'quantified', raw: '2.50' }
function candidate(value: Partial<MatchedValue> = {}): Candidate {
  return {
    recordId: randomUUID(), version: 1, kind: 'experiment', runId: randomUUID(), execution: 'ended',
    title: '苹果酸', modifiedAt: new Date().toISOString(), filing: 'partial',
    occurred: { localDate: null, precision: 'unknown' }, value: { ...base, ...value },
  }
}
async function* rows(...items: Candidate[]) {
  yield* items.sort((a, b) => a.recordId.localeCompare(b.recordId))
}

test('filters before paging, counts each run once, checks membership beyond the first page', async () => {
  const [a, b] = [candidate(), candidate()].sort((x, y) => x.recordId.localeCompare(y.recordId)) as [Candidate, Candidate]
  const all = [candidate({ raw: '2.50000000000000000001' }), candidate({ unit: 'mV' }),
    ...(['planned', 'pending', 'disputed', 'superseded', 'rejected', 'other'] as const).map(status => candidate({ status })),
    { ...a, value: { ...base, status: 'disputed' as const } }, a, a, b]
  const first = await queryPage({ ...input, checkRecordId: b.recordId }, scope, rows(...all))
  expect(first).toMatchObject({ totalMatched: 2, distinctRunCount: 2, includesChecked: true, items: [a] })
  const next = { ...input, cursor: first.nextCursor! }
  expect(await queryPage(next, scope, rows(...all))).toMatchObject({ items: [b], nextCursor: null })
  const raw = await queryPage({ ...input, mode: 'original', limit: 50 }, scope, rows(...all))
  expect(raw.totalMatched).toBe(8)
  expect(raw.items.some(hit => hit.value?.status === 'disputed')).toBe(true)
  await expect(queryPage(next, scope, rows(a))).rejects.toThrow('STALE_PREVIEW')
  await expect(queryPage({ ...next, mode: 'original' }, scope, rows(...all))).rejects.toThrow('INVALID_INPUT')
  for (const changed of [{ ...actor, spaceId: randomUUID() }, { ...actor, sessionId: randomUUID() }]) {
    await expect(queryPage(next, searchScope(key, changed), rows(...all))).rejects.toThrow('INVALID_INPUT')
  }
})
