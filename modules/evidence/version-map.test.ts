import { describe, expect, test } from 'vitest'
import type { SourceRef } from '../../contracts/records.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import {
  createWholeSourceRef,
  projectSourceRefToTargetVersion,
  resolvePinnedSourceRef,
} from './index.ts'

const MANAGED_SOURCE_ID = '11111111-1111-4111-8111-111111111111'
const TEXT_SOURCE_ID = '22222222-2222-4222-8222-222222222222'
const EXTERNAL_SOURCE_ID = '33333333-3333-4333-8333-333333333333'

const FILE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const FILE_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const FILE_C = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3'
const FILE_DERIVED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4'

const LOCAL_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const LOCAL_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const LOCAL_C = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3'
const LOCAL_DERIVED = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4'

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const SHA_C = 'c'.repeat(64)
const SHA_DERIVED = 'd'.repeat(64)

function makeManagedVersion(
  version: number,
  entries: ReadonlyArray<{
    readonly fileId: string
    readonly localFileId: string
    readonly name: string
    readonly sha256: string
  }>,
): SourceDetail {
  return {
    sourceId: MANAGED_SOURCE_ID,
    version,
    parentVersion: version > 1 ? version - 1 : null,
    note: null,
    files: entries.map((item) => ({
      localFileId: item.localFileId,
      fileId: item.fileId,
      state: 'verified',
    })),
    source: {
      kind: 'managed',
      files: entries.map((item) => ({
        localFileId: item.localFileId,
        name: item.name,
        bytes: 4096,
        mediaType: 'image/png',
        sha256: item.sha256,
      })),
    },
    createdAt: `2026-04-12T08:0${version}:00.000Z`,
  }
}

const MANAGED_V1 = makeManagedVersion(1, [
  { fileId: FILE_A, localFileId: LOCAL_A, name: 'page-A-cv.png', sha256: SHA_A },
  { fileId: FILE_B, localFileId: LOCAL_B, name: 'page-B-eis.png', sha256: SHA_B },
  { fileId: FILE_C, localFileId: LOCAL_C, name: 'page-C-notes.png', sha256: SHA_C },
])

// v2: Reorder [C, A, B] — page-A moved from page 1 to page 2!
const MANAGED_V2_REORDERED = makeManagedVersion(2, [
  { fileId: FILE_C, localFileId: LOCAL_C, name: 'page-C-notes.png', sha256: SHA_C },
  { fileId: FILE_A, localFileId: LOCAL_A, name: 'page-A-cv.png', sha256: SHA_A },
  { fileId: FILE_B, localFileId: LOCAL_B, name: 'page-B-eis.png', sha256: SHA_B },
])

// v3: Derived version replacing page-A with a new file
const MANAGED_V3_DERIVED = makeManagedVersion(3, [
  { fileId: FILE_DERIVED, localFileId: LOCAL_DERIVED, name: 'page-A-rescan.png', sha256: SHA_DERIVED },
  { fileId: FILE_B, localFileId: LOCAL_B, name: 'page-B-eis.png', sha256: SHA_B },
])

