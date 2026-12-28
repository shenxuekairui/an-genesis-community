import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isUint8Array } from 'node:util/types'
import { crc32 } from 'node:zlib'
import { attachmentRefs, attachmentConfirmation, type AttachmentRef, type AttachmentConfirmation } from '../../../../contracts/handoff-export.ts'
export { attachmentRef, attachmentRefs, attachmentConfirmation, type AttachmentRef, type AttachmentConfirmation } from '../../../../contracts/handoff-export.ts'
import { Check } from '@sinclair/typebox/value'
import { isHandoffInput } from '../../../../contracts/handoff-input.ts'
import { Failure } from '../../identity/service.ts'
import { invalid, stale, type Access } from '../../records/store.ts'
import { download, streamOriginal } from '../../sources/service.ts'
import { originals } from '../../storage/originals.ts'
import type { HandoffAttachment } from './index.ts'
import { readHandoffInput } from './lineage.ts'
import type { HandoffSelection } from './scope.ts'

type Item = { code: string, selectionCode: string, version: number } & (
  | { status: 'external' }
  | { status: 'included' | 'unselected' | 'missing', slot: number, name: string, bytes: number }
)
type Grant = { ref: HandoffAttachment, fileId: string, crc: number }
const key = ({ selectionCode, version, slot }: AttachmentRef) => [selectionCode, version, slot].join('/')
const tooLarge = () => new Failure(413, 'FILE_TOO_LARGE')

function freeze(value: object) {
  for (const child of Object.values(value)) if (child && typeof child === 'object') freeze(child)
  Object.freeze(value)
}

// The ZIP writer charges headers, documents and the manifest too. Reject
// oversized selections before touching any originals, counting repeated
// physical files once per selected version/slot as they appear in the ZIP.
const maxBytes = 64 * 1024 * 1024

function owner({ actor }: Access) {
  const { id, spaceId, sessionId } = actor as Access['actor'] & { sessionId?: string }
  return { id, spaceId, sessionId }
}

// Inside authorized() + enterBusiness(). Only a freshly projected lineage
// can supply a slot. Never interpret a renumbered package code as a choice.
async function resolve(ctx: Access, selection: HandoffSelection, selected: readonly AttachmentRef[], signal?: AbortSignal) {
  const { db } = ctx
  const actor = owner(ctx), storage = { ...ctx.storage }
  function active() {
    signal?.throwIfAborted()
    if (ctx.db !== db || ctx.storage.root !== storage.root || !isDeepStrictEqual(owner(ctx), actor)) throw stale()
  }
  active()
  if (!Check(attachmentRefs, selected)) throw invalid()
  const requested = new Set(selected.map(key))
  if (requested.size !== selected.length) throw invalid()
  const { input, bindings } = await readHandoffInput({ db, actor }, selection)
  active()
  const pins = bindings()
  // Capture the authorized projection before local availability or the
  // caller's attachment choices affect the public manifest.
  const lineage = createHash('sha256').update(JSON.stringify([pins, input])).digest('hex')
  const totals = { included: 0, includedBytes: 0, unselected: 0, unselectedBytes: 0, missing: 0, missingBytes: 0, external: 0 }
  const chosen = new Set<string>()
  for (const source of pins.sources) {
    for (const slot of source.slots) {
      const ref = key({ selectionCode: source.selectionCode, version: source.version, slot: slot.slot })
      if (!requested.delete(ref)) continue
      if (slot.state !== 'verified') throw stale()
      totals.includedBytes += slot.bytes
      if (totals.includedBytes >= maxBytes) throw tooLarge()
      chosen.add(ref)
    }
  }
  if (requested.size) throw stale()

  // Stream-verify once per physical file, including files already marked
  // verified but lost since upload. Never repair the database or open a URL.
  // Zero is a valid CRC, including for an empty file. Only a successful
  // length and SHA verification can promote the observed CRC to a grant.
  const checked = new Map<string, { bytes: number, sha256: string, crc: number | null }>()
  async function present(fileId: string, expected: { bytes: number, sha256: string }) {
    active()
    const prior = checked.get(fileId)
    if (prior) {
      if (prior.bytes !== expected.bytes || prior.sha256 !== expected.sha256) throw stale()
      return prior.crc
    }
    let crc = 0
    let found: boolean
    try {
      found = await originals(storage.root).present(actor.spaceId, fileId, expected, chunk => {
        active()
        crc = crc32(chunk, crc)
      })
    } catch (error) {
      active()
      if (!(error instanceof Error) || error.message !== 'ATTACHMENT_MISSING') throw error
      found = false
    }
    active()
    const verified = found ? crc : null
    checked.set(fileId, { ...expected, crc: verified })
    return verified
  }

  const items: Item[] = []
  const lost: { code: string, version: number, slot: number }[] = []
  const grants = new Map<string, Grant>()
  for (const [i, source] of input.sources.entries()) {
    const pin = pins.sources[i]
    if (!pin || source.code !== pin.code || source.version !== pin.version) throw stale()
    const { code, selectionCode, version } = pin
    if (source.kind === 'external') {
      items.push({ code, selectionCode, version, status: 'external' })
      totals.external++
    }
    if (source.kind !== 'managed') continue
    if (source.files.length !== pin.slots.length) throw stale()
    for (const [index, file] of source.files.entries()) {
      const current = pin.slots[index]!
      const { slot, fileId, bytes, sha256 } = current
      if (slot !== index + 1 || file.status === 'included') throw stale()
      const include = chosen.has(key({ selectionCode, version, slot }))
      const crc = current.state === 'verified' ? await present(fileId, { bytes, sha256 }) : null
      const status = include ? 'included' : crc === null ? 'missing' : 'unselected'
      const { name } = file
      if (status === 'included') {
        if (crc === null) {
          // Report only the affected public positions, never storage IDs.
          lost.push({ code, version, slot })
          continue
        }
        const path = 'files/' + String(totals.included + 1).padStart(6, '0') + '.bin'
        source.files[index] = { name, status, path, bytes, sha256 }
        grants.set(path, { ref: { code, version, slot, path, bytes, sha256 }, fileId, crc })
      } else {
        source.files[index] = { name, status }
        if (status === 'missing') totals.missingBytes += bytes
        else totals.unselectedBytes += bytes
      }
      items.push({ code, selectionCode, version, slot, name, bytes, status })
      totals[status]++
    }
  }
  active()
  if (lost.length) throw new Failure(409, 'STALE_PREVIEW', { missing: lost })
  if (totals.included !== chosen.size || !isHandoffInput(input)) throw stale()
  if (!Number.isSafeInteger(totals.includedBytes + totals.missingBytes + totals.unselectedBytes)) throw tooLarge()
  freeze(input)
  const { code, version, asOf } = input.process
  const token = createHash('sha256').update(JSON.stringify([actor, pins, input])).digest('hex')
  const preview = { token, workflow: { code, version, asOf }, stepOrders: pins.stepOrders, items, totals }
  return { preview, input, grants, active, db, actor, storage, lineage }
}

