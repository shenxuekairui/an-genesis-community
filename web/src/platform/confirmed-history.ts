import { Check, Equal } from '@sinclair/typebox/value'
import { confirmedHistoryRequest, matchesConfirmedHistory } from '../../../contracts/device-history.ts'
import { status, type DeliveryStatus } from './delivery-history.ts'
import { getConfirmedHistory } from './manual-delivery.ts'
import type { openDeviceDrafts } from './device-drafts.ts'

export async function readConfirmedHistory(store: Awaited<ReturnType<typeof openDeviceDrafts>>,
  row: DeliveryStatus, signal: AbortSignal) {
  signal.throwIfAborted()
  const generation = store.generation
  const request = { generation, operationId: row.operationId }
  if (!Check(status, row) || row.state !== 'confirmed' || !row.recordId ||
      !Check(confirmedHistoryRequest, request)) throw new Error('INVALID_INPUT')
  const selected = { ...row, recordId: row.recordId }
  const checkLive = () => {
    signal.throwIfAborted()
    if (generation !== store.generation) throw new Error('STALE_SESSION')
    if (!Equal(row, selected)) throw new Error('INVALID_RESPONSE')
  }
  let data: unknown
  try {
    data = await getConfirmedHistory(request)
  } catch (error) {
    checkLive()
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    const message = error instanceof Error ? error.message : error
    for (const allowed of ['SESSION_EXPIRED', 'STALE_SESSION', 'RECORD_UNAVAILABLE', 'INVALID_RESPONSE']) {
      if (code === allowed || message === allowed) throw new Error(allowed)
    }
    throw new Error('HISTORY_UNAVAILABLE')
  }
  checkLive()
  if (!matchesConfirmedHistory(selected, data)) throw new Error('INVALID_RESPONSE')
  return data.history.items.map(item => item.snapshot)
}
