import { Check } from '@sinclair/typebox/value'
import type { CreateSource } from '../../contracts/core.ts'
import { sourceRef as sourceRefSchema, type Locator, type SourceRef } from '../../contracts/records.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import type {
  EvidenceResult,
  ExifOrientation,
  ImageDimensions,
  NormalizedPoint,
  NormalizedRect,
  PixelRect,
  TextLocatorExcerpt,
  Utf16Range,
} from './types.ts'

export const MAX_LOCATOR_INT = 2147483647
export const EXIF_ORIENTATIONS = [1, 2, 3, 4, 5, 6, 7, 8] as const

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SHA256_HEX_RE = /^[a-f0-9]{64}$/
const A1_ADDRESS_RE = /^([A-Za-z]{1,7})([1-9][0-9]{0,9})$/
const COORD_EPSILON = 1e-12

const FLOAT64_BUF = new ArrayBuffer(8)
const FLOAT64_VIEW = new DataView(FLOAT64_BUF)

function nextFloat64Up(value: number): number {
  if (!Number.isFinite(value)) return value
  if (value === 0) return Number.MIN_VALUE
  FLOAT64_VIEW.setFloat64(0, value, false)
  const bits = FLOAT64_VIEW.getBigUint64(0, false)
  const nextBits = value > 0 ? bits + 1n : bits - 1n
  FLOAT64_VIEW.setBigUint64(0, nextBits, false)
  return FLOAT64_VIEW.getFloat64(0, false)
}

function nextFloat64Down(value: number): number {
  if (!Number.isFinite(value)) return value
  if (value === 0) return -Number.MIN_VALUE
  FLOAT64_VIEW.setFloat64(0, value, false)
  const bits = FLOAT64_VIEW.getBigUint64(0, false)
  const nextBits = value > 0 ? bits - 1n : bits + 1n
  FLOAT64_VIEW.setBigUint64(0, nextBits, false)
  return FLOAT64_VIEW.getFloat64(0, false)
}

/**
 * Encodes a pixel interval [startPx, endPx) on integer dimension `dim` into normalized [x, x + w].
 * For integer pixel intervals, applies minimal IEEE-754 1-ULP nudges so pure C01 inward rounding
 * (Math.ceil(x * dim) === startPx && Math.floor((x + w) * dim) === endPx) round-trips losslessly
 * without altering conservative inward rounding on arbitrary fractional regions.
 */
function encodePixelIntervalToNormalized(
  startPx: number,
  endPx: number,
  dim: number,
): { readonly x: number, readonly w: number } {
  if (!Number.isSafeInteger(startPx) || !Number.isSafeInteger(endPx)) {
    const x = startPx / dim
    let w = (endPx - startPx) / dim
    if (x + w > 1) {
      w = 1 - x
      while (x + w > 1 && w > 0) {
        w = nextFloat64Down(w)
      }
    }
    return { x, w }
  }

  let x = startPx / dim
  while (x > 0 && x * dim > startPx) {
    x = nextFloat64Down(x)
  }

  let end = endPx === dim ? 1 : endPx / dim
  while (end < 1 && end * dim < endPx) {
    end = nextFloat64Up(end)
  }

  let w = end - x
  while ((x + w) * dim < endPx && x + w < 1) {
    const bumped = nextFloat64Up(w)
    if (x + bumped > 1) break
    w = bumped
  }
  if (x + w > 1) {
    w = 1 - x
    while (x + w > 1 && w > 0) {
      w = nextFloat64Down(w)
    }
  }
  return { x, w }
}

export function isValidUuidV4(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4_RE.test(value)
}

export function isValidPositiveInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_LOCATOR_INT
  )
}

export function isValidExifOrientation(value: unknown): value is ExifOrientation {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 8
  )
}

export function findForbiddenUnicode(value: string): 'nul' | 'lone_surrogate' | null {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code === 0x0000) return 'nul'
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return 'lone_surrogate'
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return 'lone_surrogate'
    }
  }
  return null
}

export function countCodePoints(value: string): number {
  let count = 0
  for (const _ of value) {
    count += 1
  }
  return count
}

function fail<T>(
  code: Extract<EvidenceResult<T>, { ok: false }>['code'],
  message: string,
): EvidenceResult<T> {
  return { ok: false, code, message }
}

function clampUnitEdge(value: number): number {
  if (Math.abs(value) <= COORD_EPSILON) return 0
  if (Math.abs(value - 1) <= COORD_EPSILON) return 1
  return value
}

export function isValidNormalizedRect(rect: NormalizedRect): boolean {
  const { x, y, w, h } = rect
  if (![x, y, w, h].every(Number.isFinite)) return false
  if (x < 0 || y < 0 || x >= 1 || y >= 1) return false
  if (w <= 0 || h <= 0) return false
  if (x + w > 1 || y + h > 1) return false
  return true
}

// --- Unicode code-point text locator engine (strictly code points, never UTF-16 units) ---

