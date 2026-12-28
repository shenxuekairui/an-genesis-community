import { Type as T, type TSchema, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { moveFolderRecord as move } from '../../../contracts/catalog-query.ts'
import { folder, folderCommand } from '../../../contracts/catalog.ts'
import { id } from '../../../contracts/identity.ts'
import {
  createRecord, patchRecord, recordCommand, recordReceipt, restore, undo, type RecordReceipt,
} from '../../../contracts/records.ts'
import type { CatalogWorkspacePort } from '../features/catalog/index.ts'

type Send = (path: string, options: {
  method: 'POST' | 'PATCH', body: unknown, operationId: string, signal?: AbortSignal | undefined,
}, status: number) => Promise<unknown>
type Writes = Pick<CatalogWorkspacePort, 'mutateFolder' | 'moveRecordBetweenFolders' | 'patchRecord' |
  'createRecord' | 'executeRecordCommand' | 'undoRevision' | 'restoreRevision'>

const closed = { additionalProperties: false }
const version = T.Integer({ minimum: 1, maximum: 2147483647 })
const moved = T.Object({ recordId: id, fromFolder: folder, toFolder: folder, moved: T.Literal(true) }, closed)
const receipts = T.Object({ items: T.Array(recordReceipt, { minItems: 1 }) }, closed)
const undone = T.Object({
  ...receipts.properties,
  targets: T.Array(T.Object({ id, baseVersion: version }, closed), { minItems: 1 }),
  references: T.Array(id), later: T.Array(id), blocked: T.Null(),
  preview: undo.properties.preview, compensationRequired: T.Boolean(),
}, closed)

function invalid(): never { throw new Error('INVALID_INPUT') }
function unexpected(): never {
  throw Object.assign(new Error('INVALID_RESPONSE'), { code: 'INVALID_RECEIPT' })
}

// Snapshot before any await. Object key order is irrelevant in K3 JSONB,
// whereas the order of targets, source references and split parts matters.
function copy(value: unknown): unknown {
  if (typeof value === 'string') return /[\0\ud800-\udfff]/u.test(value) ? invalid() : value
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : invalid()
  if (value === null || typeof value === 'boolean') return value
  if (typeof value !== 'object' || Object.getOwnPropertySymbols(value).length) return invalid()
  const fields = Object.getOwnPropertyDescriptors(value)
  function field(key: string) {
    const d = fields[key]
    return d?.enumerable && 'value' in d ? copy(d.value) : invalid()
  }
  if (Array.isArray(value)) {
    if (Object.keys(fields).length !== value.length + 1) invalid()
    return Array.from({ length: value.length }, (_, index) => field(String(index)))
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) invalid()
  return Object.fromEntries(Object.keys(fields).sort().map(key => [key, field(key)]))
}

// The HTTP schema counts Unicode code points in the two length-limited fields.
function checked<S extends TSchema>(schema: S, value: unknown, fail: () => never): Static<S> {
  try {
    const item = copy(value) as Record<string, unknown>
    const shape = (entry: Record<string, unknown>) => {
      const out = { ...entry }
      for (const key of ['reason', 'label']) {
        const field = out[key]
        if (typeof field === 'string') out[key] = field.replace(/[\u{10000}-\u{10ffff}]/gu, '\ufffd')
      }
      return out
    }
    const test = shape(item)
    for (const key of ['fromFolder', 'toFolder']) {
      const value = test[key]
      if (value && typeof value === 'object' && !Array.isArray(value)) test[key] = shape(value as Record<string, unknown>)
    }
    if (Check(schema, test)) return item as Static<S>
  } catch { /* do not forward data or property names */ }
  return fail()
}

function batch(items: RecordReceipt[], targets: { id: string, baseVersion: number }[], created = 0) {
  const expected = new Map(targets.map(t => [t.id, t.baseVersion + 1]))
  if (items.length !== targets.length + created || expected.size !== targets.length ||
    new Set(items.map(r => r.recordId)).size !== items.length ||
    new Set(items.map(r => r.revisionId)).size !== items.length) unexpected()
  for (const row of items) {
    if (row.version !== (expected.get(row.recordId) ?? 1)) unexpected()
    expected.delete(row.recordId)
  }
  if (expected.size) unexpected()
  return { items }
}

// One instance per bound login. Only fingerprints and random operation IDs
// survive an uncertain result. A confirmed submission ends that intent.
export function catalogWrites(send: Send, guard: () => void): Writes {
  const pending = new Map<string, string>()
  const running = new Set<string>()

  async function write<R>(path: string, body: object, signal: AbortSignal | undefined,
    validate: (result: unknown) => R, status = 200, method: 'POST' | 'PATCH' = 'POST'): Promise<R> {
    guard()
    signal?.throwIfAborted()
    const serialized = JSON.stringify([method, path, body])
    if (running.has(serialized)) throw new Error('TEMPORARY_FAILURE')
    running.add(serialized)
    try {
      const bytes = new TextEncoder().encode(serialized)
      const digest = await crypto.subtle.digest('SHA-256', bytes)
      const key = Array.from(new Uint8Array(digest)).join('.')
      guard()
      signal?.throwIfAborted()
      const operationId = pending.get(key) ?? crypto.randomUUID()
      pending.set(key, operationId)
      let raw: unknown
      try {
        raw = await send(path, { method, body, operationId, signal }, status)
      } finally {
        // Late conflicts can include text from the previous login.
        guard()
        signal?.throwIfAborted()
      }
      const result = validate(raw)
      pending.delete(key)
      return result
    } finally {
      running.delete(serialized)
    }
  }

  return {
    async mutateFolder(command, signal) {
      const input = checked(folderCommand, command, invalid)
      if (input.action === 'create' ? !input.label.trim() :
        input.baseVersion >= 2147483647 || (!input.recordIds.length && input.action !== 'remove')) invalid()
      return write('/folders', input, signal, raw => {
        const result = checked(folder, raw, unexpected)
        if (input.action === 'create') {
          if (result.removed || result.version !== 1 || result.kind !== input.kind ||
            result.label !== input.label || result.recordIds.length) unexpected()
        } else if (result.id !== input.id || result.version !== input.baseVersion + 1 ||
          result.removed !== (input.action === 'remove') || (result.removed && result.recordIds.length) ||
          input.recordIds.some(r => result.recordIds.includes(r) !== (input.action === 'link'))) unexpected()
        return result
      })
    },

    async moveRecordBetweenFolders(command, signal) {
      const input = checked(move, command, invalid)
      if (input.fromFolderId === input.toFolderId) invalid()
      return write('/folders/move', input, signal, raw => {
        const { fromFolder, toFolder, recordId } = checked(moved, raw, unexpected)
        if (input.recordId !== recordId || fromFolder.id !== input.fromFolderId || toFolder.id !== input.toFolderId ||
          fromFolder.version !== input.fromBaseVersion + 1 || toFolder.version !== input.toBaseVersion + 1 ||
          fromFolder.removed || toFolder.removed || fromFolder.recordIds.includes(recordId) ||
          !toFolder.recordIds.includes(recordId)) unexpected()
        return { fromFolder, toFolder }
      })
    },

    async createRecord(command, signal) {
      const input = checked(createRecord, command, invalid)
      return write('/records', input, signal, raw => {
        const item = checked(recordReceipt, raw, unexpected)
        return item.version === 1 ? item : unexpected()
      }, 201)
    },

    async patchRecord(recordId, command, signal) {
      if (!Check(id, recordId)) invalid()
      const input = checked(patchRecord, command, invalid)
      return write('/records/' + recordId, input, signal, raw => {
        const item = checked(recordReceipt, raw, unexpected)
        return item.recordId === recordId && item.version === input.baseVersion + 1 ? item : unexpected()
      }, 200, 'PATCH')
    },

    async executeRecordCommand(command, signal) {
      const input = checked(recordCommand, command, invalid)
      if (new Set(input.targets.map(t => t.id)).size !== input.targets.length ||
        (input.action === 'split' ? input.targets.length !== 1 || !input.parts?.length : input.parts !== undefined) ||
        (input.action === 'merge' && (input.targets.length < 2 || !input.reason?.trim())) ||
        Boolean(input.sourceRefs?.length) !== (input.action === 'reference')) invalid()
      return write('/record-commands', input, signal, raw => {
        const result = checked(receipts, raw, unexpected)
        return batch(result.items, input.targets, input.parts?.length ?? 0)
      })
    },

    async undoRevision(revisionId, command, signal) {
      if (!Check(id, revisionId)) invalid()
      const input = checked(undo, command, invalid)
      if (!input.reason.trim()) invalid()
      return write('/revisions/' + revisionId + '/undo', input, signal, raw => {
        const result = checked(undone, raw, unexpected)
        if (result.preview !== input.preview || (result.compensationRequired && !input.confirmCompensation) ||
          !result.targets.some(row => row.baseVersion === input.baseVersion) ||
          result.items.some(r => r.revisionId === revisionId)) unexpected()
        return batch(result.items, result.targets)
      })
    },

    async restoreRevision(revisionId, command, signal) {
      if (!Check(id, revisionId)) invalid()
      const input = checked(restore, command, invalid)
      if (!input.reason.trim()) invalid()
      return write('/revisions/' + revisionId + '/restore', input, signal, raw => {
        const item = checked(recordReceipt, raw, unexpected)
        return item.version === input.baseVersion + 1 && item.revisionId !== revisionId ? item : unexpected()
      })
    },
  }
}
