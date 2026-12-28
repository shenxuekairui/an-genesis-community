import { Check } from '@sinclair/typebox/value'
import { draftInput, type DraftInput } from '../../../contracts/drafts.ts'
import { id } from '../../../contracts/identity.ts'
import type { PreparedDraftFile } from '../features/capture/types.ts'
import { Sha256Hasher } from '../features/intake-files/sha256.ts'
import { isDraft, matches } from './draft-validation.ts'

type Receipt = DraftInput['files'][number]
type Attempt = { draftId: string, slots: { temporary: string, original: Receipt }[] }
const maxBytes = 100 * 1024 * 1024
const partBytes = 256 * 1024

function invalid(): never { throw new Error('INVALID_SLOT_SET') }
function missing(): never { throw new Error('MISSING_ORIGINAL') }

// Bound the byte count and the number of retained parts independently of
// response chunking. The WebView never receives a filesystem path or Base64.
async function readFile(receipt: Receipt, generation: string, signal: AbortSignal) {
  const { localFileId, bytes, name, mediaType } = receipt
  const response = await fetch('/_eln/original/' + generation + '/' + localFileId, {
    method: 'GET', mode: 'same-origin', redirect: 'error', credentials: 'omit',
    headers: { 'X-ELN-Original': '1' }, cache: 'no-store', referrerPolicy: 'no-referrer', signal,
  })
  const length = response.headers.get('Content-Length')
  if (signal.aborted || response.status !== 200 || response.redirected || !response.body ||
      response.headers.has('Content-Range') || (length !== null && length !== String(bytes))) {
    void response.body?.cancel().catch(() => {})
    if (response.status === 401 || response.status === 403) throw new Error('STALE_SESSION')
    missing()
  }
  const reader = response.body.getReader()
  const stop = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', stop, { once: true })
  const hash = new Sha256Hasher()
  const parts: Blob[] = []
  let remaining = bytes
  let part = new Uint8Array(Math.min(partBytes, bytes))
  let used = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) break
      const value = chunk.value
      if (!value.byteLength || value.byteLength > remaining) missing()
      hash.update(value)
      for (let offset = 0; offset < value.byteLength;) {
        const count = Math.min(part.length - used, value.byteLength - offset)
        part.set(value.subarray(offset, offset + count), used)
        remaining -= count
        used += count
        offset += count
        if (used === part.length) {
          parts.push(new Blob([part]))
          part = new Uint8Array(Math.min(partBytes, remaining))
          used = 0
        }
      }
    }
    if (remaining !== 0 || hash.digestHex() !== receipt.sha256) missing()
    const file = new File(parts, name, { type: mediaType })
    if (file.size !== bytes || file.name !== name || !file.type || file.type !== mediaType.toLowerCase()) missing()
    return file
  } catch (error) {
    stop()
    throw error
  } finally {
    signal.removeEventListener('abort', stop)
    reader.releaseLock()
  }
}

// N12 assigns temporary UUIDs to its UI items. Only an exact File object
// returned by this login's read can identify a native slot, even when multiple
// photos have identical names, sizes and digests.
export function mobileOriginals(signal: AbortSignal) {
  const originals = new WeakMap<File, { receipt: Receipt, draftId?: string }>()
  const attempts = new WeakMap<AbortSignal, Attempt | 'spent'>()
  let bound: string | undefined

  async function read(receipt: Receipt, generation: string, request?: AbortSignal): Promise<File> {
    const life = request ? AbortSignal.any([signal, request]) : signal
    life.throwIfAborted()
    if (!Check(id, generation) || (bound && bound !== generation)) throw new Error('STALE_SESSION')
    if (!matches(draftInput.properties.files.items, receipt) || !receipt.name.trim() ||
        !receipt.mediaType.trim() || receipt.mediaType.trim() !== receipt.mediaType) invalid()
    if (receipt.bytes > maxBytes) throw new Error('FILE_TOO_LARGE')
    bound = generation
    const original = { ...receipt }
    try {
      const file = await readFile(original, generation, life)
      life.throwIfAborted()
      originals.set(file, { receipt: original })
      return file
    } catch (error) {
      if (error instanceof Error && error.message === 'STALE_SESSION') throw error
      life.throwIfAborted()
      missing()
    }
  }

  function prepare(draftId: string, files: readonly PreparedDraftFile[], request: AbortSignal) {
    signal.throwIfAborted()
    request.throwIfAborted()
    const previous = attempts.get(request)
    attempts.set(request, 'spent')
    if (previous || !Check(id, draftId) || !files.length) invalid()
    const slots: Attempt['slots'] = []
    const nativeIds = new Set<string>()
    const temporaryIds = new Set<string>()
    const uiIds = new Set<string>()
    for (const entry of files) {
      const ref = originals.get(entry.file)
      if (!ref || (ref.draftId && ref.draftId !== draftId)) invalid()
      const original = ref.receipt
      if (entry.position !== slots.length || !Check(id, entry.localFileId) || !entry.uiItemId ||
          entry.name !== original.name || entry.bytes !== original.bytes ||
          entry.mediaType !== original.mediaType.toLowerCase() || entry.sha256 !== original.sha256 ||
          nativeIds.has(original.localFileId) || temporaryIds.has(entry.localFileId) || uiIds.has(entry.uiItemId)) invalid()
      nativeIds.add(original.localFileId)
      temporaryIds.add(entry.localFileId)
      uiIds.add(entry.uiItemId)
      slots.push({ temporary: entry.localFileId, original })
    }
    for (const entry of files) originals.get(entry.file)!.draftId = draftId
    attempts.set(request, { draftId, slots })
  }

  function resolve(input: DraftInput, request: AbortSignal): DraftInput {
    signal.throwIfAborted()
    request.throwIfAborted()
    const attempt = attempts.get(request)
    attempts.set(request, 'spent')
    if (!isDraft(input) || attempt === 'spent' || (attempt && attempt.draftId !== input.draftId) ||
        (attempt?.slots.length ?? 0) !== input.files.length) invalid()
    const result = structuredClone(input)
    result.files = result.files.map((file, index) => {
      const slot = attempt?.slots[index]
      if (!slot || slot.temporary !== file.localFileId || file.name !== slot.original.name ||
          file.bytes !== slot.original.bytes || file.sha256 !== slot.original.sha256 ||
          file.mediaType !== slot.original.mediaType.toLowerCase()) invalid()
      return { ...slot.original }
    })
    return result
  }

  // A thumbnail ID, name or digest alone must never authorize an upload.
  // Only the verified File returned to this editor can identify the native original.
  function photo(file: File, generation: string): Receipt {
    signal.throwIfAborted()
    if (!bound || bound !== generation) throw new Error('STALE_SESSION')
    const original = originals.get(file)?.receipt
    if (!original || !/^image\/(png|jpeg|webp)$/i.test(original.mediaType) ||
        file.type !== original.mediaType.toLowerCase() || file.size !== original.bytes) invalid()
    return { ...original }
  }

  return { read, prepare, resolve, photo }
}
