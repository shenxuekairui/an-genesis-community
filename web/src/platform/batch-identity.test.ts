import { Check } from '@sinclair/typebox/value'
import { expect, test, vi } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import { id } from '../../../contracts/identity.ts'
import { cellCoordKey } from '../../../modules/ingest/index.ts'
import {
  buildBatchCommitPlan, cloneBatchCommitPayload, deepFreezeBatchCommitPayload, evaluateRawTable,
  generateClientToken, materializeCommitPayload, replaceRowRawLine,
} from '../views/batch/batch-state.ts'
import type { BatchCommitPayload, BatchDraftSnapshot } from '../views/batch/types.ts'
import { createBatchIdentity } from './batch-identity.ts'

const { userId, spaceId } = exampleSession
const scope = { userId, spaceId, draftId: crypto.randomUUID(), generation: 1 }

// Rows 2 and 4 have identical text. Row 3 is short and can be repaired in place.
const raw = '编号\t读数\t备注\n甲🧪\t0\t\n乙\t1\n甲🧪\t0\t'

function draft(rawText = raw, selectedRowNumbers = [2, 4], committedRowNumbers: number[] = []): BatchDraftSnapshot {
  return {
    rawText, format: 'tsv', rowKind: 'run', ...evaluateRawTable(rawText, 'tsv'),
    selectedRowNumbers, committedRowNumbers,
  }
}

function request(
  snapshot: BatchDraftSnapshot, explicitClears = new Set<string>(), confirmedRows?: readonly number[],
): BatchCommitPayload {
  const { parsed, rowKind, selectedRowNumbers, committedRowNumbers } = snapshot
  const plan = buildBatchCommitPlan(
    parsed, rowKind, new Set(selectedRowNumbers), new Set(committedRowNumbers),
    new Set(), explicitClears, confirmedRows !== undefined, new Set(confirmedRows),
  )
  const payload = materializeCommitPayload(plan, rowKind, generateClientToken('batch'), generateClientToken('op'))
  return cloneBatchCommitPayload(deepFreezeBatchCommitPayload(payload))
}

test.each(['run', 'sample', 'reading'] as const)('binds duplicate %s rows by position and reuses a pending ticket', rowKind => {
  const identity = createBatchIdentity(scope)
  const payload = request({ ...draft(), rowKind })
  const ticket = identity.prepare(payload)
  expect(ticket).toMatchObject({
    rowKind, localBatchId: payload.batchId, localOperationId: payload.clientOperationId,
  })
  expect(ticket.rows.map(row => row.rowNumber)).toEqual([2, 4])
  expect(ticket.selectedRowIds).toEqual(ticket.rows.map(row => row.rowId))
  const keys = [ticket.batchId, ticket.clientOperationId, ...ticket.selectedRowIds]
  expect(keys.every(key => Check(id, key))).toBe(true)
  expect(new Set(keys).size).toBe(keys.length)
  expect([ticket, ticket.rows, ...ticket.rows, ticket.selectedRowIds].every(Object.isFrozen)).toBe(true)
  expect(identity.prepare(cloneBatchCommitPayload(payload))).toBe(ticket)
})

test('an edited cell with the same UI keys or a concurrent request cannot replace the pending operation', () => {
  const identity = createBatchIdentity(scope)
  const payload = request(draft())
  const original = cloneBatchCommitPayload(payload)
  const ticket = identity.prepare(payload)
  const before = structuredClone(identity.snapshot())
  const edited = request(draft(raw.replace('甲🧪\t0', '甲🧪\t9')))
  expect(() => identity.prepare({ ...original, rows: edited.rows })).toThrow()
  const cleared = request(draft(), new Set([cellCoordKey(2, 3)]))
  expect(() => identity.prepare({ ...original, rows: cleared.rows, explicitClears: cleared.explicitClears })).toThrow()
  expect(() => identity.prepare({ ...original, batchId: generateClientToken('batch') })).toThrow()
  expect(() => identity.prepare({ ...original, clientOperationId: generateClientToken('op') })).toThrow()
  expect(() => identity.prepare(request(draft()))).toThrow()
  expect(identity.snapshot()).toEqual(before)
  expect(identity.prepare(original)).toBe(ticket)
})

