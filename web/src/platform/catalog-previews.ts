import { isPinnedSource, type SourceCatalogPort } from '../../../contracts/source-catalog.ts'
import type { SourcePagePreviewAsset } from '../features/revisions/index.ts'
import { maxCatalogImageBytes } from '../features/revisions/single-image.ts'

type Pinned = NonNullable<Awaited<ReturnType<SourceCatalogPort['read']>>>
type Load = (fileId: string, bytes: number, sha256: string, signal: AbortSignal) => Promise<Blob>
type Orientation = SourcePagePreviewAsset['orientation']
type Raster = { blob: Blob, width: number, height: number, orientation: Orientation }
const maxPages = 8
const maxBytes = 24 * 1024 * 1024
const maxPixels = 32_000_000
const empty: readonly SourcePagePreviewAsset[] = Object.freeze([])

function reject(): never { throw new Error('UNSUPPORTED_PREVIEW') }

// Only the TIFF primary image orientation applies to the full-size JPEG.
// Ignore embedded thumbnail IFDs. Never guess on malformed or duplicate tags.
function exif(view: DataView): Orientation {
  const order = view.getUint16(0)
  if (order !== 0x4949 && order !== 0x4d4d) reject()
  const little = order === 0x4949
  const short = (at: number) => view.getUint16(at, little)
  const long = (at: number) => view.getUint32(at, little)
  if (short(2) !== 42) reject()
  const start = long(4)
  const count = short(start)
  if (start < 8 || start + 2 + count * 12 + 4 > view.byteLength) reject()
  let result: Orientation | undefined
  for (let i = 0; i < count; i++) {
    const at = start + 2 + i * 12
    if (short(at) !== 0x112) continue
    const value = short(at + 8)
    if (result || short(at + 2) !== 3 || long(at + 4) !== 1 || value < 1 || value > 8) reject()
    result = value as Orientation
  }
  return result ?? 1
}

function jpeg(original: Blob, view: DataView): Raster {
  const size = view.byteLength
  if (view.getUint16(0) !== 0xffd8 || view.getUint16(size - 2) !== 0xffd9) reject()
  let width = 0, height = 0, keep = 0
  let orientation: Orientation | undefined
  const segments: Blob[] = []
  let at = 2
  for (let n = 0; n < 1024; n++) {
    const marker = at
    if (view.getUint8(at++) !== 0xff) reject()
    while (view.getUint8(at) === 0xff) at++
    const code = view.getUint8(at++)
    const length = view.getUint16(at)
    if (length < 2 || at + length > size) reject()
    if (code === 0xda) {
      if (!width || !height) reject()
      segments.push(original.slice(keep))
      return { width, height, orientation: orientation ?? 1, blob: new Blob(segments, { type: 'image/jpeg' }) }
    }
    if (code === 0xe1) {
      // Remove APP1 on the display copy only. The evidence view applies the
      // original EXIF transform exactly once and maps back to raw pixels.
      if (length >= 6 && view.getUint32(at + 2) === 0x45786966) {
        if (orientation || length < 16 || view.getUint16(at + 6) !== 0) reject()
        orientation = exif(new DataView(view.buffer, at + 8, length - 8))
      }
      segments.push(original.slice(keep, marker))
      keep = at + length
    } else if (code === 0xc0 || code === 0xc2) {
      if (width || height || length < 11 || view.getUint8(at + 2) !== 8) reject()
      height = view.getUint16(at + 3)
      width = view.getUint16(at + 5)
      if (!width || !height) reject()
    } else if (code !== 0xc4 && code !== 0xdb && code !== 0xdd && code !== 0xfe &&
      !(code >= 0xe0 && code <= 0xef)) reject()
    at += length
  }
  return reject()
}

function png(original: Blob, view: DataView): Raster {
  if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
    view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) reject()
  const width = view.getUint32(16), height = view.getUint32(20)
  let at = 33
  let data = false
  for (let n = 0; n < 4096; n++) {
    const length = view.getUint32(at)
    const kind = view.getUint32(at + 4)
    at += length + 12
    // No animations, embedded EXIF or duplicate headers.
    if (kind === 0x6163544c || kind === 0x65584966 || kind === 0x49484452 || at > view.byteLength) reject()
    if (kind === 0x49444154) data = true
    if (kind === 0x49454e44) {
      if (!data || length || at !== view.byteLength) reject()
      return { width, height, orientation: 1, blob: original.slice(0, original.size, 'image/png') }
    }
  }
  return reject()
}

