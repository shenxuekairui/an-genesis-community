import type { DraftInput } from '../../../contracts/drafts.ts'
import { sha256Blob } from '../features/intake-files/index.ts'
import { isDraft } from '../platform/draft-validation.ts'

// Prepare a complete immutable byte set before opening a write transaction.
// The caller must recheck the active lease and draft version inside that transaction.
export async function prepareOriginals(
  draft: DraftInput, slots: ReadonlyMap<string, Blob>, maxFileBytes: number, signal: AbortSignal,
) {
  signal.throwIfAborted()
  if (!isDraft(draft) || !Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0) throw new Error('INVALID_DRAFT')
  const input = structuredClone(draft)
  if (slots.size !== input.files.length) throw new Error('INVALID_SLOT_SET')
  const blobs = new Map<string, Blob>()
  for (const file of input.files) {
    const source = slots.get(file.localFileId)
    if (!(source instanceof Blob)) throw new Error('MISSING_ORIGINAL')
    if (file.bytes > maxFileBytes || source.size > maxFileBytes) throw new Error('FILE_TOO_LARGE')
    if (source.size !== file.bytes) throw new Error('DAMAGED_ORIGINAL')
    // Keep display metadata in the validated manifest, never a path or live file handle.
    blobs.set(file.localFileId, source.slice(0, source.size, file.mediaType))
  }
  for (const file of input.files) {
    // A File slice can still refer to the source path after IDB commit.
    // Materialize each verified chunk from the very bytes used for hashing.
    const source = blobs.get(file.localFileId)!
    const chunks: Blob[] = []
    const result = await sha256Blob({
      size: source.size,
      slice: (start, end) => ({
        async arrayBuffer() {
          const bytes = await source.slice(start, end).arrayBuffer()
          signal.throwIfAborted()
          chunks.push(new Blob([bytes]))
          return bytes
        },
      }),
    }, { signal })
    signal.throwIfAborted()
    if (result.bytesRead !== file.bytes || result.sha256 !== file.sha256) throw new Error('DAMAGED_ORIGINAL')
    blobs.set(file.localFileId, new Blob(chunks, { type: file.mediaType }))
  }
  return { input, blobs }
}
