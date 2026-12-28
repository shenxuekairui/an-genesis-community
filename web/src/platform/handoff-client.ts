import { Check } from '@sinclair/typebox/value'
import { handoffHistory, handoffResult, handoffTarget, type HandoffResult } from '../../../contracts/handoff-export.ts'
import type { WorkflowReceipt } from '../../../contracts/workflows.ts'
import { sha256Blob } from '../features/intake-files/sha256.ts'
import { handoffRequests } from './handoff-requests.ts'
import { SessionRequestError } from './request-error.ts'

type Transport = (path: string, options: {
  method: 'GET' | 'POST', body?: object, signal: AbortSignal, operationId?: string,
}, transfer: {
  status: 200 | 201, handoffOperation?: (value: string | null) => void, originalBytes?: number, handoffName?: string,
}) => Promise<unknown>
const maxBytes = 64 * 1024 * 1024
function unexpected(): never { throw new SessionRequestError('INVALID_RESPONSE') }

function validReceipt(item: HandoffResult) {
  const date = new Date(item.generatedAt)
  return item.bytes <= maxBytes && Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 19) === item.generatedAt.slice(0, 19)
}

export function handoffClient(send: Transport, guard: () => void) {
  function active(signal: AbortSignal) {
    signal.throwIfAborted()
    guard()
  }
  return {
    ...handoffRequests(send, guard),
    async history(target: WorkflowReceipt, signal: AbortSignal) {
      active(signal)
      if (!Check(handoffTarget, target)) throw new SessionRequestError('INVALID_INPUT')
      const data = await send('/handoffs/history', { method: 'POST', signal, body: { ...target } }, { status: 200 })
      active(signal)
      if (!Check(handoffHistory, data) || new Set(data.items.map(row => row.snapshotId)).size !== data.items.length ||
          !data.items.every(validReceipt)) unexpected()
      for (const item of data.items) Object.freeze(item)
      return data
    },
    async download(result: HandoffResult, signal: AbortSignal) {
      active(signal)
      if (!Check(handoffResult, result) || !validReceipt(result)) throw new SessionRequestError('INVALID_INPUT')
      const { snapshotId, bytes, sha256 } = result
      const name = 'an-genesis-' + snapshotId + '.zip'
      const blob = await send('/handoffs/' + snapshotId + '/download', { method: 'GET', signal },
        { status: 200, originalBytes: bytes, handoffName: name })
      active(signal)
      if (!(blob instanceof Blob) || blob.type !== 'application/zip' || blob.size !== bytes) unexpected()
      const hash = await sha256Blob(blob, { signal })
      active(signal)
      if (hash.bytesRead !== bytes || hash.sha256 !== sha256) unexpected()
      const url = URL.createObjectURL(blob)
      try {
        const link = document.createElement('a')
        link.download = name
        link.href = url
        link.click()
      } finally { setTimeout(() => URL.revokeObjectURL(url), 1000) }
    },
  }
}
