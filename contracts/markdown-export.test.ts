import { Ajv } from 'ajv'
import { expect, test } from 'vitest'
import { markdownSelection, markdownConfirmation, markdownPreview, markdownResult } from './markdown-export.ts'

const ajv = new Ajv()
const select = ajv.compile(markdownSelection)
const confirm = ajv.compile(markdownConfirmation)
const preview = ajv.compile(markdownPreview)
const result = ajv.compile(markdownResult)
const id = '00000000-0000-4000-8000-000000000001'
const other = '00000000-0000-4000-8000-000000000002'
const input = {
  kind: 'workflow', targets: [id], versions: [1], formats: ['markdown'],
  includeFileIds: [], excludeRefs: [], redactions: [],
}

test('explicitly select one record or workflow version without implicit files or filters', () => {
  expect(select(input)).toBe(true)
  expect(select({ ...input, kind: 'record' })).toBe(true)
  for (const change of [
    { targets: [id, other] }, { targets: [] }, { versions: [0] }, { versions: [1, 2] }, { versions: ['1'] },
    { formats: ['pdf'] }, { formats: ['markdown', 'json'] }, { kind: 'template' }, { includeFileIds: [id] },
    { redactions: ['body'] }, { excludeRefs: [id] }, { spaceId: id }, { versions: undefined },
  ]) expect(select({ ...input, ...change })).toBe(false)
})

test('only the server can bind output bytes, scope and completed artifact to a preview', () => {
  const approval = { previewId: id, allowMissing: false }
  expect(confirm(approval)).toBe(true)
  for (const change of [{ markdown: 'a' }, { resultId: id }, { targets: [id] }, { allowMissing: 'false' }]) {
    expect(confirm({ ...approval, ...change })).toBe(false)
  }
  const meta = { bytes: 1, sha256: '0'.repeat(64), expiresAt: '2026-12-24T04:00:00.000Z' }
  const sample = { ...meta, previewId: id, snapshotId: other, markdown: 'a', counts: {
    steps: 1, records: 0, distinctRuns: 0,
  }, external: 0, missing: 0, privateWarnings: [] }
  expect(preview(sample)).toBe(true)
  expect(preview({ ...sample, missing: -1 })).toBe(false)
  const job = { ...meta, jobId: id, resultId: other, kind: 'markdown', state: 'succeeded', stage: 'ready' }
  expect(result(job)).toBe(true)
  expect(result({ ...job, sha256: 'partial' })).toBe(false)
})