export function createTextLocator(
  start: number,
  end: number,
): EvidenceResult<Extract<Locator, { kind: 'text' }>> {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end > MAX_LOCATOR_INT ||
    start >= end
  ) {
    return fail('TEXT_RANGE_OUT_OF_BOUNDS', '文本定位区间须为有效左闭右开码点区间（0 <= start < end）。')
  }
  const locator: Extract<Locator, { kind: 'text' }> = { kind: 'text', start, end }
  if (!Check(sourceRefSchema.properties.locator, locator)) {
    return fail('INVALID_LOCATOR_SCHEMA', '文本定位结构未通过 K3 契约校验。')
  }
  return { ok: true, value: locator }
}

export function utf16RangeToTextLocator(
  text: string,
  utf16Start: number,
  utf16End: number,
): EvidenceResult<Extract<Locator, { kind: 'text' }>> {
  if (typeof text !== 'string' || findForbiddenUnicode(text) !== null) {
    return fail('FORBIDDEN_UNICODE', '原文包含非法空字符或孤立代理码元，无法建立码点定位。')
  }
  if (
    !Number.isSafeInteger(utf16Start) ||
    !Number.isSafeInteger(utf16End) ||
    utf16Start < 0 ||
    utf16End > text.length ||
    utf16Start >= utf16End
  ) {
    return fail('TEXT_RANGE_OUT_OF_BOUNDS', '选区 UTF-16 起止位置越界或为空。')
  }

  let offset = 0
  let cpIndex = 0
  let startCp: number | null = null
  let endCp: number | null = null

  for (const cp of text) {
    if (offset === utf16Start) startCp = cpIndex
    offset += cp.length
    cpIndex += 1
    if (offset === utf16End) {
      endCp = cpIndex
      break
    }
  }

  if (startCp === null || endCp === null) {
    return fail('UTF16_SURROGATE_BOUNDARY', '选区边界落在了代理对字符中间，不能截断表情或扩展 Unicode 字符。')
  }

  return createTextLocator(startCp, endCp)
}

export function textLocatorToUtf16Range(
  text: string,
  locator: Extract<Locator, { kind: 'text' }>,
): EvidenceResult<Utf16Range> {
  if (typeof text !== 'string' || findForbiddenUnicode(text) !== null) {
    return fail('FORBIDDEN_UNICODE', '原文包含非法空字符或孤立代理码元，无法解析码点定位。')
  }
  const checked = createTextLocator(locator.start, locator.end)
  if (!checked.ok) return checked

  let offset = 0
  let cpIndex = 0
  let utf16Start: number | null = null
  let utf16End: number | null = null

  for (const cp of text) {
    if (cpIndex === locator.start) utf16Start = offset
    offset += cp.length
    cpIndex += 1
    if (cpIndex === locator.end) {
      utf16End = offset
      break
    }
  }

  if (utf16Start === null || utf16End === null) {
    return fail('TEXT_RANGE_OUT_OF_BOUNDS', '文本定位码点区间超出原文实际长度。')
  }

  return { ok: true, value: { start: utf16Start, end: utf16End } }
}

export function extractTextLocatorExcerpt(
  text: string,
  locator: Extract<Locator, { kind: 'text' }>,
  contextCodePoints = 16,
): EvidenceResult<TextLocatorExcerpt> {
  const utf16Res = textLocatorToUtf16Range(text, locator)
  if (!utf16Res.ok) return utf16Res

  const safeContext =
    Number.isSafeInteger(contextCodePoints) && contextCodePoints > 0 ? contextCodePoints : 0

  const cpOffsets: number[] = [0]
  let offset = 0
  for (const cp of text) {
    offset += cp.length
    cpOffsets.push(offset)
  }
  const totalCodePoints = cpOffsets.length - 1
  const beforeStartCp = Math.max(0, locator.start - safeContext)
  const afterEndCp = Math.min(totalCodePoints, locator.end + safeContext)

  const beforeStartUtf16 = cpOffsets[beforeStartCp]!
  const afterEndUtf16 = cpOffsets[afterEndCp]!

  return {
    ok: true,
    value: {
      locator: { kind: 'text', start: locator.start, end: locator.end },
      text: text.slice(utf16Res.value.start, utf16Res.value.end),
      utf16Range: utf16Res.value,
      codePointCount: locator.end - locator.start,
      totalCodePoints,
      beforeContext: text.slice(beforeStartUtf16, utf16Res.value.start),
      afterContext: text.slice(utf16Res.value.end, afterEndUtf16),
    },
  }
}

// --- Page & EXIF-oriented normalized region engine (all 8 EXIF orientations 1..8) ---

export function createPageLocator(page: number): EvidenceResult<Extract<Locator, { kind: 'page' }>> {
  if (!isValidPositiveInt(page)) {
    return fail('PAGE_OUT_OF_RANGE', '页码须为从 1 开始的正整数。')
  }
  return { ok: true, value: { kind: 'page', page } }
}

