import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { expect, test } from 'vitest'
import type { ModelOption, PreviewRequest, SelectedSource } from '../../../contracts/model-preview.ts'
import { renderSelections } from './render.ts'

const model: ModelOption = { modelId: 'local', service: '本地', name: '合成', text: true, vision: true }
const signal = new AbortController().signal
const text = { kind: 'text', text: '甲🧪 乙PRIVATE_TEXT' } as const

function scope(): PreviewRequest {
  return {
    modelId: model.modelId, context: ' 仅本次明确选定的上下文 ',
    targetVersions: [{ recordId: randomUUID(), version: 2 }],
    sourceRefs: [
      { sourceId: randomUUID(), version: 3, locator: { kind: 'text', start: 1, end: 4 } },
      { sourceId: randomUUID(), version: 2, locator: { kind: 'region', page: 2, x: 0.25, y: 0, w: 0.5, h: 1 } },
    ],
  }
}

async function picture() {
  const bytes = await sharp(Buffer.from([201, 0, 0, 1, 2, 3, 4, 5, 6, 202, 0, 0]),
    { raw: { width: 4, height: 1, channels: 3 } })
    .withExifMerge({ IFD0: { Artist: 'PRIVATE_ARTIST' } }).png().toBuffer()
  return { kind: 'image' as const, page: 2, bytes }
}

test('K6 freezes the selected code points, ordered pins, exact pixels and explicit context before an async read', async () => {
  const request = scope(), pinned = structuredClone(request)
  const seen: SelectedSource[] = []
  const image = await picture()
  const output = await renderSelections(request, model, async (ref, cancellation) => {
    expect(cancellation).toBe(signal)
    seen.push(structuredClone(ref))
    if (seen.length === 1) {
      request.sourceRefs[0]!.locator = { kind: 'text', start: 0, end: 16 }
      request.sourceRefs[1]!.locator = { kind: 'page', page: 2 }
      request.context = 'PRIVATE_CONTEXT'
      return text
    }
    return image
  }, signal)
  expect(seen).toEqual(pinned.sourceRefs)
  expect(output).toEqual({ context: pinned.context, items: [
    { kind: 'text', text: '🧪 乙' }, { kind: 'image', pngBase64: expect.any(String) },
  ] })
  const item = output.items[1]!
  if (item.kind !== 'image') throw new Error('expected image')
  const png = Buffer.from(item.pngBase64, 'base64')
  expect(png.includes('PRIVATE_ARTIST')).toBe(false)
  const decoded = sharp(png)
  expect(await decoded.metadata()).toMatchObject({ width: 2, height: 1, format: 'png' })
  expect(await decoded.raw().toBuffer()).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]))
})

test('wrong model, missing capability, mismatched page and mismatched source kind cannot produce a preview', async () => {
  const request = scope(), image = await picture()
  request.sourceRefs.shift()
  for (const wrong of [{ ...model, modelId: 'other' }, { ...model, vision: false }]) {
    await expect(renderSelections(request, wrong, async () => image, signal)).rejects.toThrow(/^INVALID_PREVIEW$/)
  }
  await expect(renderSelections(request, model, async () => ({ ...image, page: 1 }), signal))
    .rejects.toThrow(/^INVALID_PREVIEW$/)
  await expect(renderSelections(request, model, async () => text, signal)).rejects.toThrow(/^INVALID_PREVIEW$/)
})

test('an accessor cannot expand a selection, and source errors are sanitized', async () => {
  const request = scope()
  let reads = 0
  request.sourceRefs.pop()
  request.sourceRefs[0]!.locator = { kind: 'text', start: 1, get end() { reads++; return 16 } }
  await expect(renderSelections(request, model, async () => text, signal)).rejects.toThrow(/^INVALID_PREVIEW$/)
  expect(reads).toBe(0)
  await expect(renderSelections(scope(), model, async () => { throw new Error('PRIVATE_PATH') }, signal))
    .rejects.toThrow(/^INVALID_PREVIEW$/)
})

test('abort prevents subsequent reads and discards a late return without exposing the cancellation reason', async () => {
  const controller = new AbortController()
  let reads = 0
  const read = async () => {
    reads++
    controller.abort(new Error('PRIVATE_CANCEL'))
    return text
  }
  await expect(renderSelections(scope(), model, read, controller.signal)).rejects.toThrow(/^PREVIEW_CANCELLED$/)
  await expect(renderSelections(scope(), model, read, controller.signal)).rejects.toThrow(/^PREVIEW_CANCELLED$/)
  expect(reads).toBe(1)
})

test('preview checks the final crop and counts images, not all material, for the DeepSeek size limit', async () => {
  const flash = { ...model, modelId: 'deepseek-flash' }
  const image = await sharp({ create: { width: 8200, height: 2, channels: 3, background: 'white' } }).png().toBuffer()
  const selected = (index: number, fraction: number): SelectedSource => ({
    sourceId: randomUUID(), version: 1, locator: { kind: 'region', page: index + 1, x: 0, y: 0, w: fraction, h: 1 },
  })
  const render = (count: number, fraction: number) => renderSelections({
    modelId: flash.modelId, targetVersions: [], context: '',
    sourceRefs: [scope().sourceRefs[0]!, ...Array.from({ length: count }, (_, i) => selected(i, fraction))],
  }, flash, async ref => ref.locator.kind === 'text' ? text : { kind: 'image', page: ref.locator.page, bytes: image }, signal)
  await expect(render(1, 1)).rejects.toThrow('INVALID_PREVIEW')
  const visible = await render(14, 0.5)
  expect(visible.items).toHaveLength(15)
  const crop = visible.items[1]!
  if (crop.kind !== 'image') throw new Error('missing crop')
  expect(await sharp(Buffer.from(crop.pngBase64, 'base64')).metadata()).toMatchObject({ width: 4100, height: 2 })
  await expect(render(15, 0.5)).rejects.toThrow('INVALID_PREVIEW')
  expect((await render(15, 0.25)).items).toHaveLength(16)
})
