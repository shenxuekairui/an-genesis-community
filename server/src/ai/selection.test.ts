import sharp from 'sharp'
import { expect, test } from 'vitest'
import type { Locator } from '../../../contracts/records.ts'
import { selectPage, selectText } from './selection.ts'

const page = { kind: 'page', page: 2 } as const
const region = { kind: 'region', page: 2, x: 0.1875, y: 0.25, w: 0.625, h: 0.5 } as const
const marker = 'SYNTHETIC-PRIVATE-METADATA'
const signal = new AbortController().signal

function rgb(...indices: number[]) {
  return Buffer.from(indices.flatMap(i => [i * 3 + 1, 255 - i * 2, 120 + i]))
}

async function grid() {
  const data = rgb(...Array.from({ length: 48 }, (_, i) => i))
  return sharp(data, { raw: { width: 8, height: 6, channels: 3 } }).png().toBuffer()
}

async function expectPixels(output: Buffer, width: number, height: number, expected: Buffer) {
  const image = sharp(output)
  const meta = await image.metadata()
  expect(meta).toMatchObject({ format: 'png', width, height, channels: 3, hasAlpha: false, space: 'srgb' })
  for (const field of ['orientation', 'exif', 'icc', 'xmp', 'iptc'] as const) {
    expect(meta[field]).toBeUndefined()
  }
  expect(output.includes(marker)).toBe(false)
  expect(await image.raw().toBuffer()).toEqual(expected)
}

test('text uses half-open code point offsets without trimming or normalizing the selected fragment', () => {
  const text = '甲🧪 e\u0301\r\n乙'
  expect(selectText(text, { kind: 'text', start: 1, end: 2 })).toBe('🧪')
  expect(selectText(text, { kind: 'text', start: 2, end: 7 })).toBe(' e\u0301\r\n')
  expect(selectText(text, { kind: 'text', start: 4, end: 5 })).toBe('\u0301')
  expect(selectText(text, { kind: 'text', start: 7, end: 8 })).toBe('乙')
})

test('text refuses malformed Unicode, invalid ranges and mismatched locators', () => {
  for (const text of ['\ud800甲', '甲\udfff', '甲\ud800乙']) {
    expect(() => selectText(text, { kind: 'text', start: 0, end: 1 })).toThrow()
  }
  for (const [start, end] of [[-1, 1], [1, 1], [2, 1], [0, 3], [0.5, 1], [0, 1.5], [NaN, 1]] as const) {
    expect(() => selectText('🧪甲', { kind: 'text', start, end })).toThrow()
  }
  expect(() => selectText('甲', page)).toThrow()
})

test('fractional edges exclude every pixel that is only partly inside the region', async () => {
  const image = await grid()
  const original = Buffer.from(image)
  const output = await selectPage(image, 2, region, signal)
  // The bounds in display pixels are [1.5, 6.5) by [1.5, 4.5).
  await expectPixels(output, 4, 2, rgb(18, 19, 20, 21, 26, 27, 28, 29))
  expect(image).toEqual(original)
})

test('decimal bounds exclude near-integer overshoots on both axes without losing exact pixels', async () => {
  const pixels = rgb(...Array.from({ length: 100 }, (_, i) => i))
  for (const [x, w, start, end] of [
    [0.2, 0.7999999999999999, 20, 99], [0.1, 0.19999999999999998, 10, 29],
    [0.14, 0.36, 14, 50], [0, 0.58, 0, 58], [1e-9, 0.1, 1, 10],
  ] as const) {
    const expected = pixels.subarray(start * 3, end * 3)
    for (const vertical of [true, false]) {
      const width = vertical ? 1 : 100, height = vertical ? 100 : 1
      const input = await sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer()
      const bounds = vertical ? { x: 0, y: x, w: 1, h: w } : { x, y: 0, w, h: 1 }
      const selected = await selectPage(input, 2, { ...region, ...bounds }, signal)
      await expectPixels(selected, vertical ? 1 : end - start, vertical ? end - start : 1, expected)
    }
  }
})

test('a locator accessor cannot expand an approved range or page', async () => {
  let reads = 0
  expect(() => selectText('OK PRIVATE', { kind: 'text', start: 0, get end() { return ++reads === 1 ? 2 : 10 } })).toThrow()
  await expect(selectPage(await grid(), 2, { ...region, get w() { reads++; return 1 } }, signal))
    .rejects.toThrow('INVALID_SELECTION')
  expect(reads).toBe(0)
})

test('orientation 6 is applied before choosing pixels, and full pages and crops both lose private metadata', async () => {
  const bytes = await sharp(rgb(0, 1, 2, 3, 4, 5, 6, 7), { raw: { width: 4, height: 2, channels: 3 } })
    .withMetadata({ orientation: 6 })
    .withExifMerge({ IFD0: { Artist: marker } })
    .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/">' + marker + '</x:xmpmeta>')
    .png().toBuffer()
  const meta = await sharp(bytes).metadata()
  expect(meta.orientation).toBe(6)
  expect(meta.exif?.includes(marker)).toBe(true)
  expect(meta.xmp?.includes(marker)).toBe(true)
  expect(meta.icc).toBeDefined()
  await expectPixels(await selectPage(bytes, 2, page, signal), 2, 4, rgb(4, 0, 5, 1, 6, 2, 7, 3))
  const crop = { ...region, x: 0, y: 0.25, w: 0.5, h: 0.5 }
  await expectPixels(await selectPage(bytes, 2, crop, signal), 1, 2, rgb(5, 6))
})

test('white compositing eliminates hidden RGB and correctly blends partially transparent pixels', async () => {
  const rgba = Buffer.from([17, 33, 55, 0, 255, 0, 0, 128, 0, 0, 0, 255])
  const bytes = await sharp(rgba, { raw: { width: 3, height: 1, channels: 4 } }).png().toBuffer()
  expect(await sharp(bytes).raw().toBuffer()).toEqual(rgba)
  const output = await selectPage(bytes, 2, page, signal)
  await expectPixels(output, 3, 1, Buffer.from([255, 255, 255, 255, 127, 127, 0, 0, 0]))
})

test('rejects wrong pages, invalid or empty regions and unreadable images without returning a full page', async () => {
  const image = await grid()
  const invalid: Locator[] = [
    { ...page, page: 1 }, { ...region, page: 3 }, { kind: 'text', start: 0, end: 1 },
    { kind: 'cell', sheet: 'A', row: 1, column: 1 }, { ...region, x: -0.01 }, { ...region, y: NaN },
    { ...region, w: 0 }, { ...region, h: -0.1 }, { ...region, x: 0.5 }, { ...region, y: 0.6 },
    { ...region, w: 0.125 }, { ...region, h: 0.15 },
  ]
  for (const selection of invalid) await expect(selectPage(image, 2, selection, signal)).rejects.toThrow()
  await expect(selectPage(image, 0, { ...page, page: 0 }, signal)).rejects.toThrow()
  for (const data of [Buffer.alloc(0), Buffer.from('invalid'), image.subarray(0, 22)]) {
    await expect(selectPage(data, 2, page, signal)).rejects.toThrow()
  }
})

test('pre-cancelled and in-flight selections never return bytes', async () => {
  const image = await grid()
  await expect(selectPage(image, 2, page, AbortSignal.abort())).rejects.toThrow()
  const controller = new AbortController()
  const pending = selectPage(image, 2, region, controller.signal)
  controller.abort()
  await expect(pending).rejects.toThrow()
})