export function createRegionLocator(
  page: number,
  x: number,
  y: number,
  w: number,
  h: number,
): EvidenceResult<Extract<Locator, { kind: 'region' }>> {
  if (!isValidPositiveInt(page)) {
    return fail('PAGE_OUT_OF_RANGE', '区域定位页码须为从 1 开始的正整数。')
  }
  const rect: NormalizedRect = {
    x: Object.is(x, -0) ? 0 : x,
    y: Object.is(y, -0) ? 0 : y,
    w: Object.is(w, -0) ? 0 : w,
    h: Object.is(h, -0) ? 0 : h,
  }
  if (!isValidNormalizedRect(rect)) {
    return fail('INVALID_REGION_BOUNDS', '归一化区域须满足 0 <= x,y < 1、w,h > 0 且 x+w <= 1、y+h <= 1。')
  }
  const locator: Extract<Locator, { kind: 'region' }> = {
    kind: 'region',
    page,
    x: rect.x,
    y: rect.y,
    w: rect.w,
    h: rect.h,
  }
  if (!Check(sourceRefSchema.properties.locator, locator)) {
    return fail('INVALID_LOCATOR_SCHEMA', '区域定位未通过 K3 契约校验。')
  }
  return { ok: true, value: locator }
}

export function getOrientedImageDimensions(
  rawWidth: number,
  rawHeight: number,
  orientation: ExifOrientation = 1,
): EvidenceResult<ImageDimensions> {
  if (!isValidExifOrientation(orientation)) {
    return fail('INVALID_ORIENTATION', 'EXIF 方向值须为 1 至 8 的整数。')
  }
  if (!isValidPositiveInt(rawWidth) || !isValidPositiveInt(rawHeight)) {
    return fail('INVALID_DIMENSIONS', '图像宽高须为正整数像素。')
  }
  if (orientation >= 5) {
    return { ok: true, value: { width: rawHeight, height: rawWidth } }
  }
  return { ok: true, value: { width: rawWidth, height: rawHeight } }
}

/**
 * Maps a normalized point (u, v) in displayed/oriented top-left space to raw stored image space.
 * Verified against all 8 EXIF orientations (matching sharp autoOrient / C01 selection-orientation).
 */
export function orientedPointToRawPoint(
  u: number,
  v: number,
  orientation: ExifOrientation = 1,
): EvidenceResult<NormalizedPoint> {
  if (!isValidExifOrientation(orientation)) {
    return fail('INVALID_ORIENTATION', 'EXIF 方向值须为 1 至 8 的整数。')
  }
  if (!Number.isFinite(u) || !Number.isFinite(v) || u < 0 || u > 1 || v < 0 || v > 1) {
    return fail('INVALID_REGION_BOUNDS', '归一化坐标须落在 [0, 1] 闭区间内。')
  }
  let rx: number
  let ry: number
  switch (orientation) {
    case 1:
      rx = u
      ry = v
      break
    case 2:
      rx = 1 - u
      ry = v
      break
    case 3:
      rx = 1 - u
      ry = 1 - v
      break
    case 4:
      rx = u
      ry = 1 - v
      break
    case 5:
      rx = v
      ry = u
      break
    case 6:
      rx = v
      ry = 1 - u
      break
    case 7:
      rx = 1 - v
      ry = 1 - u
      break
    case 8:
      rx = 1 - v
      ry = u
      break
  }
  return { ok: true, value: { x: clampUnitEdge(rx), y: clampUnitEdge(ry) } }
}

/**
 * Inverse mapping: converts a normalized point (rx, ry) in raw stored image space
 * into displayed/oriented top-left space (where K3 region locators live).
 */
export function rawPointToOrientedPoint(
  rx: number,
  ry: number,
  orientation: ExifOrientation = 1,
): EvidenceResult<NormalizedPoint> {
  if (!isValidExifOrientation(orientation)) {
    return fail('INVALID_ORIENTATION', 'EXIF 方向值须为 1 至 8 的整数。')
  }
  if (!Number.isFinite(rx) || !Number.isFinite(ry) || rx < 0 || rx > 1 || ry < 0 || ry > 1) {
    return fail('INVALID_REGION_BOUNDS', '归一化坐标须落在 [0, 1] 闭区间内。')
  }
  let u: number
  let v: number
  switch (orientation) {
    case 1:
      u = rx
      v = ry
      break
    case 2:
      u = 1 - rx
      v = ry
      break
    case 3:
      u = 1 - rx
      v = 1 - ry
      break
    case 4:
      u = rx
      v = 1 - ry
      break
    case 5:
      u = ry
      v = rx
      break
    case 6:
      u = 1 - ry
      v = rx
      break
    case 7:
      u = 1 - ry
      v = 1 - rx
      break
    case 8:
      u = ry
      v = 1 - rx
      break
  }
  return { ok: true, value: { x: clampUnitEdge(u), y: clampUnitEdge(v) } }
}

