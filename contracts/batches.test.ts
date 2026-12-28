import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import {
  isBatchPreview, isBatchPreviewRequest, isBatchReceipt, isNewBatchWrite, previewCounts, validBatchChange, type BatchPreviewRequest, type BatchPreview,
} from './batches.ts'

const a = randomUUID(), b = randomUUID()
const reading = { label: '电位', status: 'quantified', raw: '−0.00', unit: 'mV' }
const request: BatchPreviewRequest = {
  batchId: randomUUID(), rowKind: 'reading', selectedRowIds: [a],
  rows: [{ rowId: a, changes: { reading } }, { rowId: b, changes: { reading: { ...reading, unit: '' } } }],
}
const good: BatchPreview = {
  batchId: request.batchId, rowKind: 'reading', canCommit: true,
  counts: { addedRuns: 1, addedReadings: 1, addedSamples: 0 },
  rows: [{ rowId: a, status: 'ready' }, { rowId: b, status: 'invalid', error: 'INVALID_INPUT' }],
}

test('preview keys bind an ordered submission to a unique set of rows, without tenant or execution overrides', () => {
  expect(isBatchPreviewRequest(request)).toBe(true)
  for (const patch of [
    { selectedRowIds: [a, a] }, { selectedRowIds: [randomUUID()] }, { batchId: a },
    { userId: randomUUID() }, { rows: [request.rows[0], request.rows[0]] },
    { rows: [{ ...request.rows[0], baseVersion: 1 }] },
    { rows: [{ rowId: a, changes: { reading, confirmExecution: true } }] },
    { rows: [{ rowId: a, changes: { reading: { ...reading, spaceId: randomUUID() } } }] },
  ]) expect(isBatchPreviewRequest({ ...request, ...patch })).toBe(false)
})

test('an absent unit, invisible label, unknown state and illicit numeric substitute cannot become valid readings', () => {
  expect(validBatchChange('reading', { reading })).toBe(true)
  for (const patch of [
    { unit: '' }, { raw: '1 mV' }, { timepoint: '\u2067' }, { label: '\u200B' },
    { status: 'pending' }, { status: 'missing' }, { raw: 'NaN' },
  ]) expect(validBatchChange('reading', { reading: { ...reading, ...patch } })).toBe(false)
  expect(validBatchChange('reading', { reading: { label: '电位', status: 'pending' } })).toBe(true)
  expect(validBatchChange('sample', { reading })).toBe(false)
  expect(validBatchChange('run', { body: '\u200B' })).toBe(false)
  expect(validBatchChange('run', { body: '甲\0乙' })).toBe(false)
})

test('the host rejects mismatched rows, unsupported evidence, bad counts or a partial selection disguised as success', () => {
  expect(isBatchPreview(good, request)).toBe(true)
  for (const patch of [
    { batchId: randomUUID() }, { rowKind: 'sample' }, { rows: [...good.rows].reverse() },
    { rows: [good.rows[0]] }, { rows: [good.rows[0], { rowId: b, status: 'skipped' }] },
    { rows: [good.rows[0], { rowId: b, status: 'invalid', error: 'SAMPLE_UNAVAILABLE' }] },
    { rows: [{ rowId: a, status: 'skipped' }, good.rows[1]] },
    { counts: { ...good.counts, addedRuns: 2 } }, { canCommit: false },
  ]) expect(isBatchPreview({ ...good, ...patch }, request)).toBe(false)
  const selected = { ...request, selectedRowIds: [a, b] }
  expect(isBatchPreview(good, selected)).toBe(false)
  expect(isBatchPreview({ ...good, canCommit: false, counts: {
    addedRuns: 0, addedSamples: 0, addedReadings: 0,
  } }, selected)).toBe(true)
})

test('an optional first-group manifest binds the entire original order while keeping unselected contents local', () => {
  const skipped = randomUUID()
  const root = { ...request, sourceRowIds: [skipped, a, b] }
  expect(isBatchPreviewRequest(root)).toBe(true)
  expect(isBatchPreview(good, root)).toBe(true)
  expect(isBatchPreviewRequest({ ...root, afterOperationId: randomUUID() })).toBe(false)
  for (const sourceRowIds of [[], [a], [b, a], [a, b, a], [a, request.batchId, b], [a, b, 'x']]) {
    expect(isBatchPreviewRequest({ ...request, sourceRowIds })).toBe(false)
  }
  for (const afterOperationId of [a, b, request.batchId, '', 'bad']) {
    expect(isBatchPreviewRequest({ ...request, afterOperationId })).toBe(false)
  }
})

test('a later reading group confirms selected rows again but cannot claim another execution', () => {
  const next = { ...request, afterOperationId: randomUUID() }
  const input = { request: next, execution: { state: 'ended' as const, body: '共用一次测量', confirmedRowIds: [a] } }
  const counts = { addedRuns: 0, addedSamples: 0, addedReadings: 1 }
  const reply = { batchId: request.batchId, rowKind: request.rowKind, counts, rows: [{ rowId: a, targetId: randomUUID() }] }
  expect(isNewBatchWrite(input)).toBe(true)
  expect(isNewBatchWrite({ request: next })).toBe(false)
  expect(isBatchPreview({ ...good, counts }, next)).toBe(true)
  expect(isBatchPreview(good, next)).toBe(false)
  expect(isBatchReceipt(reply, input)).toBe(true)
  expect(isBatchReceipt({ ...reply, counts: good.counts }, input)).toBe(false)
  expect(isBatchReceipt(reply, { ...input, request })).toBe(false)
  for (const kind of ['run', 'sample'] as const) expect(previewCounts(kind, 3, true)).toEqual(previewCounts(kind, 3))
})