test('requires exactly the selected identities and a live ticket before consuming the pending operation', () => {
  const identity = createBatchIdentity(scope)
  const payload = request(draft())
  const ticket = identity.prepare(payload)
  const [a, b] = ticket.selectedRowIds
  const before = structuredClone(identity.snapshot())
  for (const wrong of [[], [a!], [a!, a!], [a!, crypto.randomUUID()], [a!, b!, crypto.randomUUID()]]) {
    expect(identity.confirm(ticket, wrong)).toBe(false)
  }
  expect(identity.confirm(structuredClone(ticket), ticket.selectedRowIds)).toBe(false)
  expect(identity.snapshot()).toEqual(before)
  expect(identity.prepare(payload)).toBe(ticket)
  expect(identity.confirm(ticket, [b!, a!])).toBe(true)
  expect(identity.confirm(ticket, ticket.selectedRowIds)).toBe(false)
  expect(identity.reject(ticket)).toBe(false)
  expect([...identity.snapshot().committedRowNumbers].sort()).toEqual([2, 4])
  expect(() => identity.prepare(request(draft(raw, [4])))).toThrow()
})

test('retrying both original UI keys after rejection renews the ticket and preserves the operation', () => {
  const identity = createBatchIdentity(scope)
  const payload = request(draft())
  const first = identity.prepare(payload)
  expect(identity.reject(first)).toBe(true)
  const renewed = identity.prepare(cloneBatchCommitPayload(payload))
  expect(renewed).not.toBe(first)
  expect(renewed.clientOperationId).toBe(first.clientOperationId)
  expect(renewed).toEqual(first)
  expect(identity.confirm(first, renewed.selectedRowIds)).toBe(false)
  expect(identity.reject(first)).toBe(false)
  expect(identity.prepare(payload)).toBe(renewed)
  expect(identity.confirm(renewed, renewed.selectedRowIds)).toBe(true)
})

test('new UI keys after rejection start a new operation and late settlement cannot consume it', () => {
  const identity = createBatchIdentity(scope)
  const first = identity.prepare(request(draft()))
  expect(identity.reject(first)).toBe(true)
  const next = request(draft())
  const retry = identity.prepare(next)
  expect(retry.clientOperationId).not.toBe(first.clientOperationId)
  expect(identity.reject(first)).toBe(false)
  expect(identity.confirm(first, first.selectedRowIds)).toBe(false)
  expect(identity.prepare(next)).toBe(retry)
  expect(identity.confirm(retry, retry.selectedRowIds)).toBe(true)
})

test('a request mixing a committed row with a free row fails as a whole', () => {
  const identity = createBatchIdentity(scope)
  const first = identity.prepare(request(draft(raw, [2])))
  expect(identity.confirm(first, first.selectedRowIds)).toBe(true)
  const before = structuredClone(identity.snapshot())
  const mixed = request(draft())
  expect(mixed.selectedRowNumbers).toEqual([2, 4])
  expect(() => identity.prepare(mixed)).toThrow()
  expect(identity.snapshot()).toEqual(before)
  const remaining = identity.prepare(request(draft(raw, [4], [2])))
  expect(remaining.rows).toEqual(before.rows.filter(row => row.rowNumber === 4))
  expect(identity.confirm(remaining, remaining.selectedRowIds)).toBe(true)
})

test('a replacement table must still contain all committed positions and enough valid rows', () => {
  const identity = createBatchIdentity(scope)
  const first = identity.prepare(request(draft(raw, [4])))
  expect(identity.confirm(first, first.selectedRowIds)).toBe(true)
  const before = structuredClone(identity.snapshot())
  const one = raw.split('\n').slice(0, 2).join('\n')
  const two = one + '\n乙\t1\t补齐'
  const onlyFirstValid = replaceRowRawLine(raw, draft().parsed, 'tsv', 4, '甲🧪\t0')
  // Two valid rows isolate the missing position. Three rows isolate the validity check.
  for (const text of [one, two, onlyFirstValid]) {
    const payload = request(draft(text, [2], [4]))
    expect(payload.selectedRowNumbers).toEqual([2])
    expect(() => identity.prepare(payload)).toThrow()
    expect(identity.snapshot()).toEqual(before)
  }
  const next = identity.prepare(request(draft(raw, [2], [4])))
  expect(identity.confirm(next, next.selectedRowIds)).toBe(true)
})