function transformNormalizedRect(
  rect: NormalizedRect,
  orientation: ExifOrientation,
  pointMapper: (a: number, b: number, o: ExifOrientation) => EvidenceResult<NormalizedPoint>,
): EvidenceResult<NormalizedRect> {
  if (!isValidExifOrientation(orientation)) {
    return fail('INVALID_ORIENTATION', 'EXIF 方向值须为 1 至 8 的整数。')
  }
  if (!isValidNormalizedRect(rect)) {
    return fail('INVALID_REGION_BOUNDS', '归一化区域越界或面积为零。')
  }
  const p1 = pointMapper(rect.x, rect.y, orientation)
  const p2 = pointMapper(rect.x + rect.w, rect.y + rect.h, orientation)
  if (!p1.ok) return p1
  if (!p2.ok) return p2

  const minX = clampUnitEdge(Math.min(p1.value.x, p2.value.x))
  const maxX = clampUnitEdge(Math.max(p1.value.x, p2.value.x))
  const minY = clampUnitEdge(Math.min(p1.value.y, p2.value.y))
  const maxY = clampUnitEdge(Math.max(p1.value.y, p2.value.y))
  let w = clampUnitEdge(maxX - minX)
  let h = clampUnitEdge(maxY - minY)
  if (minX + w > 1 && minX + w <= 1 + COORD_EPSILON) {
    w = 1 - minX
  }
  if (minY + h > 1 && minY + h <= 1 + COORD_EPSILON) {
    h = 1 - minY
  }

  const out: NormalizedRect = { x: minX, y: minY, w, h }
  if (!isValidNormalizedRect(out)) {
    return fail('INVALID_REGION_BOUNDS', '旋转变换后的归一化区域无效。')
  }
  return { ok: true, value: out }
}

export function orientedRegionToRawRegion(
  rect: NormalizedRect,
  orientation: ExifOrientation = 1,
): EvidenceResult<NormalizedRect> {
  return transformNormalizedRect(rect, orientation, orientedPointToRawPoint)
}

export function rawRegionToOrientedRegion(
  rawRect: NormalizedRect,
  orientation: ExifOrientation = 1,
): EvidenceResult<NormalizedRect> {
  return transformNormalizedRect(rawRect, orientation, rawPointToOrientedPoint)
}

export function orientedPixelRectToRegionLocator(
  page: number,
  pixelRect: PixelRect,
  orientedWidth: number,
  orientedHeight: number,
): EvidenceResult<Extract<Locator, { kind: 'region' }>> {
  if (!isValidPositiveInt(orientedWidth) || !isValidPositiveInt(orientedHeight)) {
    return fail('INVALID_DIMENSIONS', '定向图像宽高须为正整数。')
  }
  const { left, top, width, height } = pixelRect
  if (
    ![left, top, width, height].every(Number.isFinite) ||
    left < 0 ||
    top < 0 ||
    width <= 0 ||
    height <= 0 ||
    left + width > orientedWidth ||
    top + height > orientedHeight
  ) {
    return fail('INVALID_REGION_BOUNDS', '像素选区越界或面积为零。')
  }
  const horiz = encodePixelIntervalToNormalized(left, left + width, orientedWidth)
  const vert = encodePixelIntervalToNormalized(top, top + height, orientedHeight)
  return createRegionLocator(page, horiz.x, vert.x, horiz.w, vert.w)
}

export function rawPixelRectToRegionLocator(
  page: number,
  rawRect: PixelRect,
  rawWidth: number,
  rawHeight: number,
  orientation: ExifOrientation = 1,
): EvidenceResult<Extract<Locator, { kind: 'region' }>> {
  if (!isValidExifOrientation(orientation)) {
    return fail('INVALID_ORIENTATION', 'EXIF 方向值须为 1 至 8 的整数。')
  }
  if (!isValidPositiveInt(rawWidth) || !isValidPositiveInt(rawHeight)) {
    return fail('INVALID_DIMENSIONS', '原始图像宽高须为正整数。')
  }
  const { left, top, width, height } = rawRect
  if (
    ![left, top, width, height].every(Number.isFinite) ||
    left < 0 ||
    top < 0 ||
    width <= 0 ||
    height <= 0 ||
    left + width > rawWidth ||
    top + height > rawHeight
  ) {
    return fail('INVALID_REGION_BOUNDS', '原始像素选区越界或面积为零。')
  }

  const orientedDimsRes = getOrientedImageDimensions(rawWidth, rawHeight, orientation)
  if (!orientedDimsRes.ok) return orientedDimsRes

  const rl = left
  const rr = left + width
  const rt = top
  const rb = top + height

  let ol: number
  let or: number
  let ot: number
  let ob: number

  switch (orientation) {
    case 1:
      ol = rl
      or = rr
      ot = rt
      ob = rb
      break
    case 2:
      ol = rawWidth - rr
      or = rawWidth - rl
      ot = rt
      ob = rb
      break
    case 3:
      ol = rawWidth - rr
      or = rawWidth - rl
      ot = rawHeight - rb
      ob = rawHeight - rt
      break
    case 4:
      ol = rl
      or = rr
      ot = rawHeight - rb
      ob = rawHeight - rt
      break
    case 5:
      ol = rt
      or = rb
      ot = rl
      ob = rr
      break
    case 6:
      ol = rawHeight - rb
      or = rawHeight - rt
      ot = rl
      ob = rr
      break
    case 7:
      ol = rawHeight - rb
      or = rawHeight - rt
      ot = rawWidth - rr
      ob = rawWidth - rl
      break
    case 8:
      ol = rt
      or = rb
      ot = rawWidth - rr
      ob = rawWidth - rl
      break
  }

  return orientedPixelRectToRegionLocator(
    page,
    { left: ol, top: ot, width: or - ol, height: ob - ot },
    orientedDimsRes.value.width,
    orientedDimsRes.value.height,
  )
}

