import {
  isBatchPreview, isBatchPreviewRequest, isBatchReceipt, isNewBatchWrite,
  type BatchPreview, type BatchPreviewRequest, type BatchReceipt, type NewBatchWrite,
} from '../../../contracts/batches.ts'
import { matchesImpact, undoneBatch, type UndoBatch, type UndoSelection, type UndoImpact } from '../../../contracts/batch-undo.ts'
import { Check, Equal } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import { SessionRequestError } from './request-error.ts'

type Transport = (path: string, request: {
  method: 'POST', body: BatchPreviewRequest, signal: AbortSignal,
}, status: 200) => Promise<unknown>

const maxBytes = 64 * 1024
const encoder = new TextEncoder()

// Copy only dense JSON data properties. Neither validation nor serialization
// may invoke accessors, iterators or toJSON on the original object.
function snapshot(input: unknown, budget = Infinity, maxDepth = 4): unknown {
  function copy(value: unknown, depth: number): unknown {
    // A lower bound prevents expanding repeated large values before encoding.
    budget -= typeof value === 'string' ? value.length + 2 : 1
    if (budget < 0) throw new TypeError()
    if (typeof value === 'string' || typeof value === 'boolean' || Number.isSafeInteger(value)) return value
    // The deepest object is rows[i].changes.reading or .sample.
    if (!value || typeof value !== 'object' || depth > maxDepth) throw new TypeError()
    const read = (key: string | number) => {
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (!field?.enumerable || !('value' in field)) throw new TypeError()
      return copy(field.value, depth + 1)
    }
    const proto = Object.getPrototypeOf(value)
    const keys = Reflect.ownKeys(value)
    if (Array.isArray(value)) {
      const length = keys.length - 1
      if (proto !== Array.prototype || Object.getOwnPropertyDescriptor(value, 'length')?.value !== length) {
        throw new TypeError()
      }
      return Array.from({ length }, (_, index) => read(index))
    }
    if (proto !== Object.prototype && proto !== null) throw new TypeError()
    return Object.fromEntries(keys.map(key => {
      if (typeof key !== 'string') throw new TypeError()
      return [key, read(key)]
    }))
  }
  try { return copy(input, 0) } catch { return undefined }
}

export function batchPreviewClient(
  transport: Transport, guard: () => void, lifetime: AbortSignal, error: (code: string) => Error,
) {
  return {
    async preview(input: BatchPreviewRequest, signal?: AbortSignal): Promise<BatchPreview> {
      const combined = signal ? AbortSignal.any([lifetime, signal]) : lifetime
      function active() {
        guard()
        combined.throwIfAborted()
      }

      active()
      try {
        const request = snapshot(input, maxBytes)
        if (!isBatchPreviewRequest(request) || encoder.encode(JSON.stringify(request)).byteLength > maxBytes) {
          throw error('INVALID_INPUT')
        }
        // Keep the ordered request private even if the transport mutates its body.
        const body = structuredClone(request)
        active()
        const result = await transport('/batches/preview', { method: 'POST', body, signal: combined }, 200)
        active()
        const preview = snapshot(result)
        if (!isBatchPreview(preview, request)) throw error('INVALID_RESPONSE')
        return preview
      } finally {
        active()
      }
    },
  }
}

type Submit = (path: string, options: {
  method: 'POST', body: NewBatchWrite, operationId: string, signal: AbortSignal,
}, status: 201) => Promise<unknown>

// Only the workspace can submit. A preview client on its own retains no write capability.
export function batchSubmitClient(send: Submit, guard: () => void, lifetime: AbortSignal) {
  return async (input: NewBatchWrite, operationId: string, signal?: AbortSignal): Promise<BatchReceipt> => {
    const combined = signal ? AbortSignal.any([lifetime, signal]) : lifetime
    function active() {
      guard()
      combined.throwIfAborted()
    }
    active()
    // The write wraps the preview and adds explicit execution consent.
    const copy = snapshot(input, maxBytes, 5)
    if (!isNewBatchWrite(copy) || !Check(id, operationId) || operationId === copy.request.batchId ||
        operationId === copy.request.afterOperationId || copy.request.sourceRowIds?.includes(operationId) ||
        copy.request.rows.some(row => row.rowId === operationId)) {
      throw new SessionRequestError('INVALID_INPUT', 400, false, undefined, 0, false)
    }
    if (encoder.encode(JSON.stringify(copy)).byteLength > maxBytes) {
      throw new SessionRequestError('FILE_TOO_LARGE', 413, false, undefined, 0, false)
    }
    active()
    try {
      const result = await send('/batches', {
        method: 'POST', body: structuredClone(copy), operationId, signal: combined,
      }, 201)
      active()
      const receipt = snapshot(result)
      if (!isBatchReceipt(receipt, copy)) throw new SessionRequestError('INVALID_RESPONSE')
      return receipt
    } finally {
      active()
    }
  }
}

type Inspect = (path: string, options: {
  method: 'POST', body: UndoSelection, signal: AbortSignal,
}, status: 200) => Promise<unknown>

export function batchImpactClient(send: Inspect, guard: () => void, lifetime: AbortSignal) {
  return async (receipt: BatchReceipt, operation: string, ordinal: number, signal: AbortSignal): Promise<UndoImpact> => {
    const combined = AbortSignal.any([lifetime, signal])
    const active = () => { guard(); combined.throwIfAborted() }
    active()
    const seen = structuredClone(receipt)
    if (!Check(id, operation) || !Check(id, seen.batchId) || operation === seen.batchId) {
      throw new SessionRequestError('INVALID_INPUT')
    }
    try {
      const response = await send('/batches/undo-preview', { method: 'POST',
        body: { batchId: seen.batchId, operationId: operation }, signal: combined }, 200)
      active()
      const result = snapshot(response)
      if (!matchesImpact(result, seen, operation, ordinal)) throw new SessionRequestError('INVALID_RESPONSE')
      return result
    } finally {
      active()
    }
  }
}

type Reverse = (path: string, options: {
  method: 'POST', body: UndoBatch, operationId: string, signal: AbortSignal,
}, status: 201) => Promise<unknown>

export function batchUndoClient(send: Reverse, guard: () => void, lifetime: AbortSignal) {
  return async (impact: UndoImpact, key: string, signal: AbortSignal) => {
    const combined = AbortSignal.any([lifetime, signal])
    const active = () => { guard(); combined.throwIfAborted() }
    active()
    const seen = structuredClone(impact)
    if (!Check(id, key) || key === seen.operationId || key === seen.batchId || seen.blockers.length) {
      throw new SessionRequestError('INVALID_INPUT', 400, false, undefined, 0, false)
    }
    try {
      const body = { batchId: seen.batchId, operationId: seen.operationId, confirmed: true } as const
      const reply = await send('/batches/undo', { method: 'POST', body, signal: combined, operationId: key }, 201)
      active()
      const receipt = snapshot(reply)
      if (!Check(undoneBatch, receipt) || !Equal(receipt, { ...seen, undoOperationId: key })) {
        throw new SessionRequestError('INVALID_RESPONSE')
      }
      return receipt
    } finally {
      active()
    }
  }
}