test('dropping an uncommitted tail still allows a corrected row to use its reserved identity', () => {
  const identity = createBatchIdentity(scope)
  const first = identity.prepare(request(draft(raw, [2])))
  expect(identity.confirm(first, first.selectedRowIds)).toBe(true)
  const reserved = identity.snapshot().rows.find(row => row.rowNumber === 3)
  const repaired = replaceRowRawLine(raw, draft().parsed, 'tsv', 3, '乙\t1\t补齐')
  const shorter = repaired.slice(0, repaired.lastIndexOf('\n'))
  const next = identity.prepare(request(draft(shorter, [3], [2])))
  expect(next.batchId).toBe(first.batchId)
  expect(next.rows).toEqual([reserved])
  expect(identity.confirm(next, next.selectedRowIds)).toBe(true)
  expect(identity.snapshot().committedRowNumbers).toEqual([2, 3])
})

test('G11 fallback keys remain local and cannot replace a valid K3 UUID', () => {
  let payload: BatchCommitPayload
  vi.stubGlobal('crypto', {})
  try {
    payload = request(draft())
  } finally {
    vi.unstubAllGlobals()
  }
  expect(payload.batchId).toMatch(/^batch-[0-9a-z]+-[1-9][0-9]*$/)
  expect(payload.clientOperationId).toMatch(/^op-[0-9a-z]+-[1-9][0-9]*$/)
  const invalid = createBatchIdentity(scope, { uuid: () => payload.clientOperationId })
  const empty = invalid.snapshot()
  expect(() => invalid.prepare(payload)).toThrow()
  expect(invalid.snapshot()).toEqual(empty)

  const identity = createBatchIdentity(scope)
  for (const patch of [
    { batchId: payload.clientOperationId }, { batchId: 'batch-abc-0' },
    { clientOperationId: payload.batchId }, { clientOperationId: 'op-abc-1/2' },
  ]) {
    expect(() => identity.prepare({ ...payload, ...patch })).toThrow()
    expect(identity.snapshot()).toEqual(empty)
  }
  const ticket = identity.prepare(payload)
  expect(ticket.localBatchId).toBe(payload.batchId)
  expect(ticket.localOperationId).toBe(payload.clientOperationId)
  expect(Check(id, ticket.batchId) && Check(id, ticket.clientOperationId)).toBe(true)
  expect(identity.confirm(ticket, ticket.selectedRowIds)).toBe(true)
})

test.each(['collision', 'exception'])('an allocation %s leaves no partial batch or reserved rows', fault => {
  const firstId = crypto.randomUUID()
  let calls = 0
  const identity = createBatchIdentity(scope, { uuid() {
    calls++
    if (calls === 1) return firstId
    if (calls === 3) {
      if (fault === 'collision') return firstId
      throw new Error('UUID unavailable')
    }
    return crypto.randomUUID()
  } })
  const before = structuredClone(identity.snapshot())
  const payload = request(draft())
  expect(() => identity.prepare(payload)).toThrow()
  expect(calls).toBeGreaterThanOrEqual(3)
  expect(identity.snapshot()).toEqual(before)
  const ticket = identity.prepare(payload)
  expect(ticket.rows.map(row => row.rowNumber)).toEqual([2, 4])
  expect(identity.confirm(ticket, ticket.selectedRowIds)).toBe(true)
})

