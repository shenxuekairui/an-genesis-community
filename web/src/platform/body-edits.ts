import { Check, Equal } from '@sinclair/typebox/value'
import { bodyEditRequest, bodyEditStatus, bodyEditReceipt } from '../../../contracts/device-body-edit.ts'
import { confirmedHistoryRequest } from '../../../contracts/device-history.ts'
import { status, type DeliveryStatus } from './delivery-history.ts'
import type { openDeviceDrafts } from './device-drafts.ts'
import { getBodyEdit, submitBodyEdit } from './manual-delivery.ts'

export type { BodyChange } from '../../../contracts/device-body-edit.ts'
type Store = Awaited<ReturnType<typeof openDeviceDrafts>>

async function invoke(store: Store, row: DeliveryStatus, signal: AbortSignal,
  call: (target: { generation: string, operationId: string }) => Promise<unknown>) {
  signal.throwIfAborted()
  const target = { generation: store.generation, operationId: row.operationId }
  if (!Check(status, row) || row.state !== 'confirmed' || !row.recordId ||
      !Check(confirmedHistoryRequest, target)) throw new Error('INVALID_INPUT')
  const selected = { ...row }
  let data: unknown
  try {
    data = await call(target)
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    const message = error instanceof Error ? error.message : error
    for (const allowed of ['SESSION_EXPIRED', 'STALE_SESSION', 'VERSION_CONFLICT', 'EDIT_PENDING',
      'STORAGE_FULL', 'COMMAND_TOO_LARGE', 'INVALID_INPUT']) {
      if (message === allowed || code === allowed) throw new Error(allowed)
    }
    throw new Error('EDIT_UNAVAILABLE')
  } finally {
    signal.throwIfAborted()
    if (target.generation !== store.generation) throw new Error('STALE_SESSION')
    if (!Equal(row, selected)) throw new Error('INVALID_RESPONSE')
  }
  return data
}

export async function currentBodyEdit(store: Store, row: DeliveryStatus, signal: AbortSignal) {
  const data = await invoke(store, row, signal, getBodyEdit)
  if (!Check(bodyEditStatus, data) || data.operationId !== row.operationId || data.recordId !== row.recordId) {
    throw new Error('INVALID_RESPONSE')
  }
  return data.change
}

export async function sendBodyEdit(store: Store, row: DeliveryStatus, baseVersion: number,
  baseRevisionId: string, body: string, signal: AbortSignal) {
  const data = await invoke(store, row, signal, target => {
    const command = { ...target, baseVersion, baseRevisionId, body }
    if (!Check(bodyEditRequest, command) || body.includes('\0') || /[\uD800-\uDFFF]/u.test(body)) {
      throw new Error('INVALID_INPUT')
    }
    return submitBodyEdit(command)
  })
  if (!Check(bodyEditReceipt, data) || data.operationId !== row.operationId || data.recordId !== row.recordId ||
      data.version !== baseVersion + 1 || data.revisionId === baseRevisionId) throw new Error('INVALID_RESPONSE')
  return { version: data.version, revisionId: data.revisionId }
}
