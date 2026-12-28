import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { SourceDetail } from '../../../contracts/sources.ts'
import { catalogPreviews } from './catalog-previews.ts'
import { catalogSources } from './catalog-sources.ts'

type Load = Parameters<typeof catalogPreviews>[0]
const octets = 'application/octet-stream'
const type = { type: octets }
const png = new Blob([Uint8Array.from(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64'))], type)
const life = () => new AbortController()
const close = vi.fn()
const decode = vi.fn(async (_blob: Blob) => ({ width: 1, height: 1, close }))
const revoke = vi.fn()
const issue = vi.fn((_blob: Blob) => 'blob:https://localhost/' + crypto.randomUUID())

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('createImageBitmap', decode)
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revoke)
  vi.spyOn(URL, 'createObjectURL').mockImplementation(value => issue(value as Blob))
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function source(blobs: Blob[], mediaType = 'image/png'): SourceDetail {
  const files = blobs.map(blob => ({
    name: 'same.png', localFileId: crypto.randomUUID(), mediaType, bytes: blob.size, sha256: 'a'.repeat(64),
  }))
  return {
    sourceId: crypto.randomUUID(), version: 1, parentVersion: null, note: null,
    createdAt: '2026-12-23T00:00:00.000Z', source: { kind: 'managed', files },
    files: files.map(file => ({ localFileId: file.localFileId, fileId: crypto.randomUUID(), state: 'verified' })),
  }
}

// Minimal marker fixture. The bitmap API is mocked, not a live image decoder.
function jpeg(orientation: number) {
  return new Blob([new Uint8Array([
    255, 216, 255, 225, 0, 34, 69, 120, 105, 102, 0, 0,
    73, 73, 42, 0, 8, 0, 0, 0, 1, 0,
    18, 1, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0, 0, 0, 0, 0,
    255, 192, 0, 11, 8, 0, 2, 0, 3, 1, 1, 17, 0,
    255, 218, 0, 8, 1, 1, 0, 0, 63, 0, 1, 255, 217,
  ])], type)
}

test('reading historical metadata for Organize only downloads the explicitly selected page', async () => {
  const load = vi.fn<Load>().mockResolvedValue(png)
  const detail = source([png, png, png])
  const stop = life()
  const view = catalogSources({ list: vi.fn(), async read() { return detail } }, load, stop.signal, () => {})
  const result = await view.readSourceVersion!(detail.sourceId, 1, stop.signal, 'metadata')
  expect(result).toEqual(detail)
  expect(load).not.toHaveBeenCalled()
  const selected = await view.prepareOrganizePreview!(detail.sourceId, 1, 3, stop.signal)
  expect(selected).toMatchObject({ sourceId: detail.sourceId, version: 1, page: 3 })
  expect(load).toHaveBeenCalledExactlyOnceWith(detail.files[2]!.fileId, png.size, 'a'.repeat(64), expect.any(AbortSignal))
  expect(view.getPagePreviewAssets!(detail.sourceId, 1)).toEqual([])
  stop.abort()
  expect(revoke).toHaveBeenCalledTimes(1)
})

test('verified file IDs retain original page numbers and each version owns separate URLs', async () => {
  const load = vi.fn<Load>().mockResolvedValue(png)
  const detail = source([png, png])
  detail.files[0]!.state = 'pending'
  const stop = life()
  const view = catalogPreviews(load, stop.signal)
  await view.prepare(detail)
  expect(load).toHaveBeenCalledExactlyOnceWith(detail.files[1]!.fileId, png.size, 'a'.repeat(64), expect.any(AbortSignal))
  const first = view.getPagePreviewAssets(detail.sourceId, 1)
  expect(first).toMatchObject([{ page: 2, rawWidth: 1, rawHeight: 1, orientation: 1 }])
  expect(view.getPagePreviewAssets(detail.sourceId, 2)).toEqual([])
  await view.prepare({ ...detail, version: 2, parentVersion: 1 })
  const second = view.getPagePreviewAssets(detail.sourceId, 2)
  expect(second[0]!.imageUrl).not.toBe(first[0]!.imageUrl)
  expect(view.getPagePreviewAssets(detail.sourceId, 1)).toEqual(first)
  stop.abort()
  expect(view.getPagePreviewAssets(detail.sourceId, 1)).toEqual([])
  expect(revoke).toHaveBeenCalledTimes(2)
  expect(close).toHaveBeenCalledTimes(2)
})

test('invalid version chain and shuffled manifests are rejected before loading, external and SVG are never fetched', async () => {
  const load = vi.fn<Load>()
  const view = catalogPreviews(load, life().signal)
  const detail = source([png, png])
  await expect(view.prepare({ ...detail, version: 2 })).rejects.toThrow('INVALID_RESPONSE')
  await expect(view.prepare({ ...detail, files: [...detail.files].reverse() })).rejects.toThrow('INVALID_RESPONSE')
  await view.prepare({ ...detail, source: { kind: 'external', locator: 'https://invalid.example/x' }, files: [] })
  await view.prepare(source([png], 'image/svg+xml'))
  expect(load).not.toHaveBeenCalled()
  expect(issue).not.toHaveBeenCalled()
})

test('all JPEG orientations are kept as raw geometry, EXIF removed only on the display copy', async () => {
  for (let orientation = 1; orientation <= 8; orientation++) {
    const original = jpeg(orientation)
    const detail = source([original], 'image/jpeg')
    const view = catalogPreviews(async () => original, life().signal)
    decode.mockResolvedValueOnce({ width: 3, height: 2, close })
    await view.prepare(detail)
    expect(view.getPagePreviewAssets(detail.sourceId, 1)).toMatchObject([
      { page: 1, rawWidth: 3, rawHeight: 2, orientation },
    ])
    const copy = issue.mock.calls.at(-1)![0]
    expect(copy.type).toBe('image/jpeg')
    expect(await copy.text()).not.toContain('Exif')
    expect(await original.text()).toContain('Exif')
  }
})

test('rejects spoofed raster types, huge pixel counts, bad EXIF and ambiguous decode results', async () => {
  const huge = new Uint8Array(await png.arrayBuffer())
  new DataView(huge.buffer).setUint32(16, 100_000)
  const html = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], type)
  for (const [blob, mime] of [[new Blob([huge], type), 'image/png'], [html, 'image/png'],
    [png, 'image/jpeg'], [jpeg(9), 'image/jpeg']] as const) {
    const view = catalogPreviews(async () => blob, life().signal)
    await view.prepare(source([blob], mime))
  }
  expect(decode).not.toHaveBeenCalled()
  decode.mockRejectedValueOnce(new Error('bad bytes')).mockResolvedValueOnce({ width: 2, height: 1, close })
  const view = catalogPreviews(async () => png, life().signal)
  const detail = source([png, png])
  await view.prepare(detail)
  expect(issue).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledOnce()
})

