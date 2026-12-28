import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { expect, test } from 'vitest'
import type { PreviewRequest } from '../../../contracts/model-preview.ts'
import type { ReportProsePlan, ReportProseRequest } from '../../../contracts/report-prose.ts'
import {
  finish, finishProse, load, loadProsePlan, proseScopeHash, replay, reserve, reserveProse, scopeHash,
} from './model-store.ts'

const session = randomUUID(), id = randomUUID()
const modelId = 'local-text'
const selection = { reportId: randomUUID(), version: 2, ranges: [{ start: 2, end: 6 }, { start: 7, end: 11 }] }
const scope: ReportProseRequest = { modelId, selection }
const plan: ReportProsePlan = { parts: [{ index: 1, before: 'paragraph' }, { index: 0, before: 'also' }] }
const materials: PreviewRequest = {
  modelId, context: '合成上下文', targetVersions: [],
  sourceRefs: [{ sourceId: randomUUID(), version: 1, locator: { kind: 'text', start: 0, end: 5 } }],
}
const receipt = { jobId: id, status: 'succeeded', modelId, elapsedMs: 15, failure: null }
const stored = { receipt, scopeHash: proseScopeHash(scope), sourceRefs: [], targetVersions: [],
  suggestions: { purpose: 'prose', ...plan } }

// Capture the actual parameters sent to pg. No model, report body or DB is required.
function script(...responses: unknown[][]) {
  const calls: { sql: string, values: unknown[] }[] = []
  const db = { async query(sql: string, values: unknown[] = []) {
    calls.push({ sql, values })
    const rows = responses.shift()
    if (!rows) throw new Error('Unexpected query')
    return { rows, rowCount: rows.length }
  } } as unknown as PoolClient
  return { db, calls }
}

test('only the exact model, report, edition and ordered boundaries can recover a layout', async () => {
  const digest = proseScopeHash(scope)
  expect(digest).toMatch(/^[a-f0-9]{64}$/)
  expect(digest).not.toBe(scopeHash(materials))
  const ranges = selection.ranges.map(({ start, end }) => ({ end, start }))
  expect(proseScopeHash({ selection: { ...selection, ranges }, modelId })).toBe(digest)
  const [one, two] = selection.ranges
  for (const other of [
    { ...scope, modelId: 'other' },
    ...[{ reportId: randomUUID() }, { version: 3 }, { ranges: selection.ranges.toReversed() },
      { ranges: [{ start: 1, end: 6 }, two!] }, { ranges: [one!, { start: 7, end: 12 }] },
      { ranges: [{ start: 2, end: 5 }, { start: 6, end: 11 }] }]
      .map(change => ({ modelId, selection: { ...selection, ...change } })),
  ]) {
    expect(proseScopeHash(other)).not.toBe(digest)
    await expect(loadProsePlan(script([stored]).db, id, other)).rejects.toThrow('VERSION_CONFLICT')
  }
})

test('prose and material reservations share the same account limit and persist no passage coordinates', async () => {
  const { db, calls } = script([{ used: 0 }], [], [{ used: 1 }], [{ used: 1 }])
  const job = await reserveProse(db, session, scope, 5000, 1)
  expect(calls[1]!.values).toStrictEqual([job, session, modelId, null, proseScopeHash(scope), '[]', '[]', 5000])
  expect(JSON.stringify(calls)).not.toContain(selection.reportId)
  await expect(reserve(db, session, materials, undefined, 5000, 1)).rejects.toThrow('RATE_LIMITED')
  await expect(reserveProse(db, session, scope, 5000, 1)).rejects.toThrow('RATE_LIMITED')
  expect(calls[0]!.sql).toContain('count(*)::int AS used FROM model_jobs')
  expect(calls[2]).toStrictEqual(calls[0])
  expect(calls[3]).toStrictEqual(calls[0])
  const extra = { ...scope, body: '未选择的私文' }
  await expect(reserveProse(db, session, extra, 5000, 1)).rejects.toThrow('INVALID_INPUT')
  await expect(reserve(db, session, { ...materials, sourceRefs: [] }, undefined, 5000, 1)).rejects.toThrow('INVALID_INPUT')
  expect(calls).toHaveLength(4)
})