test('invalid row counts and incomplete or foreign execution confirmations cannot start an operation', () => {
  const identity = createBatchIdentity(scope)
  const payload = request(draft(), new Set(), [2, 4])
  expect(payload.confirmExecutionRowNumbers).toEqual([2, 4])
  const before = structuredClone(identity.snapshot())
  for (const totalDataRows of [NaN, -1, 3.5]) {
    const expectedCounts = { ...payload.expectedCounts, totalDataRows }
    expect(() => identity.prepare({ ...payload, expectedCounts })).toThrow()
  }
  for (const confirmExecutionRowNumbers of [[2], [2, 2], [2, 3, 4]]) {
    expect(() => identity.prepare({ ...payload, confirmExecutionRowNumbers })).toThrow()
  }
  expect(identity.snapshot()).toEqual(before)
  const confirmed = identity.prepare(payload)
  expect(confirmed.rows.map(row => row.rowNumber)).toEqual([2, 4])
})

test('repairing a skipped reading keeps its reserved row and batch across a snapshot and fresh G11 keys', () => {
  const identity = createBatchIdentity(scope)
  const initial: BatchDraftSnapshot = { ...draft(), rowKind: 'reading' }
  const first = identity.prepare(request(initial))
  expect(first.rows.map(row => row.rowNumber)).toEqual([2, 4])
  const reserved = identity.snapshot().rows.find(row => row.rowNumber === 3)
  expect(reserved).toBeDefined()
  expect(first.selectedRowIds).not.toContain(reserved!.rowId)
  expect(identity.confirm(first, first.selectedRowIds)).toBe(true)
  const snapshot = JSON.parse(JSON.stringify(identity.snapshot())) as unknown
  identity.close()

  const restored = createBatchIdentity(scope, { snapshot })
  const repaired = replaceRowRawLine(raw, initial.parsed, 'tsv', 3, '乙\t1\t补齐')
  const payload = request({ ...draft(repaired, [3], [2, 4]), rowKind: 'reading' })
  expect(payload.selectedRowNumbers).toEqual([3])
  const next = restored.prepare(payload)
  expect(next.localBatchId).not.toBe(first.localBatchId)
  expect(next.localOperationId).not.toBe(first.localOperationId)
  expect(next.batchId).toBe(first.batchId)
  expect(next.clientOperationId).not.toBe(first.clientOperationId)
  expect(next.rows).toEqual([reserved])
  expect(next.selectedRowIds).toEqual([reserved!.rowId])
  expect(restored.confirm(next, next.selectedRowIds)).toBe(true)
  expect([...restored.snapshot().committedRowNumbers].sort()).toEqual([2, 3, 4])
})

test('a reading supplement binds zero new runs to the original batch and exact executed revision', () => {
  const identity = createBatchIdentity(scope)
  const initial = { ...draft(), rowKind: 'reading' as const }
  const first = identity.prepare(request(initial))
  const run = { recordId: crypto.randomUUID(), revisionId: crypto.randomUUID(), version: 2, runId: crypto.randomUUID() }
  const anchor = { batchId: first.batchId, run }
  const repaired = replaceRowRawLine(raw, initial.parsed, 'tsv', 3, '乙\t1\t补齐')
  const payload = request({ ...draft(repaired, [3], [2, 4]), rowKind: 'reading' })
  const append = { ...payload, expectedCounts: { ...payload.expectedCounts, addedRuns: 0 } }
  expect(() => identity.prepare(append, anchor)).toThrow()
  expect(identity.confirm(first, first.selectedRowIds)).toBe(true)
  const before = identity.snapshot()
  expect(() => identity.prepare(append)).toThrow()
  expect(() => identity.prepare(append, { ...anchor, batchId: crypto.randomUUID() })).toThrow()
  expect(() => identity.prepare(append, { ...anchor, run: { ...run, version: 0 } })).toThrow()
  expect(() => identity.prepare(payload, anchor)).toThrow()
  expect(identity.snapshot()).toEqual(before)

  const next = identity.prepare(append, anchor)
  const original = structuredClone(run)
  run.version++
  expect(next.readingRun).toEqual(original)
  expect(Object.isFrozen(next.readingRun)).toBe(true)
  expect(next.rows).toEqual([before.rows[1]])
  const snapshot = identity.snapshot()
  identity.close()
  const restored = createBatchIdentity(scope, { snapshot })
  for (const changed of [run, { ...original, recordId: crypto.randomUUID() },
    { ...original, revisionId: crypto.randomUUID() }, { ...original, runId: crypto.randomUUID() }]) {
    expect(() => restored.prepare(append, { ...anchor, run: changed })).toThrow()
  }
  expect(restored.snapshot()).toEqual(snapshot)
  const retry = restored.prepare(append, { ...anchor, run: original })
  expect(retry).toEqual(next)
  expect(restored.confirm(next, retry.selectedRowIds)).toBe(false)
  expect(restored.confirm(retry, retry.selectedRowIds)).toBe(true)
  expect(restored.snapshot().committedRowNumbers).toEqual([2, 3, 4])
})