describe('modules/evidence pinned version resolution & cross-version reorder projection', () => {
  test('always resolves pinned v1 page/region back to v1 file even after v2 reorders pages', () => {
    const pinnedRegionV1: SourceRef = {
      sourceId: MANAGED_SOURCE_ID,
      version: 1,
      locator: { kind: 'region', page: 1, x: 0.1, y: 0.2, w: 0.5, h: 0.4 },
    }

    const resolved = resolvePinnedSourceRef(
      pinnedRegionV1,
      [MANAGED_V1, MANAGED_V2_REORDERED],
      {
        pageGeometries: [{ page: 1, rawWidth: 600, rawHeight: 400, orientation: 6 }],
      },
    )
    expect(resolved.ok).toBe(true)
    if (!resolved.ok || resolved.precision !== 'region') return

    // Must resolve strictly to v1 page 1 (FILE_A), NEVER v2's page 1 (FILE_C)
    expect(resolved.pinnedRef).toEqual(pinnedRegionV1)
    expect(resolved.sourceDetail.version).toBe(1)
    expect(resolved.page).toBe(1)
    expect(resolved.fileId).toBe(FILE_A)
    expect(resolved.fileName).toBe('page-A-cv.png')
    expect(resolved.orientation).toBe(6)
    expect(resolved.orientedDimensions).toEqual({ width: 400, height: 600 })
    expect(resolved.orientedPixelBounds).toEqual({ left: 40, top: 120, width: 200, height: 240 })
    expect(resolved.rawRegion).toBeDefined()
    expect(resolved.rawPixelBounds).toBeDefined()
  })

  test('refuses to fall back to v2 when pinned v1 is missing from sourceVersions', () => {
    const pinnedV1: SourceRef = {
      sourceId: MANAGED_SOURCE_ID,
      version: 1,
      locator: { kind: 'page', page: 1 },
    }
    const resolved = resolvePinnedSourceRef(pinnedV1, [MANAGED_V2_REORDERED])
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) {
      expect(resolved.code).toBe('VERSION_MISSING')
    }
  })

  test('projects v1 region across v2 reorder to page 2 by immutable fileId while keeping pinnedRef at v1', () => {
    const pinnedV1: SourceRef = {
      sourceId: MANAGED_SOURCE_ID,
      version: 1,
      locator: { kind: 'region', page: 1, x: 0.2, y: 0.25, w: 0.4, h: 0.5 },
    }

    const projection = projectSourceRefToTargetVersion(
      pinnedV1,
      [MANAGED_V1, MANAGED_V2_REORDERED, MANAGED_V3_DERIVED],
      2,
    )
    expect(projection.ok).toBe(true)
    if (!projection.ok || projection.status !== 'reordered') {
      throw new Error('Expected reordered cross-version projection')
    }

    // Original pinnedRef stays strictly at v1 page 1
    expect(projection.pinnedRef).toEqual(pinnedV1)
    expect(projection.fromPage).toBe(1)
    expect(projection.toPage).toBe(2)
    expect(projection.fileId).toBe(FILE_A)
    expect(projection.projectedRef).toEqual({
      sourceId: MANAGED_SOURCE_ID,
      version: 2,
      locator: { kind: 'region', page: 2, x: 0.2, y: 0.25, w: 0.4, h: 0.5 },
    })

    // Exact same version projection
    const sameVer = projectSourceRefToTargetVersion(pinnedV1, [MANAGED_V1, MANAGED_V2_REORDERED], 1)
    expect(sameVer.ok && sameVer.status === 'exact').toBe(true)
  })

  test('marks derived/replaced file in v3 as unmappable instead of guessing page coordinates', () => {
    const pinnedV1: SourceRef = {
      sourceId: MANAGED_SOURCE_ID,
      version: 1,
      locator: { kind: 'region', page: 1, x: 0.2, y: 0.25, w: 0.4, h: 0.5 },
    }

    const projection = projectSourceRefToTargetVersion(
      pinnedV1,
      [MANAGED_V1, MANAGED_V2_REORDERED, MANAGED_V3_DERIVED],
      3,
    )
    expect(projection.ok).toBe(true)
    if (!projection.ok || projection.status !== 'unmappable') {
      throw new Error('Expected unmappable projection for replaced file')
    }
    expect(projection.reason).toBe('FILE_NOT_IN_TARGET_VERSION')
    expect(projection.projectedRef).toBeNull()
    expect(projection.pinnedRef).toEqual(pinnedV1)
  })

  test('marks tampered target file with mismatched sha256 as unmappable', () => {
    const tamperedV2 = makeManagedVersion(2, [
      { fileId: FILE_A, localFileId: LOCAL_A, name: 'page-A-cv.png', sha256: SHA_DERIVED },
    ])
    const pinnedV1: SourceRef = {
      sourceId: MANAGED_SOURCE_ID,
      version: 1,
      locator: { kind: 'page', page: 1 },
    }
    const projection = projectSourceRefToTargetVersion(pinnedV1, [MANAGED_V1, tamperedV2], 2)
    expect(projection.ok).toBe(true)
    if (projection.ok && projection.status === 'unmappable') {
      expect(projection.reason).toBe('SOURCE_CONTENT_CHANGED')
      expect(projection.projectedRef).toBeNull()
    } else {
      throw new Error('Expected unmappable projection when sha256 differs')
    }
  })

  test('preserves whole-source no-precision refs across versions without ever fabricating coordinates', () => {
    const wholeRes = createWholeSourceRef(MANAGED_SOURCE_ID, 1)
    expect(wholeRes.ok).toBe(true)
    if (!wholeRes.ok) return

    const resolved = resolvePinnedSourceRef(wholeRes.value, [MANAGED_V1, MANAGED_V2_REORDERED])
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.precision).toBe('none')
    expect('locator' in resolved.pinnedRef).toBe(false)

    const projected = projectSourceRefToTargetVersion(
      wholeRes.value,
      [MANAGED_V1, MANAGED_V2_REORDERED],
      2,
    )
    expect(projected.ok).toBe(true)
    if (!projected.ok || projected.status !== 'whole_source') {
      throw new Error('Expected whole_source projection')
    }
    expect(projected.pinnedRef).toEqual({ sourceId: MANAGED_SOURCE_ID, version: 1 })
    expect(projected.projectedRef).toEqual({ sourceId: MANAGED_SOURCE_ID, version: 2 })
    expect('locator' in projected.projectedRef).toBe(false)
  })

  test('handles text and external cell cross-version projection honestly', () => {
    const textV1: SourceDetail = {
      sourceId: TEXT_SOURCE_ID,
      version: 1,
      parentVersion: null,
      note: null,
      files: [],
      source: { kind: 'text', text: '🧪原始实验记录：电位−1.40 V' },
      createdAt: '2026-04-12T08:00:00.000Z',
    }
    const textV2SameText: SourceDetail = {
      ...textV1,
      version: 2,
      parentVersion: 1,
      note: '仅补充备注',
    }
    const textV3Changed: SourceDetail = {
      ...textV1,
      version: 3,
      parentVersion: 2,
      source: { kind: 'text', text: '补充前缀：🧪原始实验记录：电位−1.40 V' },
    }

    const textRef: SourceRef = {
      sourceId: TEXT_SOURCE_ID,
      version: 1,
      locator: { kind: 'text', start: 1, end: 7 },
    }
    const sameProj = projectSourceRefToTargetVersion(textRef, [textV1, textV2SameText, textV3Changed], 2)
    expect(sameProj.ok && sameProj.status === 'unchanged_text').toBe(true)

    const changedProj = projectSourceRefToTargetVersion(textRef, [textV1, textV2SameText, textV3Changed], 3)
    expect(changedProj.ok && changedProj.status === 'unmappable').toBe(true)
    if (changedProj.ok && changedProj.status === 'unmappable') {
      expect(changedProj.reason).toBe('TEXT_CHANGED_IN_TARGET_VERSION')
      expect(changedProj.projectedRef).toBeNull()
    }

    const extV1: SourceDetail = {
      sourceId: EXTERNAL_SOURCE_ID,
      version: 1,
      parentVersion: null,
      note: null,
      files: [],
      source: { kind: 'external', locator: 'D:/lab/cv-2026.xlsx', device: '工作站A' },
      createdAt: '2026-04-12T08:00:00.000Z',
    }
    const extV2Moved: SourceDetail = {
      ...extV1,
      version: 2,
      parentVersion: 1,
      source: { kind: 'external', locator: 'D:/lab/cv-2026-reprocessed.xlsx', device: '工作站A' },
    }
    const cellRef: SourceRef = {
      sourceId: EXTERNAL_SOURCE_ID,
      version: 1,
      locator: { kind: 'cell', sheet: 'CV数据', row: 5, column: 3 },
    }
    const cellResolved = resolvePinnedSourceRef(cellRef, [extV1, extV2Moved])
    expect(cellResolved.ok && cellResolved.precision === 'cell' && cellResolved.a1Address === 'C5').toBe(true)

    const cellMovedProj = projectSourceRefToTargetVersion(cellRef, [extV1, extV2Moved], 2)
    expect(cellMovedProj.ok && cellMovedProj.status === 'unmappable').toBe(true)

    const extV3DeviceChanged: SourceDetail = {
      ...extV1,
      version: 3,
      parentVersion: 1,
      source: { kind: 'external', locator: 'D:/lab/cv-2026.xlsx', device: '工作站B' },
    }
    const cellDeviceProj = projectSourceRefToTargetVersion(cellRef, [extV1, extV3DeviceChanged], 3)
    expect(cellDeviceProj.ok && cellDeviceProj.status === 'unmappable').toBe(true)
  })

  test('REQ-A12-01: rejects conflicting duplicate pageGeometries (orientations 1 & 6 on 1024x512) instead of picking the first', () => {
    const pinnedRegionV1: SourceRef = {
      sourceId: MANAGED_SOURCE_ID,
      version: 1,
      locator: { kind: 'region', page: 1, x: 0.1, y: 0.2, w: 0.4, h: 0.3 },
    }

    const conflictedOrient = resolvePinnedSourceRef(pinnedRegionV1, [MANAGED_V1], {
      pageGeometries: [
        { page: 1, rawWidth: 1024, rawHeight: 512, orientation: 1 },
        { page: 1, rawWidth: 1024, rawHeight: 512, orientation: 6 },
      ],
    })
    expect(conflictedOrient.ok).toBe(false)
    if (!conflictedOrient.ok) {
      expect(conflictedOrient.code).toBe('INVALID_ORIENTATION')
    }

    const conflictedDims = resolvePinnedSourceRef(pinnedRegionV1, [MANAGED_V1], {
      pageGeometries: [
        { page: 1, rawWidth: 1024, rawHeight: 512, orientation: 1 },
        { page: 1, rawWidth: 800, rawHeight: 600, orientation: 1 },
      ],
    })
    expect(conflictedDims.ok).toBe(false)
    if (!conflictedDims.ok) {
      expect(conflictedDims.code).toBe('INVALID_DIMENSIONS')
    }

    // Identical duplicate geometry entries still succeed cleanly
    const identicalDup = resolvePinnedSourceRef(pinnedRegionV1, [MANAGED_V1], {
      pageGeometries: [
        { page: 1, rawWidth: 1024, rawHeight: 512, orientation: 6 },
        { page: 1, rawWidth: 1024, rawHeight: 512, orientation: 6 },
      ],
    })
    expect(identicalDup.ok && identicalDup.precision === 'region' && identicalDup.orientation === 6).toBe(true)
  })

  test('REQ-A12-01: rejects swapped localFileId receipts on cell projection and shared fileId across v1 slots without hurting legal reorder', () => {
    // 1) Managed 2-file v2 swaps receipt localFileId while manifest stays unchanged -> BOTH page AND cell must reject!
    const twoFileV1 = makeManagedVersion(1, [
      { fileId: FILE_A, localFileId: LOCAL_A, name: 'sheet-a.xlsx', sha256: SHA_A },
      { fileId: FILE_B, localFileId: LOCAL_B, name: 'sheet-b.xlsx', sha256: SHA_B },
    ])
    const swappedReceiptV2: SourceDetail = {
      ...twoFileV1,
      version: 2,
      parentVersion: 1,
      files: [
        { localFileId: LOCAL_B, fileId: FILE_B, state: 'verified' },
        { localFileId: LOCAL_A, fileId: FILE_A, state: 'verified' },
      ],
      // source.files manifest intentionally unchanged: [LOCAL_A, LOCAL_B]!
    }

    const cellRefV1: SourceRef = {
      sourceId: MANAGED_SOURCE_ID,
      version: 1,
      locator: { kind: 'cell', sheet: 'CV', row: 2, column: 3 },
    }
    const pageRefV1: SourceRef = {
      sourceId: MANAGED_SOURCE_ID,
      version: 1,
      locator: { kind: 'page', page: 1 },
    }

    const cellProj = projectSourceRefToTargetVersion(cellRefV1, [twoFileV1, swappedReceiptV2], 2)
    expect(cellProj.ok && cellProj.status === 'unmappable').toBe(true)
    const pageProj = projectSourceRefToTargetVersion(pageRefV1, [twoFileV1, swappedReceiptV2], 2)
    expect(pageProj.ok && pageProj.status === 'unmappable').toBe(true)

    // 2) v1 where two digest slots share the SAME fileId -> MUST NOT project to v2!
    const sharedFileIdV1: SourceDetail = {
      ...twoFileV1,
      files: [
        { localFileId: LOCAL_A, fileId: FILE_A, state: 'verified' },
        { localFileId: LOCAL_B, fileId: FILE_A, state: 'verified' },
      ],
    }
    const validV2 = makeManagedVersion(2, [
      { fileId: FILE_A, localFileId: LOCAL_A, name: 'sheet-a.xlsx', sha256: SHA_A },
    ])
    const sharedResolve = resolvePinnedSourceRef(pageRefV1, [sharedFileIdV1, validV2])
    expect(sharedResolve.ok).toBe(false)
    if (!sharedResolve.ok) expect(sharedResolve.code).toBe('SOURCE_MISMATCH')

    const sharedProj = projectSourceRefToTargetVersion(pageRefV1, [sharedFileIdV1, validV2], 2)
    expect(sharedProj.ok).toBe(false)

    // 3) Cross-version contradiction: same localFileId mapped to a different fileId in v2
    const crossContradictionV2 = makeManagedVersion(2, [
      { fileId: FILE_DERIVED, localFileId: LOCAL_A, name: 'sheet-a.xlsx', sha256: SHA_A },
      { fileId: FILE_B, localFileId: LOCAL_B, name: 'sheet-b.xlsx', sha256: SHA_B },
    ])
    const crossProj = projectSourceRefToTargetVersion(
      { sourceId: MANAGED_SOURCE_ID, version: 1, locator: { kind: 'page', page: 2 } },
      [twoFileV1, crossContradictionV2],
      2,
    )
    expect(crossProj.ok && crossProj.status === 'unmappable').toBe(true)

    // 4) Positive control: legal K2 reorder [A, B] -> [B, A] still projects page 1 -> page 2 cleanly!
    const legalReorderV2 = makeManagedVersion(2, [
      { fileId: FILE_B, localFileId: LOCAL_B, name: 'sheet-b.xlsx', sha256: SHA_B },
      { fileId: FILE_A, localFileId: LOCAL_A, name: 'sheet-a.xlsx', sha256: SHA_A },
    ])
    const legalProj = projectSourceRefToTargetVersion(pageRefV1, [twoFileV1, legalReorderV2], 2)
    expect(legalProj.ok && legalProj.status === 'reordered' && legalProj.toPage === 2).toBe(true)
  })
})
