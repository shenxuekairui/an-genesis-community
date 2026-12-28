import { registerPlugin } from '@capacitor/core'
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { session as sessionSchema, type Session } from '../../../contracts/core.ts'
import { draftInput, type DraftInput, type DraftSnapshot } from '../../../contracts/drafts.ts'
import { id } from '../../../contracts/identity.ts'
import { isDraft, matches } from './draft-validation.ts'

type Binding = { generation: string }
interface Bridge {
  bind(params: Pick<Session, 'userId' | 'spaceId'>): Promise<unknown>
  save(params: Binding & { input: DraftInput }): Promise<unknown>
  history(params: Binding & { draftId: string }): Promise<unknown>
  pending(params: Binding): Promise<unknown>
  ids(params: Binding): Promise<unknown>
  recover(params: Binding): Promise<unknown>
}
const native = registerPlugin<Bridge>('DeviceDrafts')
const closed = { additionalProperties: false }
const binding = T.Object({ generation: id }, closed)
const saved = T.Object({ draftId: id, version: T.Integer({ minimum: 1 }), operationId: id }, closed)
const drafts = T.Object({ ids: T.Array(id) }, closed)
const revisions = T.Object({ revisions: T.Array(T.Object({
  version: T.Integer({ minimum: 0 }), operationId: id, input: draftInput, missing: T.Array(id),
}, closed)) }, closed)
const file = draftInput.properties.files.items
const slot = {
  batch: id, position: T.Integer({ minimum: 0, maximum: 2147483647 }), localFileId: id,
  name: file.properties.name, mediaType: file.properties.mediaType,
}
const recovered = T.Object({ items: T.Array(T.Union([
  T.Object({ ...slot, state: T.Literal('ready'), receipt: file }, closed),
  T.Object({ ...slot, state: T.Union([
    T.Literal('interrupted'), T.Literal('missing'), T.Literal('unavailable'),
  ]) }, closed),
])) }, closed)

function unique<T>(values: T[]) { return new Set(values).size === values.length }

function readRevisions(value: unknown, draftId?: string) {
  if (!matches(revisions, value)) throw new Error('INVALID_RESPONSE')
  const rows = value.revisions
  if (!unique(rows.map(r => r.operationId)) || (draftId && !unique(rows.map(r => r.version)))) {
    throw new Error('INVALID_RESPONSE')
  }
  for (const { input, version, missing } of rows) {
    const files = new Set(input.files.map(f => f.localFileId))
    if (!isDraft(input) || !unique(missing) || missing.some(key => !files.has(key)) ||
        (draftId ? input.draftId !== draftId || version !== input.expectedVersion + 1 : version !== 0)) {
      throw new Error('INVALID_RESPONSE')
    }
  }
  return rows
}

function readSlots(value: unknown) {
  // Retakes share batch and position but keep distinct originals.
  if (!matches(recovered, value) || !unique(value.items.map(s => s.localFileId))) throw new Error('INVALID_RESPONSE')
  for (const item of value.items) {
    if (!item.name.trim() || !item.mediaType.trim() ||
        (item.state === 'ready' && (item.receipt.localFileId !== item.localFileId ||
          item.receipt.name !== item.name || item.receipt.mediaType !== item.mediaType))) {
      throw new Error('INVALID_RESPONSE')
    }
  }
  return value.items
}

const safeErrors = new Set([
  'SESSION_EXPIRED', 'STALE_SESSION', 'INVALID_DRAFT', 'INVALID_SLOT', 'VERSION_CONFLICT',
  'STORAGE_FULL', 'MISSING_ORIGINAL', 'DAMAGED_DRAFT', 'STORAGE_UNAVAILABLE',
])

// isCurrent must compare the captured JS session generation, even on same-user login.
export async function openDeviceDrafts(session: Session, isCurrent: () => boolean, bridge: Bridge = native,
  onRevoked?: () => void) {
  let active = true
  function guard(signal?: AbortSignal) {
    try { active = active && isCurrent() === true } catch { active = false }
    if (!active) throw new Error('STALE_SESSION')
    if (signal?.aborted) throw new DOMException('CANCELLED', 'AbortError')
  }

  async function request<R>(call: () => Promise<unknown>, read: (value: unknown) => R, signal?: AbortSignal) {
    guard(signal)
    let reply: unknown
    try {
      reply = await call()
    } catch (error) {
      const code = error instanceof Error && safeErrors.has(error.message) ? error.message : 'STORAGE_UNAVAILABLE'
      guard()
      if (code === 'SESSION_EXPIRED' || code === 'STALE_SESSION') {
        // A dismissed reader can still receive a revocation for the live store.
        active = false
        onRevoked?.()
      }
      if (active) guard(signal)
      throw new Error(code)
    }
    guard(signal)
    return read(reply)
  }

  if (!Check(sessionSchema, session)) throw new Error('STALE_SESSION')
  const { userId, spaceId } = session
  const generation = await request(() => bridge.bind({ userId, spaceId }), value => {
    if (!Check(binding, value)) throw new Error('INVALID_RESPONSE')
    return value.generation
  })
  guard()
  return {
    get generation() { guard(); return generation },
    async save(input: DraftInput, signal?: AbortSignal): Promise<DraftSnapshot> {
      guard(signal)
      if (!isDraft(input)) throw new Error('INVALID_DRAFT')
      const { draftId, expectedVersion } = input
      return request<DraftSnapshot>(() => bridge.save({ generation, input: structuredClone(input) }), value => {
        if (!matches(saved, value) || value.draftId !== draftId || value.version !== expectedVersion + 1) {
          throw new Error('INVALID_RESPONSE')
        }
        return { draftId, version: value.version, state: { state: 'local' } }
      }, signal)
    },
    async history(draftId: string) {
      guard()
      if (!Check(id, draftId)) throw new Error('INVALID_DRAFT')
      return request(() => bridge.history({ generation, draftId }), value => readRevisions(value, draftId))
    },
    pending: () => request(() => bridge.pending({ generation }), readRevisions),
    ids: () => request(() => bridge.ids({ generation }), value => {
      if (!Check(drafts, value) || !unique(value.ids)) throw new Error('INVALID_RESPONSE')
      return value.ids
    }),
    recover: () => request(() => bridge.recover({ generation }), readSlots),
  }
}
