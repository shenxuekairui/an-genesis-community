import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { executedRevision } from '../../../contracts/run-samples.ts'
import { rowKind, type RowKind } from '../../../contracts/table.ts'
import {
  DEFAULT_TABLE_PARSE_LIMITS as limits, detectForbiddenTextReason, normalizeHeaderKey,
} from '../../../modules/ingest/index.ts'
import { Sha256Hasher, sha256Bytes } from '../features/intake-files/sha256.ts'
import type { BatchCommitPayload } from '../views/batch/types.ts'

const closed = { additionalProperties: false }
const readingAnchor = T.Object({ batchId: id, run: executedRevision }, closed)
export type ReadingAnchor = Static<typeof readingAnchor>
const scopeSchema = T.Object({
  userId: id, spaceId: id, draftId: id,
  generation: T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
}, closed)
const position = T.Integer({ minimum: 2, maximum: limits.maxRows + 1 })
const positions = T.Array(position, { maxItems: limits.maxRows })
const digest = T.String({ pattern: '^[0-9a-f]{64}$' })
const operation = { clientOperationId: id, localKeyHash: digest }
const snapshotSchema = T.Object({
  version: T.Literal(1), scope: scopeSchema, checksum: digest,
  batchId: T.Union([id, T.Null()]), rowKind: T.Union([rowKind, T.Null()]),
  rows: T.Array(T.Object({ rowNumber: position, rowId: id }, closed), { maxItems: limits.maxRows }),
  committedRowNumbers: positions,
  retired: T.Array(T.Object(operation, closed)),
  pending: T.Union([T.Null(), T.Object({
    ...operation, requestHash: digest, selectedRowNumbers: positions, rejected: T.Boolean(),
  }, closed)]),
}, closed)

export type BatchIdentityScope = Readonly<Static<typeof scopeSchema>>
export type BatchIdentitySnapshot = Static<typeof snapshotSchema>
type State = Omit<BatchIdentitySnapshot, 'checksum'>
export type BatchIdentityTicket = Readonly<{
  localBatchId: string
  localOperationId: string
  batchId: string
  clientOperationId: string
  rowKind: RowKind
  readingRun?: Readonly<ReadingAnchor['run']>
  rows: readonly Readonly<{ rowNumber: number, rowId: string }>[]
  selectedRowIds: readonly string[]
}>

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('INVALID_BATCH_IDENTITY')
}

const encoder = new TextEncoder()
const encode = (value: unknown) => encoder.encode(JSON.stringify(value))
const hash = (value: unknown) => sha256Bytes(encode(value))

// Read only dense JSON data properties. Canonical ordering also survives a host
// store that reorders object keys. Never invoke a caller's getter or toJSON.
function data(value: unknown, depth = 0): unknown {
  requireValid(depth <= 6)
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isSafeInteger(value)) return value
  requireValid(value && typeof value === 'object')
  const read = (key: string | number) => {
    const field = Object.getOwnPropertyDescriptor(value, key)
    requireValid(field?.enumerable && 'value' in field)
    return data(field.value, depth + 1)
  }
  const keys = Object.keys(value)
  if (Array.isArray(value)) {
    requireValid(Reflect.ownKeys(value).length === value.length + 1)
    return Array.from({ length: value.length }, (_, i) => read(i))
  }
  const proto = Object.getPrototypeOf(value)
  requireValid((proto === Object.prototype || proto === null) && Reflect.ownKeys(value).length === keys.length)
  return Object.fromEntries(keys.sort().map(key => [key, read(key)]))
}

function ordered(numbers: readonly number[], count: number) {
  let last = 1
  for (const n of numbers) {
    requireValid(Number.isInteger(n) && n > last && n <= count + 1)
    last = n
  }
}

function usedIds(state: State) {
  const ids = new Set<string>()
  function reserve(key: string) {
    requireValid(Check(id, key) && !ids.has(key))
    ids.add(key)
    return key
  }
  if (state.batchId !== null) reserve(state.batchId)
  for (const row of state.rows) reserve(row.rowId)
  for (const op of state.retired) reserve(op.clientOperationId)
  if (state.pending) reserve(state.pending.clientOperationId)
  return reserve
}

function restore(scope: BatchIdentityScope, snapshot: unknown): State {
  if (snapshot === undefined) return {
    version: 1, scope, batchId: null, rowKind: null, rows: [], committedRowNumbers: [], retired: [], pending: null,
  }
  const saved = data(snapshot)
  requireValid(Check(snapshotSchema, saved))
  const { checksum, ...state } = saved
  // Corruption check only. Ownership and freshness of the store belong to the host.
  requireValid(hash(state) === checksum && hash(saved.scope) === hash(scope))
  const { rows, committedRowNumbers: done, pending, retired } = state
  requireValid((rows.length === 0) === (state.batchId === null) && (rows.length === 0) === (state.rowKind === null))
  requireValid(rows.every((r, i) => r.rowNumber === i + 2))
  requireValid((rows.length > 0) === (pending !== null || done.length > 0))
  requireValid(done.length === 0 || retired.length > 0)
  requireValid(!retired.length || rows.length > 0)
  usedIds(state)
  const keys = retired.map(op => op.localKeyHash)
  if (pending) keys.push(pending.localKeyHash)
  requireValid(new Set(keys).size === keys.length)
  ordered(done, rows.length)
  if (pending) {
    const committed = new Set(done)
    ordered(pending.selectedRowNumbers, rows.length)
    requireValid(pending.selectedRowNumbers.length && !pending.selectedRowNumbers.some(n => committed.has(n)))
  }
  return state
}

