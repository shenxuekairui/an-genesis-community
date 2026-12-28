import type { PoolClient } from 'pg'
import type { PreviewRequest, SelectedSource } from '../../../contracts/model-preview.ts'
import { read } from '../records/store.ts'
import { validateLocator } from '../records/validation.ts'
import { detail, type Storage } from '../sources/service.ts'
import { originals } from '../storage/originals.ts'

// All reads run with the account locked and the role restricted to its space.
// Never fall back to an older version or to the first file of an attachment.
export async function selectedMaterials(db: PoolClient, spaceId: string, storage: Storage, scope: PreviewRequest) {
  return (await reviewMaterials(db, spaceId, storage, scope)).reader
}

// Keep the verified heads on the server. Rendering uses only the reader and
// never gains permission to select a parent excerpt or its metadata.
export async function reviewMaterials(db: PoolClient, spaceId: string, storage: Storage, scope: PreviewRequest) {
  for (const target of scope.targetVersions) {
    const record = await read(db, target.recordId)
    if (record.version !== target.version) throw new Error('STALE_TARGET')
  }
  const sources = new Map<string, Awaited<ReturnType<typeof detail>>>()
  for (const ref of scope.sourceRefs) {
    const source = sources.get(ref.sourceId) ?? await detail(db, ref.sourceId)
    if (source.version !== ref.version) throw new Error('STALE_SOURCE')
    validateLocator(source.source, ref.locator)
    sources.set(ref.sourceId, source)
  }
  const store = originals(storage.root)
  const reader = async (ref: SelectedSource, signal: AbortSignal) => {
    signal.throwIfAborted()
    const current = sources.get(ref.sourceId)
    if (!current || current.version !== ref.version) throw new Error('STALE_SOURCE')
    const { source, files } = current
    if (source.kind === 'text' && ref.locator.kind === 'text') return { kind: 'text' as const, text: source.text }
    if (source.kind !== 'managed' || ref.locator.kind === 'text') throw new Error('INVALID_SOURCE')
    const page = ref.locator.page
    const expected = source.files[page - 1]
    const file = files[page - 1]
    if (!expected || expected.bytes > 100 * 1024 * 1024 || file?.state !== 'verified') throw new Error('INVALID_PAGE')
    // All SQL is complete before this reader runs. A stalled file read must
    // not keep the account locked beyond cancellation or the job deadline.
    const bytes = await new Promise<Buffer>((resolve, reject) => {
      const stop = () => reject(new Error('SELECTION_CANCELLED'))
      signal.addEventListener('abort', stop, { once: true })
      void store.read(spaceId, file.fileId, expected).then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', stop))
    })
    return { kind: 'image' as const, bytes, page }
  }
  return { reader, heads: Array.from(sources.values(), detail => ({ spaceId, detail })) }
}