/**
 * Computes conservative inward pixel bounds matching C01 server/src/ai/selection.ts:
 * left = ceil(x * W), top = ceil(y * H), right = floor((x + w) * W), bottom = floor((y + h) * H).
 */
export function regionLocatorToOrientedPixelBounds(
  locator: Extract<Locator, { kind: 'region' }>,
  orientedWidth: number,
  orientedHeight: number,
): EvidenceResult<PixelRect> {
  const checked = createRegionLocator(locator.page, locator.x, locator.y, locator.w, locator.h)
  if (!checked.ok) return checked
  if (!isValidPositiveInt(orientedWidth) || !isValidPositiveInt(orientedHeight)) {
    return fail('INVALID_DIMENSIONS', '定向图像宽高须为正整数。')
  }
  const left = Math.ceil(locator.x * orientedWidth)
  const top = Math.ceil(locator.y * orientedHeight)
  const right = Math.floor((locator.x + locator.w) * orientedWidth)
  const bottom = Math.floor((locator.y + locator.h) * orientedHeight)
  if (right <= left || bottom <= top) {
    return fail('REGION_COLLAPSED_PIXELS', '归一化区域过小，未能覆盖至少 1×1 个完整像素。')
  }
  return {
    ok: true,
    value: {
      left,
      top,
      width: right - left,
      height: bottom - top,
    },
  }
}

export function regionLocatorToRawPixelBounds(
  locator: Extract<Locator, { kind: 'region' }>,
  rawWidth: number,
  rawHeight: number,
  orientation: ExifOrientation = 1,
): EvidenceResult<PixelRect> {
  const orientedDimsRes = getOrientedImageDimensions(rawWidth, rawHeight, orientation)
  if (!orientedDimsRes.ok) return orientedDimsRes

  const orientedBoundsRes = regionLocatorToOrientedPixelBounds(
    locator,
    orientedDimsRes.value.width,
    orientedDimsRes.value.height,
  )
  if (!orientedBoundsRes.ok) return orientedBoundsRes

  const ol = orientedBoundsRes.value.left
  const or = ol + orientedBoundsRes.value.width
  const ot = orientedBoundsRes.value.top
  const ob = ot + orientedBoundsRes.value.height

  let rl: number
  let rr: number
  let rt: number
  let rb: number

  switch (orientation) {
    case 1:
      rl = ol
      rr = or
      rt = ot
      rb = ob
      break
    case 2:
      rl = rawWidth - or
      rr = rawWidth - ol
      rt = ot
      rb = ob
      break
    case 3:
      rl = rawWidth - or
      rr = rawWidth - ol
      rt = rawHeight - ob
      rb = rawHeight - ot
      break
    case 4:
      rl = ol
      rr = or
      rt = rawHeight - ob
      rb = rawHeight - ot
      break
    case 5:
      rl = ot
      rr = ob
      rt = ol
      rb = or
      break
    case 6:
      rl = ot
      rr = ob
      rt = rawHeight - or
      rb = rawHeight - ol
      break
    case 7:
      rl = rawWidth - ob
      rr = rawWidth - ot
      rt = rawHeight - or
      rb = rawHeight - ol
      break
    case 8:
      rl = rawWidth - ob
      rr = rawWidth - ot
      rt = ol
      rb = or
      break
  }

  return {
    ok: true,
    value: {
      left: rl,
      top: rt,
      width: rr - rl,
      height: rb - rt,
    },
  }
}

// --- Spreadsheet cell locator engine ---

export function createCellLocator(
  sheet: string,
  row: number,
  column: number,
): EvidenceResult<Extract<Locator, { kind: 'cell' }>> {
  if (typeof sheet !== 'string' || findForbiddenUnicode(sheet) !== null || sheet.trim().length === 0) {
    return fail('INVALID_CELL_COORDINATES', '工作表名称须为非空合法文本，不能包含空字符或孤立代理码元。')
  }
  if (!isValidPositiveInt(row) || !isValidPositiveInt(column)) {
    return fail('INVALID_CELL_COORDINATES', '单元格行号与列号均须为从 1 开始的正整数。')
  }
  const locator: Extract<Locator, { kind: 'cell' }> = {
    kind: 'cell',
    sheet,
    row,
    column,
  }
  if (!Check(sourceRefSchema.properties.locator, locator)) {
    return fail('INVALID_LOCATOR_SCHEMA', '单元格定位未通过 K3 契约校验。')
  }
  return { ok: true, value: locator }
}

