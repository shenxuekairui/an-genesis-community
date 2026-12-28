import { Capacitor, registerPlugin } from '@capacitor/core'
import { Type as T } from '@sinclair/typebox'
import { Check, Equal } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import type { ConfirmedHistoryRequest } from '../../../contracts/device-history.ts'
import type { BodyEditRequest } from '../../../contracts/device-body-edit.ts'
import { matches } from './draft-validation.ts'
import type { openDeviceDrafts } from './device-drafts.ts'
import { openLatestDraft } from './mobile-pending.ts'
import { deliveryCall } from './delivery-grant.ts'

type Store = Awaited<ReturnType<typeof openDeviceDrafts>>
type Request = { draftId: string, operationId: string, version: number, generation: string, consent: boolean }
const device = registerPlugin<{
  deliver(request: Request): Promise<unknown>
  enqueue(request: Request): Promise<unknown>
  outstanding(request: { generation: string, draftId: string }): Promise<unknown>
  history(request: { generation: string, before: string | null }): Promise<unknown>
  searchCatalog(request: { generation: string, query: string, mode: 'literal' | 'smart', cursor?: string }): Promise<unknown>
  catalogHistory(request: { generation: string, recordId: string } & (
    { version: number, latest?: never } | { latest: true, version?: never }
  )): Promise<unknown>
  confirmedHistory(request: ConfirmedHistoryRequest): Promise<unknown>
  currentBodyEdit(request: ConfirmedHistoryRequest): Promise<unknown>
  sendBodyEdit(request: BodyEditRequest): Promise<unknown>
}>('DeviceDelivery')
const prior = T.Object({ draftId: id, operationId: T.Union([id, T.Null()]) }, { additionalProperties: false })
const queued = T.Object({
  draftId: id, operationId: id, version: T.Integer({ minimum: 1 }), state: T.Literal('queued'),
}, { additionalProperties: false })
const receipt = T.Object({
  draftId: id, operationId: id, version: T.Integer({ minimum: 1 }), recordId: id, revisionId: id,
}, { additionalProperties: false })

export const getHistoryPage = (generation: string, before: string | null) =>
  deliveryCall(generation, () => device.history({ generation, before }))
export const searchCatalog = (request: Parameters<typeof device.searchCatalog>[0]) =>
  deliveryCall(request.generation, () => device.searchCatalog(request))
export const catalogHistory = (request: Parameters<typeof device.catalogHistory>[0]) =>
  deliveryCall(request.generation, () => device.catalogHistory(request))
export const getConfirmedHistory = (request: ConfirmedHistoryRequest) =>
  deliveryCall(request.generation, () => device.confirmedHistory(request))
export const getBodyEdit = (request: ConfirmedHistoryRequest) =>
  deliveryCall(request.generation, () => device.currentBodyEdit(request))
export const submitBodyEdit = (request: BodyEditRequest) =>
  deliveryCall(request.generation, () => device.sendBodyEdit(request))

export const canDeliver = () => Capacitor.isPluginAvailable('DeviceDelivery')

export type RetryTarget = Pick<Request, 'draftId' | 'operationId' | 'version'>

export async function previewDelivery(store: Store, draftId: string, signal: AbortSignal, target?: RetryTarget) {
  signal.throwIfAborted()
  const generation = store.generation
  const selected = await deliveryCall(generation, () => device.outstanding({ generation, draftId }))
  signal.throwIfAborted()
  if (generation !== store.generation) throw new Error('STALE_SESSION')
  if (!Check(prior, selected) || selected.draftId !== draftId) throw new Error('INVALID_RESPONSE')
  // A history action must never fall through to the current draft head, even
  // when a background worker confirmed the selected operation a moment ago.
  if (target && (target.draftId !== draftId || target.operationId !== selected.operationId)) {
    throw new Error('VERSION_CONFLICT')
  }
  if (selected.operationId !== null) {
    const rows = await store.history(draftId)
    signal.throwIfAborted()
    if (generation !== store.generation) throw new Error('STALE_SESSION')
    const saved = rows.find(row => row.operationId === selected.operationId)
    if (target && saved?.version !== target.version) throw new Error('VERSION_CONFLICT')
    if (!saved || saved.input.draftId !== draftId || saved.input.expectedVersion + 1 !== saved.version ||
        saved.input.external.length) throw new Error('VERSION_CONFLICT')
    if (saved.missing.length) throw new Error('MISSING_ORIGINAL')
    return { draftId, version: saved.version, operationId: saved.operationId, text: saved.input.text,
      files: saved.input.files, replay: true, olderPending: false }
  }
  const latest = await openLatestDraft(store, draftId, signal)
  signal.throwIfAborted()
  const history = await store.history(draftId)
  signal.throwIfAborted()
  const head = history.find(row => row.version === latest.version)
  if (generation !== store.generation) throw new Error('STALE_SESSION')
  if (!head || history.length !== latest.version || head.missing.length ||
      !Equal(head.input, { draftId, expectedVersion: latest.version - 1,
        text: latest.text, external: [], files: latest.files })) throw new Error('VERSION_CONFLICT')
  return { draftId, operationId: head.operationId, version: latest.version, text: latest.text, files: latest.files,
    replay: false, olderPending: latest.olderPending }
}

type Preview = Awaited<ReturnType<typeof previewDelivery>>

async function submit(store: Store, preview: Preview, consent: boolean, signal: AbortSignal,
  mode: 'enqueue' | 'deliver') {
  signal.throwIfAborted()
  const generation = store.generation
  const approved = structuredClone(preview)
  const current = await previewDelivery(store, approved.draftId, signal, approved.replay ? approved : undefined)
  signal.throwIfAborted()
  if (generation !== store.generation) throw new Error('STALE_SESSION')
  if (!Equal(current, approved)) throw new Error('VERSION_CONFLICT')
  const { draftId, operationId, version } = approved
  const request = { generation, draftId, operationId, version, consent }
  const result = await deliveryCall(generation, () => device[mode](request))
  signal.throwIfAborted()
  if (generation !== store.generation) throw new Error('STALE_SESSION')
  return { draftId, operationId, version, result }
}

export async function sendDelivery(store: Store, preview: Preview, consent: boolean, signal: AbortSignal) {
  const { draftId, operationId, version, result } = await submit(store, preview, consent, signal, 'deliver')
  if (!matches(receipt, result) || result.draftId !== draftId || result.operationId !== operationId ||
      result.version !== version) throw new Error('INVALID_RESPONSE')
  return { recordId: result.recordId, revisionId: result.revisionId }
}

export async function enqueueDelivery(store: Store, preview: Preview, consent: boolean,
  signal: AbortSignal): Promise<{ state: 'queued', version: number }> {
  const { draftId, operationId, version, result } = await submit(store, preview, consent, signal, 'enqueue')
  if (!matches(queued, result) || result.draftId !== draftId || result.operationId !== operationId ||
      result.version !== version) throw new Error('INVALID_RESPONSE')
  return { state: result.state, version }
}