test('publish only a tagged copy of the layout and keep ordinary receipt reads and replay free of prose', async () => {
  const review = { ...structuredClone(plan), original: '合成原文', proposed: '合成建议', suggestion: { body: '合成全文' } }
  const { db, calls } = script([])
  await finishProse(db, id, { status: 'succeeded', result: review })
  review.parts.reverse()
  const write = calls[0]!
  expect(write.values).toStrictEqual([id, 'succeeded', null, stored.suggestions])
  expect(write.sql).toContain("source_refs='[]'::jsonb AND target_versions='[]'::jsonb AND retry_of IS NULL")
  const row = { ...stored, suggestions: write.values[3] }
  const read = script([row], [row], [{ same: true, id }], [row])
  expect(await loadProsePlan(read.db, id, scope)).toStrictEqual(plan)
  expect(await load(read.db, id)).toStrictEqual({ ...stored, suggestions: null })
  expect(await replay(read.db, randomUUID(), 'synthetic-prose', {})).toStrictEqual(receipt)
})

test('the prose reader rejects missing, nonterminal, mixed or malformed stored results', async () => {
  const [first, last] = plan.parts
  const extra = { index: 2, before: 'space' }
  for (const patch of [
    { scopeHash: scopeHash(materials) }, { sourceRefs: materials.sourceRefs }, { sourceRefs: '' },
    { targetVersions: [{ recordId: randomUUID(), version: 1 }] }, { targetVersions: null },
    ...[{ status: 'running' }, { status: 'cancelled' }, { status: 'failed', failure: 'timeout' },
      { modelId: 'other' }, { retryOf: randomUUID() }].map(change => ({ receipt: { ...receipt, ...change } })),
    ...[null, plan, { purpose: 'materials', ...plan }, { ...stored.suggestions, original: '合成原文' },
      { purpose: 'prose', parts: [first, first] }, { purpose: 'prose', parts: [last, first] },
      { purpose: 'prose', parts: [first, last, extra] }, { purpose: 'prose', parts: [first, { ...last, text: '私文' }] },
    ].map(suggestions => ({ suggestions })),
  ]) {
    await expect(loadProsePlan(script([{ ...stored, ...patch }]).db, id, scope)).rejects.toThrow('VERSION_CONFLICT')
  }
  await expect(loadProsePlan(script([]).db, id, scope)).rejects.toThrow('VERSION_CONFLICT')
  await expect(load(script([]).db, id)).rejects.toThrow('NOT_FOUND')
})

test('malformed instructions, scope changes and generic cancellation settle without suggestions', async () => {
  const { db, calls } = script([], [], [])
  const unsafe = { parts: [plan.parts[0]!, { ...plan.parts[1]!, text: '未授权私文' }] }
  await finishProse(db, id, { status: 'succeeded', result: unsafe })
  await finishProse(db, id, { status: 'failed', failure: 'scope_changed' })
  await finish(db, id, { status: 'cancelled' })
  expect(calls.map(call => call.values)).toStrictEqual([
    [id, 'failed', 'invalid_response', null], [id, 'failed', 'scope_changed', null], [id, 'cancelled', null, null],
  ])
  for (const { sql } of calls) {
    expect(sql).toContain("WHERE id=$1 AND status='running'")
    expect(sql).toContain('suggestions=CASE WHEN deadline<=statement_timestamp() THEN NULL')
    expect(sql).toContain("failure=CASE WHEN deadline<=statement_timestamp() THEN 'timeout'")
  }
  expect(calls[2]!.sql).not.toContain('source_refs')
})

test('only a material parent can be retried as materials and its suggestions still round-trip', async () => {
  const digest = scopeHash(materials)
  const cancelled = { ...stored, receipt: { ...receipt, status: 'cancelled' }, suggestions: null }
  for (const parent of [cancelled, { ...cancelled, scopeHash: digest }]) {
    const { db, calls } = script([parent])
    await expect(reserve(db, session, materials, id, 5000, 2)).rejects.toThrow('INVALID_INPUT')
    expect(calls).toHaveLength(1)
  }
  const parent = { ...cancelled, scopeHash: digest, sourceRefs: materials.sourceRefs }
  const { db, calls } = script([parent], [], [{ used: 1 }], [], [])
  const child = await reserve(db, session, materials, id, 5000, 2)
  expect(calls[3]!.values).toStrictEqual([child, session, modelId, id, digest, JSON.stringify(materials.sourceRefs), '[]', 5000])
  const suggestions = { transcript: '合成转写', suggestions: [] }
  await finish(db, child, { status: 'succeeded', result: suggestions })
  expect(calls[4]!.values).toStrictEqual([child, 'succeeded', null, suggestions])
  const row = { ...parent, receipt: { ...receipt, jobId: child, retryOf: id }, suggestions }
  expect(await load(script([row]).db, child)).toStrictEqual(row)
  expect((await load(script([{ ...row, suggestions: stored.suggestions }]).db, child)).suggestions).toBeNull()
})
