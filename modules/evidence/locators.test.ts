import { Check } from '@sinclair/typebox/value'
import { describe, expect, test } from 'vitest'
import type { CreateSource } from '../../contracts/core.ts'
import { sourceRef as sourceRefSchema } from '../../contracts/records.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import {
  EXIF_ORIENTATIONS,
  canonicalSourceRefKey,
  countCodePoints,
  createCellLocator,
  createPageLocator,
  createRegionLocator,
  createSourceRef,
  createTextLocator,
  createWholeSourceRef,
  dedupeSourceRefs,
  extractTextLocatorExcerpt,
  findForbiddenUnicode,
  formatA1CellAddress,
  formatLocatorLabel,
  getOrientedImageDimensions,
  isSourceRefContainedIn,
  orientedPixelRectToRegionLocator,
  orientedPointToRawPoint,
  orientedRegionToRawRegion,
  parseA1CellAddress,
  rawPixelRectToRegionLocator,
  rawPointToOrientedPoint,
  rawRegionToOrientedRegion,
  regionLocatorToOrientedPixelBounds,
  regionLocatorToRawPixelBounds,
  textLocatorToUtf16Range,
  utf16RangeToTextLocator,
  validateLocatorForSource,
  validateSourceRefForSourceDetail,
  type ExifOrientation,
  type NormalizedRect,
} from './index.ts'

const SRC_TEXT_ID = '11111111-1111-4111-8111-111111111111'
const SRC_MANAGED_ID = '22222222-2222-4222-8222-222222222222'
const SRC_EXTERNAL_ID = '33333333-3333-4333-8333-333333333333'
const FILE_1_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const FILE_2_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const LOCAL_1_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const LOCAL_2_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const SHA_1 = '1'.repeat(64)
const SHA_2 = '2'.repeat(64)

function makeManagedSource(fileCount = 2): CreateSource {
  const files = Array.from({ length: fileCount }, (_, idx) => ({
    localFileId: idx === 0 ? LOCAL_1_ID : LOCAL_2_ID,
    name: `plate-${idx + 1}.png`,
    bytes: 1024 + idx,
    mediaType: 'image/png',
    sha256: idx === 0 ? SHA_1 : SHA_2,
  }))
  return { kind: 'managed', files }
}

function makeManagedDetail(version = 1): SourceDetail {
  return {
    sourceId: SRC_MANAGED_ID,
    version,
    parentVersion: version > 1 ? version - 1 : null,
    note: null,
    files: [
      { localFileId: LOCAL_1_ID, fileId: FILE_1_ID, state: 'verified' },
      { localFileId: LOCAL_2_ID, fileId: FILE_2_ID, state: 'verified' },
    ],
    source: makeManagedSource(2),
    createdAt: '2026-04-12T08:00:00.000Z',
  }
}

