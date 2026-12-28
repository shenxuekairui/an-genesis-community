import { expect, test } from 'vitest'
import { isBatchPreviewRequest, validBatchChange } from '../../../contracts/batches.ts'
import { exampleSession } from '../../../contracts/examples.ts'
import { cellCoordKey, planRowIntentImport, type RowKind } from '../../../modules/ingest/index.ts'
import {
  applyCellPatchesToRawText, buildBatchCommitPlan, computeCommonBatchPreview, deepFreezeBatchCommitPayload,
  evaluateRawTable, generateClientToken, materializeCommitPayload, rowExceptionKey,
} from '../views/batch/batch-state.ts'
import { createBatchIdentity } from './batch-identity.ts'
import { mapBatchPreview, type BatchMapping } from './batch-mapping.ts'

const { userId, spaceId } = exampleSession
const invalid = 'INVALID_BATCH_MAPPING'
const run = { rowKind: 'run', body: '正文' } as const
const reading = { rowKind: 'reading', label: '项目', status: '状态' } as const

function prepare(rowKind: RowKind, text: string, selected: number[], options: {
  exceptions?: Set<string>, clears?: Set<string>, execute?: boolean,
} = {}) {
  const { parsed } = evaluateRawTable(text, 'tsv')
  const plan = buildBatchCommitPlan(
    parsed, rowKind, new Set(selected), new Set(), options.exceptions ?? new Set(),
    options.clears ?? new Set(), options.execute === true, new Set(selected),
  )
  const payload = deepFreezeBatchCommitPayload(materializeCommitPayload(
    plan, rowKind, generateClientToken('batch'), generateClientToken('op'),
  ))
  const identity = createBatchIdentity({ userId, spaceId, draftId: crypto.randomUUID(), generation: 1 })
  return { payload, ticket: identity.prepare(payload) }
}

test('uses decoded run text and ticket identities in table order for selected valid rows only', () => {
  const { payload, ticket } = prepare('run', ' 正文 \n"甲""乙🧪"\n丙\t多出一列\n 丁 \n未选', [4, 3, 2])
  expect(payload.selectedRowNumbers).toStrictEqual([2, 4])
  expect(payload.expectedCounts.skippedInvalidRows).toBe(1)
  const result = mapBatchPreview(payload, ticket, run)
  expect(isBatchPreviewRequest(result)).toBe(true)
  expect(result).toStrictEqual({
    batchId: ticket.batchId, rowKind: 'run', selectedRowIds: ticket.selectedRowIds, rows: [
      { rowId: ticket.rows[0]!.rowId, changes: { body: '甲"乙🧪' } },
      { rowId: ticket.rows[1]!.rowId, changes: { body: ' 丁 ' } },
    ],
  })
})

test('a common state edit preserves the sample exception even when labels match', () => {
  const raw = '状态\t名称\n原始\t甲\n缺列\n低温\t甲'
  const { parsed } = evaluateRawTable(raw, 'tsv')
  const exceptions = new Set([rowExceptionKey(4, '状态')])
  const { preview } = computeCommonBatchPreview(
    parsed, planRowIntentImport(parsed, 'sample'), new Set(), exceptions, new Set(),
    ['状态'], { 状态: '常温' }, new Set(), false,
  )
  expect(preview.preservedExceptionRowNumbers).toStrictEqual([4])
  const edited = applyCellPatchesToRawText(raw, parsed, 'tsv', preview.cells.flatMap(cell =>
    cell.action === 'set' ? [{ rowNumber: cell.rowNumber, column: 1, nextValue: cell.nextValue! }] : []))
  const { payload, ticket } = prepare('sample', edited, [2, 3, 4], { exceptions })
  expect(payload.rows[1]!.cells[0]!.isException).toBe(true)
  const result = mapBatchPreview(payload, ticket, { rowKind: 'sample', label: '名称', state: '状态' })
  expect(result).toStrictEqual({
    batchId: ticket.batchId, rowKind: 'sample', selectedRowIds: ticket.selectedRowIds, rows: [
      { rowId: ticket.rows[0]!.rowId, changes: { label: '甲', state: '常温' } },
      { rowId: ticket.rows[1]!.rowId, changes: { label: '甲', state: '低温' } },
    ],
  })
})

test('preserves numeric spelling and required blanks, omits optional blanks and leaves row errors to K3', () => {
  const raw = [
    '值\t状态\t时点\t项目\t单位',
    '−0.00\tquantified\t10 min\t电位\tmV',
    '\tpending\t\t电位\t',
    '0\tquantified\t\t电位\t  ',
    '3 mV\tquantified\t\t电位\tmV',
    '5\t \t30 min\t  \tV',
  ].join('\n')
  const { payload, ticket } = prepare('reading', raw, [2, 3, 4, 5, 6])
  const result = mapBatchPreview(payload, ticket, { ...reading, raw: '值', unit: '单位', timepoint: '时点' })
  expect(isBatchPreviewRequest(result)).toBe(true)
  expect(result.rows.map(row => row.changes)).toStrictEqual([
    { reading: { label: '电位', status: 'quantified', raw: '−0.00', unit: 'mV', timepoint: '10 min' } },
    { reading: { label: '电位', status: 'pending' } },
    { reading: { label: '电位', status: 'quantified', raw: '0' } },
    { reading: { label: '电位', status: 'quantified', raw: '3 mV', unit: 'mV' } },
    { reading: { label: '  ', status: ' ', raw: '5', unit: 'V', timepoint: '30 min' } },
  ])
  expect(result.rows.map(row => validBatchChange('reading', row.changes))).toStrictEqual([true, true, false, false, false])
})