test('cancel revokes unclaimed URLs, repeated reads and cancellation cannot revoke already displayed pages', async () => {
  const stop = life(), first = life(), second = life(), third = life()
  const load = vi.fn<Load>().mockResolvedValue(png)
  const view = catalogPreviews(load, stop.signal)
  const detail = source([png])
  await view.prepare(detail, first.signal)
  first.abort()
  expect(revoke).toHaveBeenCalledTimes(1)
  expect(view.getPagePreviewAssets(detail.sourceId, 1)).toEqual([])
  await Promise.all([view.prepare(detail, second.signal), view.prepare(detail, third.signal)])
  second.abort()
  const visible = view.getPagePreviewAssets(detail.sourceId, 1)
  expect(visible).toHaveLength(1)
  third.abort()
  expect(load).toHaveBeenCalledTimes(2)
  expect(revoke).toHaveBeenCalledTimes(1)
  stop.abort()
  expect(revoke).toHaveBeenLastCalledWith(visible[0]!.imageUrl)
  expect(revoke).toHaveBeenCalledTimes(2)
})

test('late decoder completion closes its bitmap without publishing to a replaced account', async () => {
  const stop = life()
  const view = catalogPreviews(async () => png, stop.signal)
  decode.mockImplementationOnce(async () => {
    stop.abort()
    return { width: 1, height: 1, close }
  })
  const detail = source([png])
  await expect(view.prepare(detail)).rejects.toMatchObject({ name: 'AbortError' })
  expect(close).toHaveBeenCalledOnce()
  expect(issue).not.toHaveBeenCalled()
  expect(view.getPagePreviewAssets(detail.sourceId, 1)).toEqual([])
})