describe('modules/evidence Unicode code-point text locators (Chinese + emoji + scientific symbols)', () => {
  const sampleText = '🧪催化反应B组：阴极电位−1.40 V，🇨🇳控温25.0℃，👨‍🔬补加50 μL\n第二行✅复核'

  test('converts UTF-16 selections to exact Unicode code points and round-trips losslessly', () => {
    // Astral emoji 🧪 occupies 2 UTF-16 code units but 1 Unicode code point.
    expect(sampleText.length).toBeGreaterThan(countCodePoints(sampleText))

    const target = '阴极电位−1.40 V，🇨🇳控温25.0℃，👨‍🔬补加50 μL'
    const utf16Start = sampleText.indexOf(target)
    const utf16End = utf16Start + target.length
    expect(utf16Start).toBeGreaterThan(0)

    const locatorRes = utf16RangeToTextLocator(sampleText, utf16Start, utf16End)
    expect(locatorRes.ok).toBe(true)
    if (!locatorRes.ok) return

    // Because 🧪 precedes the target, code-point start MUST be strictly smaller than UTF-16 start.
    expect(locatorRes.value.start).toBe(utf16Start - 1)
    expect(locatorRes.value.end - locatorRes.value.start).toBe(countCodePoints(target))

    const backRes = textLocatorToUtf16Range(sampleText, locatorRes.value)
    expect(backRes).toEqual({ ok: true, value: { start: utf16Start, end: utf16End } })

    const excerptRes = extractTextLocatorExcerpt(sampleText, locatorRes.value, 6)
    expect(excerptRes.ok).toBe(true)
    if (!excerptRes.ok) return
    expect(excerptRes.value.text).toBe(target)
    expect(excerptRes.value.beforeContext).toBe('催化反应B组：'.slice(-6))
    expect(excerptRes.value.afterContext).toBe('\n第二行✅复')
    expect(excerptRes.value.codePointCount).toBe(countCodePoints(target))
    expect(excerptRes.value.totalCodePoints).toBe(countCodePoints(sampleText))
  })

  test('selects single astral emoji and cross-newline spans accurately', () => {
    const emojiRes = utf16RangeToTextLocator(sampleText, 0, 2)
    expect(emojiRes).toEqual({ ok: true, value: { kind: 'text', start: 0, end: 1 } })
    if (!emojiRes.ok) return
    const extracted = extractTextLocatorExcerpt(sampleText, emojiRes.value, 4)
    expect(extracted.ok).toBe(true)
    if (extracted.ok) {
      expect(extracted.value.text).toBe('🧪')
      expect(extracted.value.utf16Range).toEqual({ start: 0, end: 2 })
    }

    const total = countCodePoints(sampleText)
    const tailRes = extractTextLocatorExcerpt(sampleText, { kind: 'text', start: total - 4, end: total }, 4)
    expect(tailRes.ok).toBe(true)
    if (tailRes.ok) {
      expect(tailRes.value.text).toBe('行✅复核')
    }
  })

  test('rejects mid-surrogate UTF-16 boundaries, empty/reversed/out-of-bounds ranges, NUL, and lone surrogates', () => {
    // Splitting 🧪 (UTF-16 indices [0, 2)) at index 1 must fail.
    const splitEnd = utf16RangeToTextLocator(sampleText, 0, 1)
    expect(splitEnd.ok).toBe(false)
    if (!splitEnd.ok) expect(splitEnd.code).toBe('UTF16_SURROGATE_BOUNDARY')

    const splitStart = utf16RangeToTextLocator(sampleText, 1, 3)
    expect(splitStart.ok).toBe(false)
    if (!splitStart.ok) expect(splitStart.code).toBe('UTF16_SURROGATE_BOUNDARY')

    // Reversed / empty / out-of-bounds
    expect(createTextLocator(5, 5).ok).toBe(false)
    expect(createTextLocator(6, 5).ok).toBe(false)
    expect(createTextLocator(-1, 2).ok).toBe(false)
    const oob = textLocatorToUtf16Range(sampleText, {
      kind: 'text',
      start: 0,
      end: countCodePoints(sampleText) + 1,
    })
    expect(oob.ok).toBe(false)
    if (!oob.ok) expect(oob.code).toBe('TEXT_RANGE_OUT_OF_BOUNDS')

    // NUL & lone surrogates
    expect(findForbiddenUnicode('正常\u0000文本')).toBe('nul')
    expect(findForbiddenUnicode('孤立\uD800高代理')).toBe('lone_surrogate')
    expect(findForbiddenUnicode('孤立\uDC00低代理')).toBe('lone_surrogate')
    expect(findForbiddenUnicode(sampleText)).toBeNull()

    const nulRes = utf16RangeToTextLocator('A\u0000B', 0, 1)
    expect(nulRes.ok).toBe(false)
    if (!nulRes.ok) expect(nulRes.code).toBe('FORBIDDEN_UNICODE')

    const loneRes = textLocatorToUtf16Range('A\uD800B', { kind: 'text', start: 0, end: 1 })
    expect(loneRes.ok).toBe(false)
    if (!loneRes.ok) expect(loneRes.code).toBe('FORBIDDEN_UNICODE')
  })

  test('rejects text locator on managed or external sources', () => {
    const loc = { kind: 'text' as const, start: 0, end: 2 }
    const managedRes = validateLocatorForSource(makeManagedSource(), loc)
    expect(managedRes.ok).toBe(false)
    if (!managedRes.ok) expect(managedRes.code).toBe('SOURCE_KIND_MISMATCH')

    const extRes = validateLocatorForSource(
      { kind: 'external', locator: 'D:/data/spec.csv' },
      loc,
    )
    expect(extRes.ok).toBe(false)
    if (!extRes.ok) expect(extRes.code).toBe('SOURCE_KIND_MISMATCH')
  })
})