export function formatA1CellAddress(row: number, column: number): EvidenceResult<string> {
  if (!isValidPositiveInt(row) || !isValidPositiveInt(column)) {
    return fail('INVALID_CELL_COORDINATES', '单元格行号与列号均须为从 1 开始的正整数。')
  }
  let col = column
  let letters = ''
  while (col > 0) {
    const rem = (col - 1) % 26
    letters = String.fromCharCode(65 + rem) + letters
    col = Math.floor((col - 1) / 26)
  }
  return { ok: true, value: `${letters}${row}` }
}

export function parseA1CellAddress(
  address: string,
): EvidenceResult<{ readonly row: number, readonly column: number }> {
  if (typeof address !== 'string') {
    return fail('INVALID_CELL_COORDINATES', '单元格地址须为形如 B3 的 A1 坐标。')
  }
  const match = A1_ADDRESS_RE.exec(address.trim())
  if (!match) {
    return fail('INVALID_CELL_COORDINATES', '单元格地址格式无效，须为形如 A1 或 AA12 的 1 基坐标。')
  }
  const colLetters = match[1]!.toUpperCase()
  const row = Number(match[2])
  let column = 0
  for (let i = 0; i < colLetters.length; i += 1) {
    column = column * 26 + (colLetters.charCodeAt(i) - 64)
  }
  if (!isValidPositiveInt(row) || !isValidPositiveInt(column)) {
    return fail('INVALID_CELL_COORDINATES', '单元格坐标超出安全正整数范围。')
  }
  return { ok: true, value: { row, column } }
}

// --- Whole-source (no-precision) & SourceRef contract / A05 semantic validation ---

export function cloneLocator(locator: Locator): Locator {
  switch (locator.kind) {
    case 'page':
      return { kind: 'page', page: locator.page }
    case 'region':
      return {
        kind: 'region',
        page: locator.page,
        x: locator.x,
        y: locator.y,
        w: locator.w,
        h: locator.h,
      }
    case 'text':
      return { kind: 'text', start: locator.start, end: locator.end }
    case 'cell':
      return {
        kind: 'cell',
        sheet: locator.sheet,
        row: locator.row,
        column: locator.column,
      }
  }
}

export function cloneSourceRef(ref: SourceRef): SourceRef {
  return {
    sourceId: ref.sourceId,
    version: ref.version,
    ...(ref.locator !== undefined ? { locator: cloneLocator(ref.locator) } : {}),
  }
}

/**
 * Creates a whole-source reference without precision.
 * STRICT RULE: Never fabricates page/region/text/cell coordinates when precision is absent.
 */
export function createWholeSourceRef(
  sourceId: string,
  version: number,
): EvidenceResult<SourceRef> {
  return createSourceRef(sourceId, version, undefined)
}

export function createSourceRef(
  sourceId: string,
  version: number,
  locator?: Locator | undefined,
): EvidenceResult<SourceRef> {
  if (!isValidUuidV4(sourceId)) {
    return fail('INVALID_SOURCE_ID', '来源标识须为合法 UUID v4。')
  }
  if (!isValidPositiveInt(version)) {
    return fail('INVALID_SOURCE_VERSION', '来源版本号须为正整数。')
  }
  let validatedLocator: Locator | undefined
  if (locator !== undefined) {
    switch (locator.kind) {
      case 'page': {
        const res = createPageLocator(locator.page)
        if (!res.ok) return res
        validatedLocator = res.value
        break
      }
      case 'region': {
        const res = createRegionLocator(locator.page, locator.x, locator.y, locator.w, locator.h)
        if (!res.ok) return res
        validatedLocator = res.value
        break
      }
      case 'text': {
        const res = createTextLocator(locator.start, locator.end)
        if (!res.ok) return res
        validatedLocator = res.value
        break
      }
      case 'cell': {
        const res = createCellLocator(locator.sheet, locator.row, locator.column)
        if (!res.ok) return res
        validatedLocator = res.value
        break
      }
      default:
        return fail('INVALID_LOCATOR_SCHEMA', '不支持的片段定位类型。')
    }
  }
  const ref: SourceRef = {
    sourceId,
    version,
    ...(validatedLocator !== undefined ? { locator: validatedLocator } : {}),
  }
  if (!Check(sourceRefSchema, ref)) {
    return fail('INVALID_LOCATOR_SCHEMA', '来源引用未通过 K3 契约校验。')
  }
  return { ok: true, value: ref }
}

/**
 * Validates a Locator against a CreateSource payload, strictly mirroring A05 server/src/records/validation.ts.
 */