test('pixel, page and byte budgets stop unbounded decoding and never evict visible assets', async () => {
  const load = vi.fn<Load>().mockResolvedValue(png)
  const view = catalogPreviews(load, life().signal)
  const huge = new Blob([new Uint8Array(12 * 1024 * 1024 + 1)], type)
  await view.prepare(source([huge]))
  expect(load).not.toHaveBeenCalled()
  const first = source([png, png, png, png, png, png, png])
  const other = source([png, png])
  await view.prepare(first)
  const displayed = view.getPagePreviewAssets(first.sourceId, 1)
  await view.prepare(other)
  expect(displayed).toHaveLength(7)
  expect(view.getPagePreviewAssets(other.sourceId, 1)).toHaveLength(1)
  expect(load).toHaveBeenCalledTimes(8)
  expect(revoke).not.toHaveBeenCalled()
})

test('failure while resolving a later page releases staged URLs and does not poison the next read', async () => {
  const load = vi.fn<Load>().mockResolvedValueOnce(png).mockRejectedValueOnce(new Error('SESSION_EXPIRED'))
    .mockResolvedValue(png)
  const view = catalogPreviews(load, life().signal)
  const detail = source([png, png])
  await expect(view.prepare(detail)).rejects.toThrow('SESSION_EXPIRED')
  expect(revoke).toHaveBeenCalledOnce()
  expect(view.getPagePreviewAssets(detail.sourceId, 1)).toEqual([])
  await view.prepare(detail)
  expect(view.getPagePreviewAssets(detail.sourceId, 1)).toHaveLength(2)
})

test('organize reads only the selected verified slot, even after page 8 and a version reorder', async () => {
  const detail = source(Array<Blob>(12).fill(png))
  if (detail.source.kind !== 'managed') throw new Error()
  detail.files[2]!.state = 'pending'
  const load = vi.fn<Load>().mockResolvedValue(png)
  const view = catalogPreviews(load, life().signal)
  const { signal } = life()
  for (const page of [0, -1, 3, 13, 1.5, NaN]) {
    expect(await view.organize(detail, page, signal)).toBeNull()
  }
  await expect(view.organize({ ...detail, version: 2 }, 4, signal)).rejects.toThrow('INVALID_RESPONSE')
  expect(load).not.toHaveBeenCalled()
  const page = await view.organize(detail, 12, signal)
  expect(page).toMatchObject({ page: 12, version: 1, orientation: 1 })
  expect(load).toHaveBeenCalledExactlyOnceWith(detail.files[11]!.fileId, png.size, 'a'.repeat(64), expect.any(AbortSignal))
  const reordered = { ...detail, version: 2, parentVersion: 1, files: [...detail.files].reverse(),
    source: { ...detail.source, files: [...detail.source.files].reverse() } }
  expect(await view.organize(reordered, 12, signal)).toMatchObject({ page: 12, version: 2 })
  expect(load.mock.calls[1]![0]).toBe(detail.files[0]!.fileId)
  expect(view.getPagePreviewAssets(detail.sourceId, 1)).toEqual([])
  expect(view.getPagePreviewAssets(detail.sourceId, 2)).toEqual([])
})

test('organize presents correctly oriented JPEGs and never replaces raw evidence geometry', async () => {
  for (let orientation = 2; orientation <= 8; orientation++) {
    const blob = jpeg(orientation)
    const detail = source([blob], 'image/jpeg')
    const stop = life()
    const view = catalogPreviews(async () => blob, stop.signal)
    decode.mockResolvedValueOnce({ width: 3, height: 2, close })
    await view.prepare(detail)
    const evidence = view.getPagePreviewAssets(detail.sourceId, 1)
    const width = orientation >= 5 ? 2 : 3
    const height = orientation >= 5 ? 3 : 2
    decode.mockResolvedValueOnce({ width, height, close })
    const request = life()
    const selected = await view.organize(detail, 1, request.signal)
    expect(selected).toMatchObject({ rawWidth: width, rawHeight: height, orientation: 1 })
    expect(await issue.mock.calls.at(-1)![0].text()).toContain('Exif')
    expect(selected!.imageUrl).not.toBe(evidence[0]!.imageUrl)
    request.abort()
    expect(revoke).toHaveBeenLastCalledWith(selected!.imageUrl)
    expect(view.getPagePreviewAssets(detail.sourceId, 1)).toEqual(evidence)
    expect(evidence[0]).toMatchObject({ rawWidth: 3, rawHeight: 2, orientation })
    expect(revoke).not.toHaveBeenCalledWith(evidence[0]!.imageUrl)
    stop.abort()
    expect(revoke).toHaveBeenLastCalledWith(evidence[0]!.imageUrl)
  }
})