async function decode(original: Blob, type: string, remaining: number, signal: AbortSignal, upright: boolean) {
  const view = new DataView(await original.arrayBuffer())
  signal.throwIfAborted()
  let image = type === 'image/png' ? png(original, view) : jpeg(original, view)
  // Organize displays a plain img, with no evidence overlay or CSS
  // transform. Let the browser orient the JPEG exactly once. Verify that
  // the decoder agrees with the dimensions we expect after that transform.
  if (upright && image.orientation !== 1) {
    const swap = image.orientation >= 5
    image = {
      blob: original.slice(0, original.size, 'image/jpeg'), orientation: 1,
      width: swap ? image.height : image.width, height: swap ? image.width : image.height,
    }
  }
  const { width, height } = image
  if (!width || !height || width > 8192 || height > 8192 || width * height > Math.min(16_000_000, remaining)) reject()
  const bitmap = await createImageBitmap(image.blob, { imageOrientation: 'from-image' })
  try {
    signal.throwIfAborted()
    if (bitmap.width !== width || bitmap.height !== height) reject()
    return image
  } finally {
    bitmap.close()
  }
}

type Entry = {
  asset: SourcePagePreviewAsset
  bytes: number
  fileId: string
  digest: string
  waiting?: Map<AbortSignal, () => void>
}

