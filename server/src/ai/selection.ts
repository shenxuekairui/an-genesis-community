import { isUint8Array } from 'node:util/types'
import { Check } from '@sinclair/typebox/value'
import sharp from 'sharp'
import { pixelRange } from '../../../contracts/selected-region.ts'
import { sourceRef, type Locator } from '../../../contracts/records.ts'

function invalid(): never { throw new Error('INVALID_SELECTION') }

function pin(input: Locator): Locator {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid()
  const snapshot: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key)
    if (typeof key !== 'string' || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) invalid()
    snapshot[key] = descriptor.value
  }
  if (!Check(sourceRef.properties.locator, snapshot)) invalid()
  return snapshot
}

// K3 offsets count Unicode code points. Preserve line breaks and whitespace.
export function selectText(text: string, selection: Locator): string {
  const pinned = pin(selection)
  if (typeof text !== 'string' || /[\u0000\ud800-\udfff]/u.test(text) ||
      pinned.kind !== 'text') invalid()
  const { start, end } = pinned
  if (start >= end || end > text.length) invalid()
  let offset = 0
  let position = 0
  let begin = 0
  for (const point of text) {
    if (position === start) begin = offset
    offset += point.length
    if (++position === end) return text.slice(begin, offset)
  }
  return invalid()
}

// Only a single raster, never a path, URL, vector or document. PNG decoders
// may report only the default frame of an animation even when acTL is present.
function formatOf(data: Buffer) {
  if (data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpeg'
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  if (!data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) invalid()
  for (let offset = 8; offset + 12 <= data.length;) {
    const chunk = data.toString('latin1', offset + 4, offset + 8)
    if (chunk === 'acTL') invalid()
    if (chunk === 'IEND') return 'png'
    offset += 12 + data.readUInt32BE(offset)
  }
  return invalid()
}

type Page = Extract<Locator, { kind: 'page' | 'region' }>
function bounds(selection: Page, width: number, height: number) {
  if (selection.kind === 'page') return { left: 0, top: 0, width, height }
  const { x, y, w, h } = selection
  const a = pixelRange(x, w, width), b = pixelRange(y, h, height)
  if (!a || !b || a.end <= a.first || b.end <= b.first) invalid()
  return { left: a.first, top: b.first, width: a.end - a.first, height: b.end - b.first }
}

// The host must resolve an authorized immutable source version and its page
// before calling. This only derives preview bytes, never permission to send.
export async function selectPage(bytes: Uint8Array, page: number, selection: Locator, signal: AbortSignal) {
  try {
    signal.throwIfAborted()
    const pinned = pin(selection)
    if (!isUint8Array(bytes) || bytes.byteLength > 100 * 1024 * 1024 ||
        (pinned.kind !== 'page' && pinned.kind !== 'region') || pinned.page !== page) invalid()
    const input = Buffer.from(bytes)
    const format = formatOf(input)
    const image = sharp(input, { limitInputPixels: 40_000_000, failOn: 'warning' })
    const metadata = await image.metadata()
    signal.throwIfAborted()
    if (metadata.format !== format || (metadata.pages ?? 1) !== 1) invalid()
    const { width, height } = metadata.autoOrient
    const region = bounds(pinned, width, height)
    // Start a fresh encoder from selected RGB pixels only. Neither EXIF
    // thumbnails nor hidden RGB values under transparent pixels survive.
    const { data, info } = await image.autoOrient().extract(region).flatten({ background: '#fff' })
      .toColourspace('srgb').raw().toBuffer({ resolveWithObject: true })
    signal.throwIfAborted()
    if (info.width !== region.width || info.height !== region.height || info.channels !== 3) invalid()
    const result = await sharp(data, { raw: { width: info.width, height: info.height, channels: 3 } })
      .png().toBuffer()
    signal.throwIfAborted()
    return result
  } catch {
    throw new Error(signal.aborted ? 'SELECTION_CANCELLED' : 'INVALID_SELECTION')
  }
}