test('organize rejects wrong decoded orientation, malformed and oversized files', async () => {
  const blob = jpeg(6)
  const load = vi.fn<Load>().mockResolvedValue(blob)
  const view = catalogPreviews(load, life().signal)
  const { signal } = life()
  const huge = new Blob([new Uint8Array(12 * 1024 * 1024 + 1)], type)
  expect(await view.organize(source([huge]), 1, signal)).toBeNull()
  expect(await view.organize(source([png], 'image/svg+xml'), 1, signal)).toBeNull()
  expect(load).not.toHaveBeenCalled()
  decode.mockResolvedValueOnce({ width: 3, height: 2, close })
  expect(await view.organize(source([blob], 'image/jpeg'), 1, signal)).toBeNull()
  expect(await view.organize(source([blob]), 1, signal)).toBeNull()
  expect(close).toHaveBeenCalledOnce()
  expect(issue).not.toHaveBeenCalled()
})

test('a rolling selection shares the final slot with seven evidence pages without exhausting it', async () => {
  const detail = source(Array<Blob>(7).fill(png))
  const other = source(Array<Blob>(20).fill(png))
  const stop = life()
  const load = vi.fn<Load>().mockResolvedValue(png)
  const view = catalogPreviews(load, stop.signal)
  await view.prepare(detail)
  const evidence = view.getPagePreviewAssets(detail.sourceId, 1)
  const selection = life()
  expect(await view.organize(detail, 2, selection.signal)).toBe(evidence[1])
  expect(load).toHaveBeenCalledTimes(7)
  let previous: string | undefined
  for (let page = 1; page <= 20; page++) {
    const selected = await view.organize(other, page, selection.signal)
    expect(selected).toMatchObject({ page, version: 1 })
    if (previous) expect(revoke).toHaveBeenLastCalledWith(previous)
    previous = selected!.imageUrl
    expect(issue.mock.calls.length - revoke.mock.calls.length).toBe(8)
  }
  selection.abort()
  expect(revoke).toHaveBeenCalledTimes(20)
  expect(view.getPagePreviewAssets(detail.sourceId, 1)).toEqual(evidence)
  for (const asset of evidence) expect(revoke).not.toHaveBeenCalledWith(asset.imageUrl)
  stop.abort()
  expect(revoke.mock.calls.length).toBe(issue.mock.calls.length)
})

test('replacing an in-flight page suppresses a late ignored cancellation', async () => {
  const detail = source([png, png])
  const stop = life()
  let begin!: () => void, release!: (blob: Blob) => void
  const started = new Promise<void>(resolve => { begin = resolve })
  const waiting = new Promise<Blob>(resolve => { release = resolve })
  const load = vi.fn<Load>().mockImplementationOnce(() => {
    begin()
    return waiting
  }).mockResolvedValue(png)
  const view = catalogPreviews(load, stop.signal)
  const first = life()
  const left = view.organize(detail, 1, first.signal)
  await started
  const right = view.organize(detail, 2, life().signal)
  expect(load.mock.calls[0]![3].aborted).toBe(true)
  release(png)
  await expect(left).rejects.toMatchObject({ name: 'AbortError' })
  expect(await right).toMatchObject({ page: 2 })
  first.abort()
  expect(issue).toHaveBeenCalledOnce()
  expect(revoke).not.toHaveBeenCalled()
  stop.abort()
  expect(revoke).toHaveBeenCalledOnce()
})