export function validateLocatorForSource(
  source: CreateSource,
  locator: Locator,
): EvidenceResult<Locator> {
  if (!Check(sourceRefSchema.properties.locator, locator)) {
    return fail('INVALID_LOCATOR_SCHEMA', '片段定位未通过 K3 契约校验。')
  }

  switch (locator.kind) {
    case 'text': {
      if (source.kind !== 'text') {
        return fail('SOURCE_KIND_MISMATCH', '文本码点定位仅适用于文本类型来源。')
      }
      const checked = textLocatorToUtf16Range(source.text, locator)
      if (!checked.ok) return checked
      return { ok: true, value: cloneLocator(locator) }
    }
    case 'cell': {
      if (source.kind === 'text') {
        return fail('SOURCE_KIND_MISMATCH', '单元格定位仅适用于托管表格或外部位置来源，不能用于纯文本来源。')
      }
      const checked = createCellLocator(locator.sheet, locator.row, locator.column)
      if (!checked.ok) return checked
      return { ok: true, value: checked.value }
    }
    case 'page': {
      if (source.kind !== 'managed') {
        return fail('SOURCE_KIND_MISMATCH', '页定位仅适用于托管多页/图片文件来源。')
      }
      if (!isValidPositiveInt(locator.page) || locator.page > source.files.length) {
        return fail(
          'PAGE_OUT_OF_RANGE',
          `页码 ${locator.page} 超出当前来源版本实际页数（共 ${source.files.length} 页）。`,
        )
      }
      return { ok: true, value: { kind: 'page', page: locator.page } }
    }
    case 'region': {
      if (source.kind !== 'managed') {
        return fail('SOURCE_KIND_MISMATCH', '归一化区域定位仅适用于托管图片/页面文件来源。')
      }
      if (!isValidPositiveInt(locator.page) || locator.page > source.files.length) {
        return fail(
          'PAGE_OUT_OF_RANGE',
          `页码 ${locator.page} 超出当前来源版本实际页数（共 ${source.files.length} 页）。`,
        )
      }
      const checked = createRegionLocator(locator.page, locator.x, locator.y, locator.w, locator.h)
      if (!checked.ok) return checked
      return { ok: true, value: checked.value }
    }
  }
}

/**
 * Validates internal manifest/receipt/version consistency of a SourceDetail, matching K2
 * server/src/sources/service.ts:detail invariants.
 */
export function validateSourceDetailIntegrity(
  detail: SourceDetail,
): EvidenceResult<SourceDetail> {
  if (!isValidUuidV4(detail.sourceId)) {
    return fail('INVALID_SOURCE_ID', '来源详情的 sourceId 不是合法 UUID v4。')
  }
  if (!isValidPositiveInt(detail.version)) {
    return fail('INVALID_SOURCE_VERSION', '来源详情的版本号不是正整数。')
  }
  if (
    detail.parentVersion !== null &&
    (!isValidPositiveInt(detail.parentVersion) || detail.parentVersion >= detail.version)
  ) {
    return fail('INVALID_SOURCE_VERSION', '来源详情的父版本号无效或大于等于当前版本号。')
  }
  if (detail.version === 1 && detail.parentVersion !== null) {
    return fail('INVALID_SOURCE_VERSION', '来源 v1 不应存在父版本号。')
  }

  if (detail.source.kind !== 'managed') {
    if (!Array.isArray(detail.files) || detail.files.length !== 0) {
      return fail('SOURCE_MISMATCH', '非托管来源版本不应携带托管文件槽位回执。')
    }
    return { ok: true, value: detail }
  }

  const manifest = detail.source.files
  const slots = detail.files
  if (
    !Array.isArray(manifest) ||
    !Array.isArray(slots) ||
    manifest.length === 0 ||
    manifest.length !== slots.length
  ) {
    return fail('SOURCE_MISMATCH', '托管来源版本的清单与回执槽位数量不一致或为空。')
  }

  const seenLocalIds = new Set<string>()
  const seenFileIds = new Set<string>()
  for (let i = 0; i < manifest.length; i += 1) {
    const meta = manifest[i]
    const slot = slots[i]
    if (!meta || !slot) {
      return fail('SOURCE_MISMATCH', '托管来源版本存在缺失的文件清单或回执槽位。')
    }
    if (
      !isValidUuidV4(meta.localFileId) ||
      !isValidUuidV4(slot.localFileId) ||
      !isValidUuidV4(slot.fileId)
    ) {
      return fail('SOURCE_MISMATCH', '托管来源版本包含非法的 localFileId 或 fileId。')
    }
    if (slot.localFileId !== meta.localFileId) {
      return fail(
        'SOURCE_MISMATCH',
        `来源 v${detail.version} 第 ${i + 1} 槽位的回执 localFileId 与清单不一致。`,
      )
    }
    if (
      typeof meta.sha256 !== 'string' ||
      !SHA256_HEX_RE.test(meta.sha256) ||
      !Number.isSafeInteger(meta.bytes) ||
      meta.bytes < 0 ||
      typeof meta.name !== 'string' ||
      meta.name.trim().length === 0 ||
      typeof meta.mediaType !== 'string' ||
      meta.mediaType.trim().length === 0
    ) {
      return fail('SOURCE_MISMATCH', `来源 v${detail.version} 第 ${i + 1} 槽位文件元数据或摘要无效。`)
    }
    if (seenLocalIds.has(meta.localFileId)) {
      return fail('SOURCE_MISMATCH', `来源 v${detail.version} 存在重复的 localFileId，拒绝使用矛盾清单。`)
    }
    if (seenFileIds.has(slot.fileId)) {
      return fail('SOURCE_MISMATCH', `来源 v${detail.version} 存在多个槽位共享同一 fileId，拒绝使用矛盾回执。`)
    }
    seenLocalIds.add(meta.localFileId)
    seenFileIds.add(slot.fileId)
  }

  return { ok: true, value: detail }
}