// Only preview goes to the attachment picker. The redacted input also lets
// the host render the same proposed documents without granting byte access.
export async function previewHandoffAttachments(ctx: Access, selection: HandoffSelection,
  selected: readonly AttachmentRef[] = [], signal?: AbortSignal) {
  const { preview, input, active } = await resolve(ctx, selection, selected, signal)
  active()
  return { preview, input }
}
export type HandoffAttachmentPreview = Awaited<ReturnType<typeof previewHandoffAttachments>>['preview']

// Re-enter authorization for confirmation. Consume the reader in this same
// transaction, with buildHandoffArchive; never persist a reader or an Access.
export async function confirmHandoffAttachments(ctx: Access, selection: HandoffSelection,
  confirmation: AttachmentConfirmation, signal?: AbortSignal) {
  if (!Check(attachmentConfirmation, confirmation)) throw invalid()
  const { selected, preview } = confirmation
  const ready = await resolve(ctx, selection, selected, signal)
  ready.active()
  if (preview !== ready.preview.token) throw stale()
  function authorize(ref: HandoffAttachment, requestSignal?: AbortSignal) {
    ready.active()
    requestSignal?.throwIfAborted()
    const grant = ready.grants.get(ref.path)
    if (!grant || !isDeepStrictEqual(ref, grant.ref)) throw stale()
    return grant
  }
  async function readAttachment(ref: HandoffAttachment, requestSignal?: AbortSignal) {
    const grant = authorize(ref, requestSignal)
    // This is the authorized full-original route, never a thumbnail or a
    // filename lookup. Check the returned bytes against the confirmed pin too.
    let data: Buffer
    try {
      data = await download(ready.db, ready.actor, grant.fileId, false, ready.storage)
    } catch (error) {
      ready.active()
      requestSignal?.throwIfAborted()
      if (error instanceof Failure && (error.status === 404 || error.message === 'ATTACHMENT_MISSING')) throw stale()
      throw error
    }
    ready.active()
    requestSignal?.throwIfAborted()
    if (data.byteLength !== grant.ref.bytes ||
        createHash('sha256').update(data).digest('hex') !== grant.ref.sha256) throw stale()
    return data
  }

  // Write only into an unpublished private archive. A rejected stream
  // invalidates the entire staging file, including any chunks already sent.
  async function openAttachment(ref: HandoffAttachment, requestSignal?: AbortSignal) {
    const grant = authorize(ref, requestSignal)
    function check() {
      if (authorize(ref, requestSignal) !== grant) throw stale()
    }
    async function stream(write: (chunk: Uint8Array) => Promise<void>) {
      check()
      const hash = createHash('sha256')
      let bytes = 0, crc = 0
      try {
        await streamOriginal(ready.db, ready.actor, grant.fileId, ready.storage, async chunk => {
          check()
          if (!isUint8Array(chunk) || chunk.byteLength > grant.ref.bytes - bytes) throw stale()
          bytes += chunk.byteLength
          hash.update(chunk)
          crc = crc32(chunk, crc)
          await write(chunk)
          check()
        })
      } catch (error) {
        check()
        if (error instanceof Failure && (error.status === 404 || error.message === 'ATTACHMENT_MISSING')) throw stale()
        throw error
      }
      check()
      if (bytes !== grant.ref.bytes || crc !== grant.crc || hash.digest('hex') !== grant.ref.sha256) throw stale()
    }
    return { crc: grant.crc, stream }
  }
  return { input: ready.input, readAttachment, openAttachment, lineage: ready.lineage }
}