test('pending metadata survives a JSON round trip but authority stays with the live instance and scope', () => {
  const identity = createBatchIdentity(scope)
  const payload = request(draft())
  const ticket = identity.prepare(payload)
  const encoded = JSON.stringify(identity.snapshot())
  expect(encoded).not.toContain('甲🧪')
  expect(encoded).not.toContain('读数')
  const snapshot: unknown = JSON.parse(encoded)
  const switched = { userId: crypto.randomUUID(), spaceId: crypto.randomUUID() }
  for (const patch of [
    switched, { userId: crypto.randomUUID() }, { spaceId: crypto.randomUUID() },
    { draftId: crypto.randomUUID() }, { generation: scope.generation + 1 },
  ]) {
    expect(() => createBatchIdentity({ ...scope, ...patch }, { snapshot })).toThrow()
  }
  identity.close()
  expect(() => identity.prepare(payload)).toThrow()
  expect(identity.confirm(ticket, ticket.selectedRowIds)).toBe(false)
  expect(identity.reject(ticket)).toBe(false)
  const other = createBatchIdentity({ ...scope, ...switched })
  const fresh = other.prepare(cloneBatchCommitPayload(payload))
  expect(other.confirm(ticket, fresh.selectedRowIds)).toBe(false)
  expect(other.reject(ticket)).toBe(false)
  expect(other.confirm(fresh, fresh.selectedRowIds)).toBe(true)
  other.close()
  const restored = createBatchIdentity(scope, { snapshot })
  const edited = request(draft(raw.replace('甲🧪\t0', '甲🧪\t9')))
  expect(() => restored.prepare({ ...payload, rows: edited.rows })).toThrow()
  const current = restored.prepare(cloneBatchCommitPayload(payload))
  expect(current).toEqual(ticket)
  expect(current).not.toBe(ticket)
  expect(restored.confirm(ticket, current.selectedRowIds)).toBe(false)
  expect(restored.reject(ticket)).toBe(false)
  expect(restored.confirm(current, current.selectedRowIds)).toBe(true)
})

test('duplicate request positions cannot allocate a row twice or poison the next valid request', () => {
  const identity = createBatchIdentity(scope)
  const before = structuredClone(identity.snapshot())
  const payload = request(draft())
  const row = payload.rows[0]!
  expect(() => identity.prepare({ ...payload, selectedRowNumbers: [2, 2], rows: [row, row] })).toThrow()
  expect(identity.snapshot()).toEqual(before)
  expect(identity.prepare(payload).rows.map(item => item.rowNumber)).toEqual([2, 4])
})

test('refuses malformed scopes and inconsistent persisted row ownership', () => {
  for (const generation of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => createBatchIdentity({ ...scope, generation })).toThrow()
  }
  const identity = createBatchIdentity(scope)
  identity.prepare(request(draft()))
  const saved = identity.snapshot()
  const [first, second, third] = saved.rows
  for (const patch of [
    { version: 2 }, { batchId: 'bad' },
    { rows: [first, first, third] },
    { rows: [first, { ...second, rowId: first!.rowId }, third] },
    { committedRowNumbers: [2] },
    { pending: { ...saved.pending, selectedRowNumbers: [2, 2] } },
    { pending: { ...saved.pending, selectedRowNumbers: [2, 5] } },
  ]) {
    expect(() => createBatchIdentity(scope, { snapshot: { ...saved, ...patch } })).toThrow()
  }
})
