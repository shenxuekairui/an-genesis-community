import {
  detectForbiddenTextReason, type CellCoordinate, type RowKind, type RowIntentCounts,
} from '../../../../modules/ingest/index.ts'
import type { BatchCommitPayload, BatchCommitReceipt, BatchCommitRowPayload } from './types.ts'
import type { BuiltBatchCommitPlan } from './batch-state.ts'

const RECEIPT_ID_FORBIDDEN_ASCII_RE = /[\r\n\t]/

function isValidReceiptId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !RECEIPT_ID_FORBIDDEN_ASCII_RE.test(value) &&
    detectForbiddenTextReason(value) === null
  )
}

function isSafeNonNegativeInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    !Object.is(value, -0)
  )
}

function isExactNonNegativeInt(value: unknown, expected: number): value is number {
  return isSafeNonNegativeInt(value) && Object.is(value, expected)
}

type RawReceiptCountsSnapshot = {
  readonly totalDataRows: unknown
  readonly validRows: unknown
  readonly invalidRows: unknown
  readonly selectedValidRows: unknown
  readonly skippedInvalidRows: unknown
  readonly addedRuns: unknown
  readonly addedSamples: unknown
  readonly addedReadings: unknown
}

type RawReceiptSnapshot = {
  readonly batchCommitId: unknown
  readonly revisionId: unknown
  readonly batchId: unknown
  readonly clientOperationId: unknown
  readonly rowKind: unknown
  readonly committedRowNumbers: readonly unknown[]
  readonly skippedInvalidRowNumbers: readonly unknown[] | undefined
  readonly skippedInvalidCount: unknown
  readonly expectedCounts: RawReceiptCountsSnapshot
  readonly committedAt: unknown
}

function extractPlainDenseArray(
  rawArr: unknown,
  expectedLength: number,
): readonly unknown[] | null {
  if (!Array.isArray(rawArr)) {
    return null
  }
  const len = rawArr.length
  if (!isSafeNonNegativeInt(len) || len !== expectedLength) {
    return null
  }
  const copy: unknown[] = []
  for (let i = 0; i < len; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(rawArr, i)) {
      return null
    }
    copy.push(rawArr[i])
  }
  return copy
}

function extractReceiptSnapshot(
  rawReceipt: unknown,
  expectedCommittedLength: number,
  expectedSkippedLength: number,
): RawReceiptSnapshot | null {
  if (rawReceipt === null || typeof rawReceipt !== 'object' || Array.isArray(rawReceipt)) {
    return null
  }
  const obj = rawReceipt as Record<string, unknown>
  const batchCommitId = obj.batchCommitId
  const revisionId = obj.revisionId
  const batchId = obj.batchId
  const clientOperationId = obj.clientOperationId
  const rowKind = obj.rowKind
  const rawCommittedRows = obj.committedRowNumbers
  const rawSkippedRows = obj.skippedInvalidRowNumbers
  const skippedInvalidCount = obj.skippedInvalidCount
  const rawExpectedCounts = obj.expectedCounts
  const committedAt = obj.committedAt

  const committedRowNumbers = extractPlainDenseArray(rawCommittedRows, expectedCommittedLength)
  if (committedRowNumbers === null) {
    return null
  }

  let skippedInvalidRowNumbers: readonly unknown[] | undefined
  if (rawSkippedRows !== undefined) {
    const extracted = extractPlainDenseArray(rawSkippedRows, expectedSkippedLength)
    if (extracted === null) {
      return null
    }
    skippedInvalidRowNumbers = extracted
  }

  if (
    rawExpectedCounts === null ||
    typeof rawExpectedCounts !== 'object' ||
    Array.isArray(rawExpectedCounts)
  ) {
    return null
  }
  const countsObj = rawExpectedCounts as Record<string, unknown>
  const expectedCounts: RawReceiptCountsSnapshot = {
    totalDataRows: countsObj.totalDataRows,
    validRows: countsObj.validRows,
    invalidRows: countsObj.invalidRows,
    selectedValidRows: countsObj.selectedValidRows,
    skippedInvalidRows: countsObj.skippedInvalidRows,
    addedRuns: countsObj.addedRuns,
    addedSamples: countsObj.addedSamples,
    addedReadings: countsObj.addedReadings,
  }

  return {
    batchCommitId,
    revisionId,
    batchId,
    clientOperationId,
    rowKind,
    committedRowNumbers,
    skippedInvalidRowNumbers,
    skippedInvalidCount,
    expectedCounts,
    committedAt,
  }
}