test('does not invent a zero for non-detection or drop an explicit value to repair a row', () => {
  const raw = '状态\t项目\t值\nnot_detected\t浓度\t\n未检出\t浓度\t\nnot_detected\t浓度\t0'
  const { payload, ticket } = prepare('reading', raw, [2, 3, 4])
  const result = mapBatchPreview(payload, ticket, { ...reading, raw: '值' })
  expect(result.rows.map(row => row.changes)).toStrictEqual([
    { reading: { label: '浓度', status: 'not_detected' } },
    { reading: { label: '浓度', status: '未检出' } },
    { reading: { label: '浓度', status: 'not_detected', raw: '0' } },
  ])
  expect(result.rows.map(row => validBatchChange('reading', row.changes))).toStrictEqual([true, false, false])
})

test('requires exact, unique coverage even for an empty column and never infers extra fields', () => {
  const { payload, ticket } = prepare('reading', '项目\t状态\t单位\n电位\tpending\t', [2])
  const exact = { ...reading, unit: '单位' }
  expect(mapBatchPreview(payload, ticket, exact).rows[0]!.changes).toStrictEqual({
    reading: { label: '电位', status: 'pending' },
  })
  let reads = 0
  const getter = Object.defineProperty({ ...exact }, 'label', {
    enumerable: true, get() { reads++; return '项目' },
  })
  const extra = { ...exact, sampleId: crypto.randomUUID() }
  const foreign = { ...exact, spaceId: crypto.randomUUID() }
  const bad: BatchMapping[] = [
    reading, { ...exact, raw: '单位' }, { ...exact, label: ' 项目 ' },
    { ...exact, unit: '不存在' }, run, extra, foreign, getter,
  ]
  for (const mapping of bad) expect(() => mapBatchPreview(payload, ticket, mapping)).toThrow(invalid)
  expect(reads).toBe(0)
})

test('rejects foreign local keys, reordered identities, wrong row coordinates and missing cells', () => {
  const { payload, ticket } = prepare('run', '正文\n甲\n乙', [2, 3])
  const other = prepare('run', '正文\n甲\n乙', [2, 3]).ticket
  for (const bad of [
    { ...ticket, localBatchId: other.localBatchId }, { ...ticket, localOperationId: other.localOperationId },
    { ...ticket, rows: [...ticket.rows].reverse() }, { ...ticket, selectedRowIds: [...ticket.selectedRowIds].reverse() },
    { ...ticket, rowKind: 'sample' as const }, { ...ticket, selectedRowIds: ticket.selectedRowIds.slice(1) },
    { ...ticket, clientOperationId: ticket.batchId }, { ...ticket, batchId: ticket.selectedRowIds[0]! },
    { ...ticket, userId },
  ]) expect(() => mapBatchPreview(payload, bad, run)).toThrow(invalid)
  for (const rowId of ['not-a-uuid', ticket.selectedRowIds[0]!, ticket.clientOperationId]) {
    const rows = [ticket.rows[0]!, { ...ticket.rows[1]!, rowId }]
    const bad = { ...ticket, rows, selectedRowIds: rows.map(row => row.rowId) }
    expect(() => mapBatchPreview(payload, bad, run)).toThrow(invalid)
  }
  const first = payload.rows[0]!, second = payload.rows[1]!
  for (const row of [
    { ...second, rowNumber: 2 }, { ...second, cells: first.cells }, { ...second, cells: [] },
  ]) expect(() => mapBatchPreview({ ...payload, rows: [first, row] }, ticket, run)).toThrow(invalid)
  expect(() => mapBatchPreview({ ...payload, selectedRowNumbers: [3, 2] }, ticket, run)).toThrow(invalid)
})

test('a new-batch preview cannot silently discard clearing, execution confirmation or a reading anchor', () => {
  for (const options of [{ clears: new Set([cellCoordKey(2, 1)]) }, { execute: true }]) {
    const { payload, ticket } = prepare('run', '正文\n甲', [2], options)
    expect(() => mapBatchPreview(payload, ticket, run)).toThrow(invalid)
  }
  const { payload, ticket } = prepare('reading', '项目\t状态\n电位\tpending', [2])
  const readingRun = { recordId: crypto.randomUUID(), revisionId: crypto.randomUUID(), runId: crypto.randomUUID(), version: 1 }
  expect(() => mapBatchPreview(payload, { ...ticket, readingRun }, reading)).toThrow(invalid)
})