// Only explicit pinned reads call prepare. Never evict issued URLs on a
// later navigation: hidden record and evidence views can still own them.
export function catalogPreviews(load: Load, lifetime: AbortSignal) {
  const cache = new Map<string, Entry>()
  const organizer = 'organize'
  let selection: AbortController | undefined
  let bytes = 0, pixels = 0
  let tail = Promise.resolve()
  function enqueue<T>(task: () => Promise<T>) {
    const next = tail.then(task)
    tail = next.then(() => {}, () => {})
    return next
  }
  function claim(entry: Entry) {
    if (!entry.waiting) return
    for (const [signal, cancel] of entry.waiting) signal.removeEventListener('abort', cancel)
    delete entry.waiting
  }
  function track(key: string, entry: Entry, signal: AbortSignal) {
    if (!entry.waiting || entry.waiting.has(signal)) return
    const cancel = () => {
      entry.waiting?.delete(signal)
      if (!entry.waiting?.size) remove(key, entry)
    }
    entry.waiting.set(signal, cancel)
    signal.addEventListener('abort', cancel, { once: true })
  }
  function remove(key: string, entry: Entry) {
    if (cache.get(key) !== entry) return
    cache.delete(key)
    claim(entry)
    bytes -= entry.bytes
    pixels -= entry.asset.rawWidth * entry.asset.rawHeight
    URL.revokeObjectURL(entry.asset.imageUrl)
  }
  lifetime.addEventListener('abort', () => {
    for (const [key, entry] of cache) remove(key, entry)
  }, { once: true })

  async function read(detail: Pinned, signal: AbortSignal, selected?: number): Promise<SourcePagePreviewAsset | null> {
    signal.throwIfAborted()
    const { source, sourceId, version } = detail
    if (source.kind !== 'managed') return null
    let attempts = 0, requested = 0
    for (const [index, file] of source.files.entries()) {
      const page = index + 1
      if (selected !== undefined && selected !== page) continue
      const slot = detail.files[index]!
      const evidenceKey = sourceId + ':' + version + ':' + page
      const key = selected === undefined ? evidenceKey : organizer
      const prior = cache.get(evidenceKey)
      if (prior) {
        if (prior.fileId !== slot.fileId || prior.digest !== file.sha256 || slot.state !== 'verified' ||
          prior.bytes !== file.bytes || !['image/jpeg', 'image/png'].includes(file.mediaType)) {
          throw new Error('INVALID_RESPONSE')
        }
        if (selected === undefined || prior.asset.orientation === 1) {
          track(evidenceKey, prior, signal)
          if (selected !== undefined) return prior.asset
          continue
        }
      }
      if (cache.size >= maxPages || attempts >= maxPages) continue
      if (slot.state !== 'verified' || !['image/jpeg', 'image/png'].includes(file.mediaType) ||
        file.bytes < 12 || file.bytes > maxCatalogImageBytes ||
        requested + file.bytes > maxBytes || bytes + file.bytes > maxBytes) continue
      attempts++
      requested += file.bytes
      let image: Raster
      try {
        const blob = await load(slot.fileId, file.bytes, file.sha256, signal)
        signal.throwIfAborted()
        if (!(blob instanceof Blob) || blob.size !== file.bytes || blob.type !== 'application/octet-stream') continue
        image = await decode(blob, file.mediaType, maxPixels - pixels, signal, selected !== undefined)
      } catch (error) {
        signal.throwIfAborted()
        const code = error && typeof error === 'object' && 'code' in error ? error.code :
          error instanceof Error ? error.message : undefined
        if (code === 'SESSION_EXPIRED' || code === 'STALE_SESSION' || code === 'FORBIDDEN') throw error
        continue
      }
      signal.throwIfAborted()
      const imageUrl = URL.createObjectURL(image.blob)
      if (!imageUrl.startsWith('blob:') || (typeof location !== 'undefined' &&
        new URL(imageUrl).origin !== location.origin)) {
        URL.revokeObjectURL(imageUrl)
        continue
      }
      const asset = Object.freeze({
        sourceId, version, page, imageUrl, rawWidth: image.width, rawHeight: image.height,
        orientation: image.orientation, alt: file.name,
      })
      const entry: Entry = { asset, fileId: slot.fileId, digest: file.sha256, bytes: file.bytes, waiting: new Map() }
      cache.set(key, entry)
      bytes += file.bytes
      pixels += image.width * image.height
      // Until the view takes ownership, cancellation drops this page.
      track(key, entry, signal)
      if (selected !== undefined) return asset
    }
    return null
  }

  return {
    async prepare(value: Pinned, signal?: AbortSignal): Promise<void> {
      const active = signal ? AbortSignal.any([lifetime, signal]) : lifetime
      active.throwIfAborted()
      if (typeof createImageBitmap !== 'function' || typeof URL.createObjectURL !== 'function' ||
        value.source.kind !== 'managed') return
      const detail = structuredClone(value)
      if (!isPinnedSource(detail, { sourceId: detail.sourceId, version: detail.version })) throw new Error('INVALID_RESPONSE')
      // Bound memory and decoding concurrency even when several pinned reads
      // arrive via Promise.all. One cancelled read cannot poison the queue.
      const failed = new AbortController()
      const scoped = AbortSignal.any([active, failed.signal])
      await enqueue(() => read(detail, scoped)).catch(error => {
        failed.abort()
        throw error
      })
    },
    async organize(value: Pinned, page: number, signal: AbortSignal): Promise<SourcePagePreviewAsset | null> {
      lifetime.throwIfAborted()
      signal.throwIfAborted()
      if (!Number.isSafeInteger(page) || page < 1 || value.source.kind !== 'managed' ||
        page > value.source.files.length || typeof createImageBitmap !== 'function' ||
        typeof URL.createObjectURL !== 'function') return null
      const detail = structuredClone(value)
      if (!isPinnedSource(detail, { sourceId: detail.sourceId, version: detail.version })) throw new Error('INVALID_RESPONSE')
      // One selection owns a rolling slot in the shared budget. Replacing
      // it releases only its own URL, never a claimed evidence asset.
      selection?.abort()
      selection = new AbortController()
      const active = AbortSignal.any([lifetime, signal, selection.signal])
      const asset = await enqueue(() => read(detail, active, page))
      active.throwIfAborted()
      return asset
    },
    getPagePreviewAssets(sourceId: string, version: number): readonly SourcePagePreviewAsset[] {
      if (lifetime.aborted) return empty
      const assets: SourcePagePreviewAsset[] = []
      for (const [key, entry] of cache) {
        if (key === organizer) continue
        if (entry.asset.sourceId !== sourceId || entry.asset.version !== version) continue
        claim(entry)
        assets.push(entry.asset)
      }
      return Object.freeze(assets.sort((a, b) => a.page - b.page))
    },
  }
}