function areReceiptSnapshotsEqual(a: RawReceiptSnapshot, b: RawReceiptSnapshot): boolean {
  if (
    !Object.is(a.batchCommitId, b.batchCommitId) ||
    !Object.is(a.revisionId, b.revisionId) ||
    !Object.is(a.batchId, b.batchId) ||
    !Object.is(a.clientOperationId, b.clientOperationId) ||
    !Object.is(a.rowKind, b.rowKind) ||
    !Object.is(a.skippedInvalidCount, b.skippedInvalidCount) ||
    !Object.is(a.committedAt, b.committedAt)
  ) {
    return false
  }

  if (a.committedRowNumbers.length !== b.committedRowNumbers.length) {
    return false
  }
  for (let i = 0; i < a.committedRowNumbers.length; i += 1) {
    if (!Object.is(a.committedRowNumbers[i], b.committedRowNumbers[i])) {
      return false
    }
  }

  if (a.skippedInvalidRowNumbers === undefined || b.skippedInvalidRowNumbers === undefined) {
    if (a.skippedInvalidRowNumbers !== b.skippedInvalidRowNumbers) {
      return false
    }
  } else {
    if (a.skippedInvalidRowNumbers.length !== b.skippedInvalidRowNumbers.length) {
      return false
    }
    for (let i = 0; i < a.skippedInvalidRowNumbers.length; i += 1) {
      if (!Object.is(a.skippedInvalidRowNumbers[i], b.skippedInvalidRowNumbers[i])) {
        return false
      }
    }
  }

  return (
    Object.is(a.expectedCounts.totalDataRows, b.expectedCounts.totalDataRows) &&
    Object.is(a.expectedCounts.validRows, b.expectedCounts.validRows) &&
    Object.is(a.expectedCounts.invalidRows, b.expectedCounts.invalidRows) &&
    Object.is(a.expectedCounts.selectedValidRows, b.expectedCounts.selectedValidRows) &&
    Object.is(a.expectedCounts.skippedInvalidRows, b.expectedCounts.skippedInvalidRows) &&
    Object.is(a.expectedCounts.addedRuns, b.expectedCounts.addedRuns) &&
    Object.is(a.expectedCounts.addedSamples, b.expectedCounts.addedSamples) &&
    Object.is(a.expectedCounts.addedReadings, b.expectedCounts.addedReadings)
  )
}

/**
 * Strictly validates an untrusted `BatchCommitReceipt` against the submitted `payload` and
 * `expectedInvalidRowNumbers` using two isolated plain snapshots (catching throwing getters
 * and value-mutating getters between reads), and returns a deeply frozen snapshot purely
 * constructed from validated primitive copies. Returns `null` on any violation.
 */