describe('modules/evidence EXIF 1..8 rotated image normalized regions (C01 pixel-exact parity)', () => {
  // Mirrors server/src/ai/selection-orientation.test.ts 3x2 raw grid:
  // row 0: (0,0)=R, (1,0)=G, (2,0)=B
  // row 1: (0,1)=W, (1,1)=K, (2,1)=Gray
  const EXPECTED_TOP_LEFT_RAW_PIXEL: Readonly<Record<ExifOrientation, readonly [number, number]>> = {
    1: [0, 0], // R
    2: [2, 0], // B
    3: [2, 1], // Gray
    4: [0, 1], // W
    5: [0, 0], // R
    6: [0, 1], // W (90 deg CW: raw bottom-left becomes oriented top-left)
    7: [2, 1], // Gray
    8: [2, 0], // B (90 deg CCW: raw top-right becomes oriented top-left)
  }

  test('matches C01 exact displayed top-left pixel across all 8 EXIF orientations', () => {
    for (const orientation of EXIF_ORIENTATIONS) {
      const dims = getOrientedImageDimensions(3, 2, orientation)
      expect(dims.ok).toBe(true)
      if (!dims.ok) continue

      if (orientation >= 5) {
        expect(dims.value).toEqual({ width: 2, height: 3 })
      } else {
        expect(dims.value).toEqual({ width: 3, height: 2 })
      }

      // Oriented top-left single pixel [0, 1) x [0, 1)
      const locRes = orientedPixelRectToRegionLocator(
        1,
        { left: 0, top: 0, width: 1, height: 1 },
        dims.value.width,
        dims.value.height,
      )
      expect(locRes.ok).toBe(true)
      if (!locRes.ok) continue

      const rawBounds = regionLocatorToRawPixelBounds(locRes.value, 3, 2, orientation)
      expect(rawBounds.ok).toBe(true)
      if (!rawBounds.ok) continue

      const [expectedLeft, expectedTop] = EXPECTED_TOP_LEFT_RAW_PIXEL[orientation]
      expect(rawBounds.value).toEqual({
        left: expectedLeft,
        top: expectedTop,
        width: 1,
        height: 1,
      })

      // Reverse from raw pixel back to oriented region locator MUST reproduce top-left oriented pixel
      const fromRaw = rawPixelRectToRegionLocator(
        1,
        rawBounds.value,
        3,
        2,
        orientation,
      )
      expect(fromRaw.ok).toBe(true)
      if (!fromRaw.ok) continue

      const orientedBack = regionLocatorToOrientedPixelBounds(
        fromRaw.value,
        dims.value.width,
        dims.value.height,
      )
      expect(orientedBack).toEqual({
        ok: true,
        value: { left: 0, top: 0, width: 1, height: 1 },
      })
    }
  })

  test('bijects arbitrary normalized points and rects losslessly for all 8 EXIF orientations', () => {
    const rect: NormalizedRect = { x: 0.15, y: 0.2, w: 0.35, h: 0.45 }
    for (const orientation of EXIF_ORIENTATIONS) {
      const pRaw = orientedPointToRawPoint(0.25, 0.75, orientation)
      expect(pRaw.ok).toBe(true)
      if (!pRaw.ok) continue
      const pBack = rawPointToOrientedPoint(pRaw.value.x, pRaw.value.y, orientation)
      expect(pBack.ok).toBe(true)
      if (!pBack.ok) continue
      expect(pBack.value.x).toBeCloseTo(0.25, 10)
      expect(pBack.value.y).toBeCloseTo(0.75, 10)

      const rawRect = orientedRegionToRawRegion(rect, orientation)
      expect(rawRect.ok).toBe(true)
      if (!rawRect.ok) continue
      const orientedBack = rawRegionToOrientedRegion(rawRect.value, orientation)
      expect(orientedBack.ok).toBe(true)
      if (!orientedBack.ok) continue
      expect(orientedBack.value.x).toBeCloseTo(rect.x, 10)
      expect(orientedBack.value.y).toBeCloseTo(rect.y, 10)
      expect(orientedBack.value.w).toBeCloseTo(rect.w, 10)
      expect(orientedBack.value.h).toBeCloseTo(rect.h, 10)
    }
  })

  test('enforces C01 inward ceil/floor bounds and rejects collapsed sub-pixel or out-of-bounds regions', () => {
    // Sub-pixel region on 10x10 image: [0.01, 0.09) -> ceil(0.1)=1, floor(0.9)=0 -> collapsed!
    const tinyLoc = createRegionLocator(1, 0.01, 0.01, 0.08, 0.08)
    expect(tinyLoc.ok).toBe(true)
    if (tinyLoc.ok) {
      const bounds = regionLocatorToOrientedPixelBounds(tinyLoc.value, 10, 10)
      expect(bounds.ok).toBe(false)
      if (!bounds.ok) expect(bounds.code).toBe('REGION_COLLAPSED_PIXELS')
    }

    // Out-of-bounds normalized coordinates
    expect(createRegionLocator(1, 0.6, 0.2, 0.5, 0.3).ok).toBe(false)
    expect(createRegionLocator(1, -0.01, 0.2, 0.5, 0.3).ok).toBe(false)
    expect(createRegionLocator(1, 0.1, 0.2, 0, 0.3).ok).toBe(false)
    expect(createRegionLocator(0, 0.1, 0.2, 0.3, 0.3).ok).toBe(false)

    // Invalid orientation & dimensions
    expect(getOrientedImageDimensions(100, 100, 9 as ExifOrientation).ok).toBe(false)
    expect(getOrientedImageDimensions(100, 100, 0 as ExifOrientation).ok).toBe(false)
    expect(getOrientedImageDimensions(0, 100, 1).ok).toBe(false)

    // Strict zero-drift integer pixel parity between oriented & raw bounds on EXIF 2..8
    const loc60 = createRegionLocator(1, 0.1, 0.1, 0.6, 0.5)
    expect(loc60.ok).toBe(true)
    if (loc60.ok) {
      const orientedPx = regionLocatorToOrientedPixelBounds(loc60.value, 100, 200)
      const rawPx = regionLocatorToRawPixelBounds(loc60.value, 200, 100, 6)
      expect(orientedPx).toEqual({ ok: true, value: { left: 10, top: 20, width: 60, height: 100 } })
      expect(rawPx).toEqual({ ok: true, value: { left: 20, top: 30, width: 100, height: 60 } })
    }

    const loc35 = createRegionLocator(1, 0.1, 0.1, 0.35, 0.5)
    expect(loc35.ok).toBe(true)
    if (loc35.ok) {
      const orientedPx = regionLocatorToOrientedPixelBounds(loc35.value, 60, 100)
      const rawPx = regionLocatorToRawPixelBounds(loc35.value, 100, 60, 6)
      expect(orientedPx.ok && rawPx.ok).toBe(true)
      if (orientedPx.ok && rawPx.ok) {
        expect(rawPx.value.height).toBe(orientedPx.value.width)
        expect(rawPx.value.width).toBe(orientedPx.value.height)
      }
    }

    // Strict boundary rejection: never silently clamp out-of-bounds inputs like -1e-13 or x+w > 1
    expect(createRegionLocator(1, -1e-13, 0, 0.5, 0.5).ok).toBe(false)
    expect(createRegionLocator(1, 1e-13, 0, 1, 1).ok).toBe(false)
    expect(
      createSourceRef(SRC_MANAGED_ID, 1, {
        kind: 'region',
        page: 1,
        x: 1e-13,
        y: 0,
        w: 1,
        h: 1,
      }).ok,
    ).toBe(false)

    // Strict containment without epsilon tolerance (matches A05 commands.ts)
    const parentReg = {
      sourceId: SRC_MANAGED_ID,
      version: 1,
      locator: { kind: 'region' as const, page: 1, x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
    }
    const slightlyOutside = {
      sourceId: SRC_MANAGED_ID,
      version: 1,
      locator: { kind: 'region' as const, page: 1, x: 0.1 - 1e-13, y: 0.1, w: 0.5, h: 0.5 },
    }
    expect(isSourceRefContainedIn(parentReg, slightlyOutside)).toBe(false)

    // 7-letter A1 column address up to MAX_LOCATOR_INT round-trips cleanly
    const maxColA1 = formatA1CellAddress(1, 2147483647)
    expect(maxColA1).toEqual({ ok: true, value: 'FXSHRXW1' })
    expect(parseA1CellAddress('FXSHRXW1')).toEqual({
      ok: true,
      value: { row: 1, column: 2147483647 },
    })

    // Page > files.length rejected
    const page3 = createPageLocator(3)
    expect(page3.ok).toBe(true)
    if (page3.ok) {
      const res = validateLocatorForSource(makeManagedSource(2), page3.value)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.code).toBe('PAGE_OUT_OF_RANGE')
    }
  })

  test('REQ-A12-01: round-trips integer pixel rects losslessly on 4032x3024 & 600x400 EXIF 1..8 while keeping inward rounding on arbitrary fractional boxes', () => {
    // Exact REQ-A12-01 probe 1: 4032x3024 oriented (1, 0, 100, 100) must read back width 100 (not 99)
    const loc100 = orientedPixelRectToRegionLocator(
      1,
      { left: 1, top: 0, width: 100, height: 100 },
      4032,
      3024,
    )
    expect(loc100.ok).toBe(true)
    if (loc100.ok) {
      expect(regionLocatorToOrientedPixelBounds(loc100.value, 4032, 3024)).toEqual({
        ok: true,
        value: { left: 1, top: 0, width: 100, height: 100 },
      })
    }

    // Exact REQ-A12-01 probe 2: 4032x3024 oriented (32, 0, 1, 1) must NOT collapse/disappear
    const loc1px = orientedPixelRectToRegionLocator(
      1,
      { left: 32, top: 0, width: 1, height: 1 },
      4032,
      3024,
    )
    expect(loc1px.ok).toBe(true)
    if (loc1px.ok) {
      expect(regionLocatorToOrientedPixelBounds(loc1px.value, 4032, 3024)).toEqual({
        ok: true,
        value: { left: 32, top: 0, width: 1, height: 1 },
      })
    }

    // Exact REQ-A12-01 probe 3: 600x400 EXIF 6 raw (0, 111, 1, 1) must round-trip losslessly
    const locRawExif6 = rawPixelRectToRegionLocator(
      1,
      { left: 0, top: 111, width: 1, height: 1 },
      600,
      400,
      6,
    )
    expect(locRawExif6.ok).toBe(true)
    if (locRawExif6.ok) {
      expect(regionLocatorToOrientedPixelBounds(locRawExif6.value, 400, 600)).toEqual({
        ok: true,
        value: { left: 288, top: 0, width: 1, height: 1 },
      })
      expect(regionLocatorToRawPixelBounds(locRawExif6.value, 600, 400, 6)).toEqual({
        ok: true,
        value: { left: 0, top: 111, width: 1, height: 1 },
      })
    }

    // Stress sweep: 1x1 & multi-pixel integer rects across all 8 EXIF orientations on 600x400 and 4032x3024
    const sampleRawRects = [
      { left: 0, top: 0, width: 1, height: 1 },
      { left: 0, top: 111, width: 1, height: 1 },
      { left: 599, top: 399, width: 1, height: 1 },
      { left: 13, top: 77, width: 19, height: 23 },
      { left: 1, top: 0, width: 599, height: 400 },
    ]
    for (const orientation of EXIF_ORIENTATIONS) {
      for (const rect of sampleRawRects) {
        const encoded = rawPixelRectToRegionLocator(1, rect, 600, 400, orientation)
        expect(encoded.ok).toBe(true)
        if (!encoded.ok) continue
        expect(regionLocatorToRawPixelBounds(encoded.value, 600, 400, orientation)).toEqual({
          ok: true,
          value: rect,
        })
      }
    }

    // Arbitrary fractional boxes MUST preserve pure C01 conservative inward ceil/floor rounding
    const fracLoc = createRegionLocator(1, 0.105, 0.205, 0.19, 0.29)
    expect(fracLoc.ok).toBe(true)
    if (fracLoc.ok) {
      // left = ceil(10.5) = 11, right = floor(29.5) = 29 -> width = 18
      // top = ceil(20.5) = 21, bottom = floor(49.5) = 49 -> height = 28
      expect(regionLocatorToOrientedPixelBounds(fracLoc.value, 100, 100)).toEqual({
        ok: true,
        value: { left: 11, top: 21, width: 18, height: 28 },
      })
    }

    // Fractional PixelRect touching far edge (left + width === dim) never exceeds x + w <= 1
    const edgeFrac = orientedPixelRectToRegionLocator(
      1,
      { left: 6.4, top: 0, width: 293.6, height: 300 },
      300,
      300,
    )
    expect(edgeFrac.ok).toBe(true)
    if (edgeFrac.ok) {
      expect(edgeFrac.value.x + edgeFrac.value.w).toBeLessThanOrEqual(1)
    }
  })
})

