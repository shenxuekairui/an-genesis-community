import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { modelExample } from './model-fixture.ts'
import { matchesReviewFields, type ReviewFields } from './review-fields.ts'

test('field matching is complete and scoped to the current job, record version and individual suggestion IDs', () => {
  const { request, result } = modelExample()
  const fieldVersionId = randomUUID()
  const jobId = randomUUID()
  const value: ReviewFields = {
    jobId, target: { ...request.targetVersions[0]!, revisionId: randomUUID() },
    fields: [{ fieldVersionId, label: '时长', subject: '电解', method: '计时', meaning: '操作时长', role: 'actual',
      unit: 'min', timepoint: null, reference: null, current: '25 min' }],
    pairs: result.suggestions.map(s => ({ suggestionId: s.id, fieldVersionId, state: s.role === 'duration' ? 'same' : 'manual' })),
  }
  const valid = (v: unknown) => matchesReviewFields(v, jobId, request, result)
  expect(valid(value)).toBe(true)
  expect(valid({ ...value, jobId: randomUUID() })).toBe(false)
  expect(valid({ ...value, target: { ...value.target, version: 4 } })).toBe(false)
  expect(valid({ ...value, pairs: value.pairs.slice(1) })).toBe(false)
  expect(valid({ ...value, pairs: value.pairs.map(() => value.pairs[0]) })).toBe(false)
  expect(valid({ ...value, pairs: value.pairs.map(pair => ({ ...pair, fieldVersionId: randomUUID() })) })).toBe(false)
  expect(valid({ ...value, pairs: value.pairs.map(pair => ({ ...pair, proposed: 'unconfirmed' })) })).toBe(false)
})