export function validateAndSnapshotBatchCommitReceipt(
  rawReceipt: unknown,
  payload: BatchCommitPayload,
  expectedInvalidRowNumbers: readonly number[],
): BatchCommitReceipt | null {
  const expectedSelectedSet = new Set<number>(payload.selectedRowNumbers)
  if (
    expectedSelectedSet.size === 0 ||
    expectedSelectedSet.size !== payload.selectedRowNumbers.length
  ) {
    return null
  }

  const expectedInvalidSet = new Set<number>(expectedInvalidRowNumbers)
  if (
    expectedInvalidSet.size !== expectedInvalidRowNumbers.length ||
    payload.expectedCounts.skippedInvalidRows !== expectedInvalidRowNumbers.length
  ) {
    return null
  }

  try {
    const snap1 = extractReceiptSnapshot(
      rawReceipt,
      expectedSelectedSet.size,
      expectedInvalidSet.size,
    )
    if (snap1 === null) {
      return null
    }

    if (!isValidReceiptId(snap1.batchCommitId) || !isValidReceiptId(snap1.revisionId)) {
      return null
    }
    if (typeof snap1.batchId !== 'string' || snap1.batchId !== payload.batchId) {
      return null
    }
    if (
      typeof snap1.clientOperationId !== 'string' ||
      snap1.clientOperationId !== payload.clientOperationId
    ) {
      return null
    }
    if (snap1.rowKind !== payload.rowKind) {
      return null
    }
    const validatedRowKind: RowKind = payload.rowKind

    const validatedCommittedRows: number[] = []
    const seenCommitted = new Set<number>()
    for (const item of snap1.committedRowNumbers) {
      if (
        !isSafeNonNegativeInt(item) ||
        seenCommitted.has(item) ||
        !expectedSelectedSet.has(item)
      ) {
        return null
      }
      seenCommitted.add(item)
      validatedCommittedRows.push(item)
    }
    if (seenCommitted.size !== expectedSelectedSet.size) {
      return null
    }

    const c = snap1.expectedCounts
    const p = payload.expectedCounts
    if (
      !isExactNonNegativeInt(c.totalDataRows, p.totalDataRows) ||
      !isExactNonNegativeInt(c.validRows, p.validRows) ||
      !isExactNonNegativeInt(c.invalidRows, p.invalidRows) ||
      !isExactNonNegativeInt(c.selectedValidRows, p.selectedValidRows) ||
      !isExactNonNegativeInt(c.skippedInvalidRows, p.skippedInvalidRows) ||
      !isExactNonNegativeInt(c.addedRuns, p.addedRuns) ||
      !isExactNonNegativeInt(c.addedSamples, p.addedSamples) ||
      !isExactNonNegativeInt(c.addedReadings, p.addedReadings)
    ) {
      return null
    }

    if (snap1.skippedInvalidRowNumbers !== undefined) {
      const seenInvalid = new Set<number>()
      for (const item of snap1.skippedInvalidRowNumbers) {
        if (
          !isSafeNonNegativeInt(item) ||
          seenInvalid.has(item) ||
          !expectedInvalidSet.has(item)
        ) {
          return null
        }
        seenInvalid.add(item)
      }
      if (
        seenInvalid.size !== expectedInvalidSet.size ||
        !Object.is(seenInvalid.size, p.skippedInvalidRows)
      ) {
        return null
      }
    }

    if (snap1.skippedInvalidCount !== undefined) {
      if (
        !isExactNonNegativeInt(snap1.skippedInvalidCount, expectedInvalidRowNumbers.length) ||
        !Object.is(snap1.skippedInvalidCount, p.skippedInvalidRows)
      ) {
        return null
      }
    }

    if (snap1.committedAt !== undefined) {
      if (
        typeof snap1.committedAt !== 'string' ||
        detectForbiddenTextReason(snap1.committedAt) !== null
      ) {
        return null
      }
    }

    const snap2 = extractReceiptSnapshot(
      rawReceipt,
      expectedSelectedSet.size,
      expectedInvalidSet.size,
    )
    if (snap2 === null || !areReceiptSnapshotsEqual(snap1, snap2)) {
      return null
    }

    const frozenCommittedRows = Object.freeze([...validatedCommittedRows].sort((a, b) => a - b))
    const frozenSkippedRows = Object.freeze([...expectedInvalidRowNumbers].sort((a, b) => a - b))
    const frozenExpectedCounts: RowIntentCounts = Object.freeze({
      totalDataRows: c.totalDataRows,
      validRows: c.validRows,
      invalidRows: c.invalidRows,
      selectedValidRows: c.selectedValidRows,
      skippedInvalidRows: c.skippedInvalidRows,
      addedRuns: c.addedRuns,
      addedSamples: c.addedSamples,
      addedReadings: c.addedReadings,
    })

    return Object.freeze({
      batchCommitId: snap1.batchCommitId,
      revisionId: snap1.revisionId,
      batchId: snap1.batchId,
      clientOperationId: snap1.clientOperationId,
      rowKind: validatedRowKind,
      committedRowNumbers: frozenCommittedRows,
      skippedInvalidRowNumbers: frozenSkippedRows,
      skippedInvalidCount: frozenSkippedRows.length,
      expectedCounts: frozenExpectedCounts,
      ...(snap1.committedAt !== undefined ? { committedAt: snap1.committedAt } : {}),
    })
  } catch {
    return null
  }
}