export function validateSourceRefForSourceDetail(
  ref: SourceRef,
  detail: SourceDetail,
): EvidenceResult<SourceRef> {
  const checkedRef = createSourceRef(ref.sourceId, ref.version, ref.locator)
  if (!checkedRef.ok) return checkedRef
  const detailIntegrity = validateSourceDetailIntegrity(detail)
  if (!detailIntegrity.ok) return detailIntegrity
  if (checkedRef.value.sourceId !== detail.sourceId) {
    return fail('SOURCE_MISMATCH', '来源引用的 sourceId 与目标来源不匹配。')
  }
  if (checkedRef.value.version !== detail.version) {
    return fail(
      'VERSION_MISSING',
      `来源引用固定于 v${checkedRef.value.version}，不能以 v${detail.version} 替代核验。`,
    )
  }
  if (checkedRef.value.locator !== undefined) {
    const locCheck = validateLocatorForSource(detail.source, checkedRef.value.locator)
    if (!locCheck.ok) return locCheck
  }
  return checkedRef
}

export function canonicalLocatorKey(locator: Locator | undefined): string {
  if (!locator) return 'none'
  switch (locator.kind) {
    case 'page':
      return JSON.stringify(['page', locator.page])
    case 'region':
      return JSON.stringify([
        'region',
        locator.page,
        Object.is(locator.x, -0) ? 0 : locator.x,
        Object.is(locator.y, -0) ? 0 : locator.y,
        Object.is(locator.w, -0) ? 0 : locator.w,
        Object.is(locator.h, -0) ? 0 : locator.h,
      ])
    case 'text':
      return JSON.stringify(['text', locator.start, locator.end])
    case 'cell':
      return JSON.stringify(['cell', locator.sheet, locator.row, locator.column])
  }
}

export function canonicalSourceRefKey(ref: SourceRef): string {
  return JSON.stringify([ref.sourceId, ref.version, canonicalLocatorKey(ref.locator)])
}

export function sourceRefEquals(a: SourceRef, b: SourceRef): boolean {
  return canonicalSourceRefKey(a) === canonicalSourceRefKey(b)
}

export function dedupeSourceRefs(refs: readonly SourceRef[]): SourceRef[] {
  const seen = new Set<string>()
  const out: SourceRef[] = []
  for (const ref of refs) {
    const key = canonicalSourceRefKey(ref)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cloneSourceRef(ref))
  }
  return out
}

/**
 * Checks whether a child SourceRef is contained within a parent SourceRef.
 * Strictly mirrors A05 server/src/records/commands.ts:contains(parent, child).
 */
export function isSourceRefContainedIn(parent: SourceRef, child: SourceRef): boolean {
  if (parent.sourceId !== child.sourceId || parent.version !== child.version) return false
  const a = parent.locator
  const b = child.locator
  if (!a) return true
  if (!b) return false
  switch (a.kind) {
    case 'text':
      return b.kind === 'text' && a.start <= b.start && b.end <= a.end
    case 'cell':
      return b.kind === 'cell' && a.sheet === b.sheet && a.row === b.row && a.column === b.column
    case 'page':
      return (b.kind === 'page' || b.kind === 'region') && a.page === b.page
    case 'region':
      return (
        b.kind === 'region' &&
        a.page === b.page &&
        a.x <= b.x &&
        a.y <= b.y &&
        b.x + b.w <= a.x + a.w &&
        b.y + b.h <= a.y + a.h
      )
  }
}

export function formatLocatorLabel(locator: Locator | undefined): string {
  if (!locator) return '整件引用（无精细选区，未补造坐标）'
  switch (locator.kind) {
    case 'page':
      return `第 ${locator.page} 页`
    case 'region':
      return `第 ${locator.page} 页归一化区域 (${(locator.x * 100).toFixed(1)}%, ${(locator.y * 100).toFixed(1)}%, ${(locator.w * 100).toFixed(1)}%×${(locator.h * 100).toFixed(1)}%)`
    case 'text':
      return `文本码点区间 [${locator.start}, ${locator.end})`
    case 'cell': {
      const a1 = formatA1CellAddress(locator.row, locator.column)
      const a1Suffix = a1.ok ? `（${a1.value}）` : ''
      return `工作表「${locator.sheet}」第 ${locator.row} 行第 ${locator.column} 列${a1Suffix}`
    }
  }
}