const cellText = T.String({ maxLength: 2 * limits.maxCellCodePoints })
const cell = T.Object({
  row: position, column: T.Integer({ minimum: 1, maximum: limits.maxColumns }),
  header: T.String({ minLength: 1 }), isException: T.Boolean(), raw: cellText, text: cellText,
  action: T.Union([T.Literal('set'), T.Literal('keep'), T.Literal('clear')]),
  value: T.Union([cellText, T.Null()]),
}, closed)
const count = T.Integer({ minimum: 0, maximum: limits.maxRows })
const request = T.Object({
  batchId: T.String(), clientOperationId: T.String(), rowKind, selectedRowNumbers: positions,
  rows: T.Array(T.Object({
    rowNumber: position, cells: T.Array(cell, { minItems: 1, maxItems: limits.maxColumns }),
  }, closed), { minItems: 1, maxItems: limits.maxRows }),
  expectedCounts: T.Object({
    totalDataRows: count, validRows: count, invalidRows: count, selectedValidRows: count,
    skippedInvalidRows: count, addedRuns: count, addedSamples: count, addedReadings: count,
  }, closed),
  explicitClears: T.Array(T.Object({ row: position, column: T.Integer({ minimum: 1 }) }, closed)),
  confirmExecutionRowNumbers: T.Optional(positions),
}, closed)

function localToken(value: string, prefix: string) {
  const token = value.slice(prefix.length)
  return value.startsWith(prefix) && (Check(id, token) || /^[0-9a-z]{1,12}-[1-9][0-9]{0,15}$/.test(token))
}

function checkedRequest(input: BatchCommitPayload, appendReadings: boolean) {
  const p = data(input)
  requireValid(Check(request, p) && localToken(p.batchId, 'batch-') && localToken(p.clientOperationId, 'op-'))
  const { expectedCounts: c, selectedRowNumbers: selected, rows, rowKind: kind, confirmExecutionRowNumbers: exec } = p
  const n = selected.length
  ordered(selected, c.totalDataRows)
  requireValid(n === rows.length && n === c.selectedValidRows && n <= c.validRows)
  requireValid(c.validRows + c.invalidRows === c.totalDataRows && c.invalidRows === c.skippedInvalidRows)
  requireValid(!appendReadings || kind === 'reading')
  requireValid(c.addedRuns === (kind === 'run' ? n : kind === 'reading' && !appendReadings ? 1 : 0))
  requireValid(c.addedSamples === (kind === 'sample' ? n : 0) && c.addedReadings === (kind === 'reading' ? n : 0))
  requireValid(!exec || (exec.length === n && exec.every((r, i) => r === selected[i])))
  const headers = rows[0]!.cells.map(item => item.header)
  // Invalid rows may be short. Only valid rows and the header have guaranteed width.
  requireValid(new Set(headers).size === headers.length && headers.length * (c.validRows + 1) <= limits.maxTotalCells)
  requireValid(headers.every(name => !detectForbiddenTextReason(name) && normalizeHeaderKey(name) === name))
  let clears = 0
  for (const [i, row] of rows.entries()) {
    requireValid(row.rowNumber === selected[i] && row.cells.length === headers.length)
    for (const [j, item] of row.cells.entries()) {
      requireValid(item.row === row.rowNumber && item.column === j + 1 && item.header === headers[j])
      requireValid(!detectForbiddenTextReason(item.raw) && !detectForbiddenTextReason(item.text))
      requireValid(item.value === (item.action === 'set' ? item.text : null))
      requireValid(item.action === 'clear' || (item.action === 'keep') === (item.text.trim() === ''))
      if (item.action === 'clear') {
        const coord = p.explicitClears[clears++]
        requireValid(coord?.row === item.row && coord.column === item.column)
      }
    }
  }
  requireValid(clears === p.explicitClears.length)
  return p
}

// Headers are identical across selected rows. Hash them once, then stream the
// ordered cell data so a repeated large header cannot inflate the fingerprint.
function fingerprint(key: string, { rows, ...metadata }: BatchCommitPayload, anchor?: ReadingAnchor) {
  const headers = rows[0]!.cells.map(c => c.header)
  const h = new Sha256Hasher().update(encode([key, metadata, headers]))
  if (anchor) h.update(encode(anchor))
  for (const { cells } of rows) {
    h.update(encode(cells.map(c => [c.action, c.value, c.isException, c.raw, c.text])))
  }
  return h.digestHex()
}