export function cloneBatchCommitPayload(payload: BatchCommitPayload): BatchCommitPayload {
  const clonedRows: BatchCommitRowPayload[] = payload.rows.map((row) => ({
    rowNumber: row.rowNumber,
    cells: row.cells.map((cell) => ({
      row: cell.row,
      column: cell.column,
      header: cell.header,
      action: cell.action,
      value: cell.value,
      isException: cell.isException,
      raw: cell.raw,
      text: cell.text,
    })),
  }))

  const c = payload.expectedCounts
  const clonedCounts: RowIntentCounts = {
    totalDataRows: c.totalDataRows,
    validRows: c.validRows,
    invalidRows: c.invalidRows,
    selectedValidRows: c.selectedValidRows,
    skippedInvalidRows: c.skippedInvalidRows,
    addedRuns: c.addedRuns,
    addedSamples: c.addedSamples,
    addedReadings: c.addedReadings,
  }

  const clonedClears: CellCoordinate[] = payload.explicitClears.map((coord) => ({
    row: coord.row,
    column: coord.column,
  }))

  return {
    batchId: payload.batchId,
    clientOperationId: payload.clientOperationId,
    rowKind: payload.rowKind,
    selectedRowNumbers: [...payload.selectedRowNumbers],
    rows: clonedRows,
    expectedCounts: clonedCounts,
    explicitClears: clonedClears,
    ...(payload.confirmExecutionRowNumbers !== undefined
      ? { confirmExecutionRowNumbers: [...payload.confirmExecutionRowNumbers] }
      : {}),
  }
}

export function deepFreezeBatchCommitPayload(payload: BatchCommitPayload): BatchCommitPayload {
  const cloned = cloneBatchCommitPayload(payload)
  Object.freeze(cloned.selectedRowNumbers)
  for (const row of cloned.rows) {
    for (const cell of row.cells) {
      Object.freeze(cell)
    }
    Object.freeze(row.cells)
    Object.freeze(row)
  }
  Object.freeze(cloned.rows)
  Object.freeze(cloned.expectedCounts)
  for (const coord of cloned.explicitClears) {
    Object.freeze(coord)
  }
  Object.freeze(cloned.explicitClears)
  if (cloned.confirmExecutionRowNumbers !== undefined) {
    Object.freeze(cloned.confirmExecutionRowNumbers)
  }
  return Object.freeze(cloned)
}

export function materializeCommitPayload(
  plan: BuiltBatchCommitPlan,
  rowKind: RowKind,
  batchId: string,
  clientOperationId: string,
): BatchCommitPayload {
  return {
    batchId,
    clientOperationId,
    rowKind,
    selectedRowNumbers: plan.submittableRowNumbers,
    rows: plan.rows,
    expectedCounts: plan.submittablePlan.counts,
    explicitClears: plan.explicitClears,
    ...(plan.confirmExecutionRowNumbers !== undefined
      ? { confirmExecutionRowNumbers: plan.confirmExecutionRowNumbers }
      : {}),
  }
}

let fallbackOpCounter = 0

export function generateClientToken(prefix: string): string {
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    return `${prefix}-${globalThis.crypto.randomUUID()}`
  }
  fallbackOpCounter += 1
  return `${prefix}-${Date.now().toString(36)}-${fallbackOpCounter}`
}