describe('modules/evidence spreadsheet cell locators, whole-source no-precision refs, and containment', () => {
  test('creates, validates, and formats/parses A1 spreadsheet cell locators for managed and external sources', () => {
    const cellRes = createCellLocator('电化学汇总 2026', 12, 28)
    expect(cellRes).toEqual({
      ok: true,
      value: { kind: 'cell', sheet: '电化学汇总 2026', row: 12, column: 28 },
    })
    expect(formatA1CellAddress(1, 1)).toEqual({ ok: true, value: 'A1' })
    expect(formatA1CellAddress(1, 26)).toEqual({ ok: true, value: 'Z1' })
    expect(formatA1CellAddress(3, 27)).toEqual({ ok: true, value: 'AA3' })
    expect(formatA1CellAddress(12, 28)).toEqual({ ok: true, value: 'AB12' })
    expect(parseA1CellAddress('ab12')).toEqual({ ok: true, value: { row: 12, column: 28 } })
    expect(parseA1CellAddress('A0').ok).toBe(false)
    expect(parseA1CellAddress('12B').ok).toBe(false)

    if (!cellRes.ok) return
    // Allowed on external (without reading bytes) & managed, forbidden on text
    expect(
      validateLocatorForSource({ kind: 'external', locator: '\\\\nas\\lab\\cv.xlsx' }, cellRes.value)
        .ok,
    ).toBe(true)
    expect(validateLocatorForSource(makeManagedSource(), cellRes.value).ok).toBe(true)
    const onText = validateLocatorForSource({ kind: 'text', text: '纯文本笔记' }, cellRes.value)
    expect(onText.ok).toBe(false)
    if (!onText.ok) expect(onText.code).toBe('SOURCE_KIND_MISMATCH')

    // Invalid cell coordinates
    expect(createCellLocator('   ', 1, 1).ok).toBe(false)
    expect(createCellLocator('表\u00001', 1, 1).ok).toBe(false)
    expect(createCellLocator('Sheet1', 0, 1).ok).toBe(false)
    expect(createCellLocator('Sheet1', 1, 0).ok).toBe(false)
  })

  test('creates no-precision whole-source references without fabricating any locator', () => {
    const wholeRes = createWholeSourceRef(SRC_EXTERNAL_ID, 1)
    expect(wholeRes.ok).toBe(true)
    if (!wholeRes.ok) return

    expect(wholeRes.value).toEqual({ sourceId: SRC_EXTERNAL_ID, version: 1 })
    expect('locator' in wholeRes.value).toBe(false)
    expect(Check(sourceRefSchema, wholeRes.value)).toBe(true)
    expect(formatLocatorLabel(wholeRes.value.locator)).toContain('无精细选区')
  })

  test('validates SourceRef strictly against pinned SourceDetail and mirrors A05 containment rules', () => {
    const detail = makeManagedDetail(1)
    const refV1 = createSourceRef(SRC_MANAGED_ID, 1, { kind: 'page', page: 2 })
    expect(refV1.ok).toBe(true)
    if (!refV1.ok) return

    expect(validateSourceRefForSourceDetail(refV1.value, detail).ok).toBe(true)

    // Wrong version rejected (never silently accepts v1 detail for v2 ref)
    const refV2 = createSourceRef(SRC_MANAGED_ID, 2, { kind: 'page', page: 2 })
    expect(refV2.ok).toBe(true)
    if (refV2.ok) {
      const mismatch = validateSourceRefForSourceDetail(refV2.value, detail)
      expect(mismatch.ok).toBe(false)
      if (!mismatch.ok) expect(mismatch.code).toBe('VERSION_MISSING')
    }

    // Containment: whole parent contains narrowed child; narrowed parent NEVER contains whole child
    const whole = { sourceId: SRC_MANAGED_ID, version: 1 }
    const page1 = { sourceId: SRC_MANAGED_ID, version: 1, locator: { kind: 'page' as const, page: 1 } }
    const outerRegion = {
      sourceId: SRC_MANAGED_ID,
      version: 1,
      locator: { kind: 'region' as const, page: 1, x: 0.1, y: 0.1, w: 0.6, h: 0.6 },
    }
    const innerRegion = {
      sourceId: SRC_MANAGED_ID,
      version: 1,
      locator: { kind: 'region' as const, page: 1, x: 0.2, y: 0.2, w: 0.3, h: 0.3 },
    }
    const otherVersion = { ...innerRegion, version: 2 }

    expect(isSourceRefContainedIn(whole, page1)).toBe(true)
    expect(isSourceRefContainedIn(whole, innerRegion)).toBe(true)
    expect(isSourceRefContainedIn(page1, whole)).toBe(false)
    expect(isSourceRefContainedIn(page1, innerRegion)).toBe(true)
    expect(isSourceRefContainedIn(outerRegion, innerRegion)).toBe(true)
    expect(isSourceRefContainedIn(innerRegion, outerRegion)).toBe(false)
    expect(isSourceRefContainedIn(outerRegion, otherVersion)).toBe(false)

    // Text & cell containment
    const textOuter = { sourceId: SRC_TEXT_ID, version: 1, locator: { kind: 'text' as const, start: 2, end: 10 } }
    const textInner = { sourceId: SRC_TEXT_ID, version: 1, locator: { kind: 'text' as const, start: 4, end: 8 } }
    expect(isSourceRefContainedIn(textOuter, textInner)).toBe(true)
    expect(isSourceRefContainedIn(textInner, textOuter)).toBe(false)

    const cellA = { sourceId: SRC_EXTERNAL_ID, version: 1, locator: { kind: 'cell' as const, sheet: 'S1', row: 2, column: 3 } }
    const cellB = { sourceId: SRC_EXTERNAL_ID, version: 1, locator: { kind: 'cell' as const, sheet: 'S1', row: 2, column: 4 } }
    expect(isSourceRefContainedIn(cellA, cellA)).toBe(true)
    expect(isSourceRefContainedIn(cellA, cellB)).toBe(false)

    // Deduplication preserves order and collapses canonical duplicates (including -0 normalization)
    const duped = dedupeSourceRefs([
      outerRegion,
      { ...outerRegion, locator: { ...outerRegion.locator, x: 0.1 } },
      page1,
    ])
    expect(duped).toHaveLength(2)
    expect(canonicalSourceRefKey(duped[0]!)).toBe(canonicalSourceRefKey(outerRegion))
  })
})