/**
 * Own one live instance per authenticated draft. Keep draftId stable only while
 * logical row positions are stable. Persist snapshot() before dispatch and after
 * settlement. Close before replacing the owner, generation or instance.
 */
export function createBatchIdentity(
  owner: BatchIdentityScope,
  { uuid = () => crypto.randomUUID(), snapshot }: { uuid?: () => string, snapshot?: unknown } = {},
) {
  const scope = data(owner)
  requireValid(Check(scopeSchema, scope) && typeof uuid === 'function')
  const { draftId } = scope
  let state = restore(scope, snapshot)
  let live: BatchIdentityTicket | null = null
  let active = true
  let busy = false

  function prepare(input: BatchCommitPayload, continuation?: ReadingAnchor): BatchIdentityTicket {
    requireValid(active && !busy)
    busy = true
    try {
      // The host supplies this only after verifying the first receipt. The
      // service must still check the batch and revision under its write lock.
      const anchor = continuation === undefined ? undefined : data(continuation)
      requireValid(anchor === undefined || (Check(readingAnchor, anchor) && anchor.batchId === state.batchId &&
        state.rowKind === 'reading' && state.committedRowNumbers.length > 0))
      const p = checkedRequest(input, anchor !== undefined)
      const { pending, committedRowNumbers: done } = state
      const localKeyHash = hash([draftId, p.clientOperationId])
      const same = pending?.localKeyHash === localKeyHash
      requireValid(!pending || pending.rejected || same)
      requireValid(!state.retired.some(op => op.localKeyHash === localKeyHash))
      const committed = new Set(done)
      requireValid(!done.length || state.rowKind === p.rowKind)
      requireValid(done.every(n => n <= p.expectedCounts.totalDataRows + 1))
      requireValid(done.length + p.selectedRowNumbers.length <= p.expectedCounts.validRows)
      requireValid(!p.selectedRowNumbers.some(n => committed.has(n)))
      const reserve = usedIds(state)
      const clientOperationId = same ? pending.clientOperationId : reserve(uuid())
      const requestHash = fingerprint(clientOperationId, p, anchor)
      if (same) {
        requireValid(pending.requestHash === requestHash && state.rowKind === p.rowKind)
        requireValid(state.rows.length >= p.expectedCounts.totalDataRows)
        requireValid(pending.selectedRowNumbers.length === p.selectedRowNumbers.length &&
          pending.selectedRowNumbers.every((n, i) => p.selectedRowNumbers[i] === n))
        if (live && active) return live
      }
      const batchId = state.batchId ?? reserve(uuid())
      const rows = [...state.rows]
      while (rows.length < p.expectedCounts.totalDataRows) {
        rows.push({ rowNumber: rows.length + 2, rowId: reserve(uuid()) })
      }
      requireValid(active)

      const selected = Object.freeze(p.selectedRowNumbers.map(n => Object.freeze({ ...rows[n - 2]! })))
      const ticket = Object.freeze({
        localBatchId: p.batchId, localOperationId: p.clientOperationId, rowKind: p.rowKind,
        ...(anchor ? { readingRun: Object.freeze(anchor.run) } : {}),
        batchId, clientOperationId, rows: selected, selectedRowIds: Object.freeze(selected.map(r => r.rowId)),
      })
      const retired = pending && !same ? retire(state.retired, pending) : state.retired
      state = {
        ...state, rows, batchId, rowKind: p.rowKind, retired,
        pending: { localKeyHash, requestHash, clientOperationId, selectedRowNumbers: p.selectedRowNumbers, rejected: false },
      }
      live = ticket
      return ticket
    } finally { busy = false }
  }

  return {
    prepare,
    snapshot(): BatchIdentitySnapshot {
      requireValid(active && !busy)
      const copy = data(state) as State
      return { ...copy, checksum: hash(copy) }
    },
    // The host has already verified the real receipt including operation, batch,
    // revision and counts. Consume only the complete set for this dispatch.
    confirm(ticket: BatchIdentityTicket, committedRowIds: readonly string[]): boolean {
      if (!active || busy || !live || live !== ticket || !state.pending) return false
      busy = true
      try {
        const ids = data(committedRowIds)
        if (!Array.isArray(ids) || ids.length !== ticket.rows.length) return false
        const actual = new Set(ids)
        if (!active || !ticket.selectedRowIds.every(key => actual.has(key))) return false
        const done = [...state.committedRowNumbers, ...state.pending.selectedRowNumbers].sort((a, b) => a - b)
        state = { ...state, committedRowNumbers: done, retired: retire(state.retired, state.pending), pending: null }
        live = null
        return true
      } catch { return false } finally { busy = false }
    },
    // Only for a definitive no-write. On uncertainty, leave the frozen request pending.
    reject(ticket: BatchIdentityTicket): boolean {
      if (!active || busy || !live || live !== ticket || !state.pending) return false
      state.pending.rejected = true
      live = null
      return true
    },
    close() { active = false; live = null },
  }
}

function retire(previous: State['retired'], { clientOperationId, localKeyHash }: NonNullable<State['pending']>) {
  return [...previous, { clientOperationId, localKeyHash }]
}
