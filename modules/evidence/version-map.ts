import type { SourceRef } from '../../contracts/records.ts'
import type { SourceDetail } from '../../contracts/sources.ts'
import {
  cloneSourceRef,
  createSourceRef,
  extractTextLocatorExcerpt,
  formatA1CellAddress,
  formatLocatorLabel,
  getOrientedImageDimensions,
  isValidPositiveInt,
  orientedRegionToRawRegion,
  regionLocatorToOrientedPixelBounds,
  regionLocatorToRawPixelBounds,
  validateSourceDetailIntegrity,
  validateSourceRefForSourceDetail,
} from './locators.ts'
import type {
  CrossVersionProjection,
  EvidenceResult,
  ExifOrientation,
  PageImageGeometry,
  ResolvedPinnedSourceRef,
} from './types.ts'

function resolveUnambiguousPageGeometry(
  pageGeometries: readonly PageImageGeometry[] | undefined,
  page: number,
): EvidenceResult<PageImageGeometry | null> {
  if (!pageGeometries || pageGeometries.length === 0) {
    return { ok: true, value: null }
  }
  const matches = pageGeometries.filter((entry) => entry.page === page)
  if (matches.length === 0) {
    return { ok: true, value: null }
  }
  const first = matches[0]!
  const firstOrientation: ExifOrientation = first.orientation ?? 1
  const firstDims = getOrientedImageDimensions(first.rawWidth, first.rawHeight, firstOrientation)
  if (!firstDims.ok) return firstDims

  for (let i = 1; i < matches.length; i += 1) {
    const next = matches[i]!
    const nextOrientation: ExifOrientation = next.orientation ?? 1
    const nextDims = getOrientedImageDimensions(next.rawWidth, next.rawHeight, nextOrientation)
    if (!nextDims.ok) return nextDims
    if (next.rawWidth !== first.rawWidth || next.rawHeight !== first.rawHeight) {
      return {
        ok: false,
        code: 'INVALID_DIMENSIONS',
        message: `第 ${page} 页上报了相互矛盾的图像宽高，拒绝取首个推导像素区域。`,
      }
    }
    if (nextOrientation !== firstOrientation) {
      return {
        ok: false,
        code: 'INVALID_ORIENTATION',
        message: `第 ${page} 页上报了相互矛盾的 EXIF 方向（${firstOrientation} 与 ${nextOrientation}），拒绝取首个推导原像素。`,
      }
    }
  }
  return { ok: true, value: first }
}

function findVersionDetail(
  sourceVersions: readonly SourceDetail[],
  sourceId: string,
  version: number,
): SourceDetail | null {
  const matches = sourceVersions.filter(
    (entry) => entry.sourceId === sourceId && entry.version === version,
  )
  return matches.length === 1 ? matches[0]! : null
}

/**
 * Resolves a SourceRef strictly against its pinned (sourceId, version).
 * Never silently falls back to a newer or older version; never fabricates coordinates
 * when locator is omitted.
 */
export function resolvePinnedSourceRef(
  ref: SourceRef,
  sourceVersions: readonly SourceDetail[],
  options?: {
    readonly contextCodePoints?: number | undefined
    readonly pageGeometries?: readonly PageImageGeometry[] | undefined
  },
): ResolvedPinnedSourceRef {
  const checkedRef = createSourceRef(ref.sourceId, ref.version, ref.locator)
  if (!checkedRef.ok) {
    return checkedRef
  }
  const pinnedRef = checkedRef.value

  const sameSourceVersions = sourceVersions.filter((entry) => entry.sourceId === pinnedRef.sourceId)
  if (sameSourceVersions.length === 0) {
    return {
      ok: false,
      code: 'SOURCE_MISMATCH',
      message: '未找到与该引用匹配的来源对象，拒绝回退至其他来源。',
    }
  }

  const detail = findVersionDetail(sameSourceVersions, pinnedRef.sourceId, pinnedRef.version)
  if (!detail) {
    return {
      ok: false,
      code: 'VERSION_MISSING',
      message: `未找到来源的固定版本 v${pinnedRef.version}，严禁自动回退至其他版本。`,
    }
  }

  const validated = validateSourceRefForSourceDetail(pinnedRef, detail)
  if (!validated.ok) {
    return validated
  }

  const locator = validated.value.locator
  if (!locator) {
    return {
      ok: true,
      precision: 'none',
      pinnedRef: validated.value,
      sourceDetail: detail,
      summary: `v${detail.version} · ${formatLocatorLabel(undefined)}`,
    }
  }

  if (locator.kind === 'text') {
    if (detail.source.kind !== 'text') {
      return {
        ok: false,
        code: 'SOURCE_KIND_MISMATCH',
        message: '文本定位仅适用于文本类型来源。',
      }
    }
    const excerptRes = extractTextLocatorExcerpt(
      detail.source.text,
      locator,
      options?.contextCodePoints ?? 16,
    )
    if (!excerptRes.ok) return excerptRes
    return {
      ok: true,
      precision: 'text',
      pinnedRef: validated.value,
      sourceDetail: detail,
      excerpt: excerptRes.value,
      summary: `v${detail.version} · ${formatLocatorLabel(locator)}`,
    }
  }

  if (locator.kind === 'cell') {
    const a1Res = formatA1CellAddress(locator.row, locator.column)
    if (!a1Res.ok) return a1Res
    return {
      ok: true,
      precision: 'cell',
      pinnedRef: validated.value,
      sourceDetail: detail,
      sheet: locator.sheet,
      row: locator.row,
      column: locator.column,
      a1Address: a1Res.value,
      summary: `v${detail.version} · ${formatLocatorLabel(locator)}`,
    }
  }

  // locator.kind === 'page' | 'region'
  if (detail.source.kind !== 'managed') {
    return {
      ok: false,
      code: 'SOURCE_KIND_MISMATCH',
      message: '页/区域定位仅适用于托管多页或图片文件来源。',
    }
  }

  const pageIndex = locator.page - 1
  const fileMeta = detail.source.files[pageIndex]
  const receiptSlot = detail.files[pageIndex]
  if (!fileMeta || !receiptSlot || receiptSlot.localFileId !== fileMeta.localFileId) {
    return {
      ok: false,
      code: 'PAGE_OUT_OF_RANGE',
      message: `来源 v${detail.version} 的第 ${locator.page} 页文件槽位与清单不一致。`,
    }
  }

  const geometryRes = resolveUnambiguousPageGeometry(options?.pageGeometries, locator.page)
  if (!geometryRes.ok) return geometryRes
  const geometry = geometryRes.value

  if (locator.kind === 'page') {
    let orientedDims: { readonly width: number, readonly height: number } | undefined
    if (geometry) {
      const dimsRes = getOrientedImageDimensions(
        geometry.rawWidth,
        geometry.rawHeight,
        geometry.orientation ?? 1,
      )
      if (!dimsRes.ok) return dimsRes
      orientedDims = dimsRes.value
    }
    return {
      ok: true,
      precision: 'page',
      pinnedRef: validated.value,
      sourceDetail: detail,
      page: locator.page,
      fileId: receiptSlot.fileId,
      localFileId: receiptSlot.localFileId,
      fileName: fileMeta.name,
      mediaType: fileMeta.mediaType,
      ...(orientedDims ? { orientedDimensions: orientedDims } : {}),
      summary: `v${detail.version} · 第 ${locator.page} 页（${fileMeta.name}）`,
    }
  }

  // locator.kind === 'region'
  const orientedRegion = {
    x: locator.x,
    y: locator.y,
    w: locator.w,
    h: locator.h,
  }

  if (geometry) {
    const orientation = geometry.orientation ?? 1
    const dimsRes = getOrientedImageDimensions(geometry.rawWidth, geometry.rawHeight, orientation)
    if (!dimsRes.ok) return dimsRes
    const rawRegionRes = orientedRegionToRawRegion(orientedRegion, orientation)
    if (!rawRegionRes.ok) return rawRegionRes
    const orientedPixelRes = regionLocatorToOrientedPixelBounds(
      locator,
      dimsRes.value.width,
      dimsRes.value.height,
    )
    if (!orientedPixelRes.ok) return orientedPixelRes
    const rawPixelRes = regionLocatorToRawPixelBounds(
      locator,
      geometry.rawWidth,
      geometry.rawHeight,
      orientation,
    )
    if (!rawPixelRes.ok) return rawPixelRes

    return {
      ok: true,
      precision: 'region',
      pinnedRef: validated.value,
      sourceDetail: detail,
      page: locator.page,
      fileId: receiptSlot.fileId,
      localFileId: receiptSlot.localFileId,
      fileName: fileMeta.name,
      mediaType: fileMeta.mediaType,
      orientedRegion,
      rawRegion: rawRegionRes.value,
      orientation,
      orientedDimensions: dimsRes.value,
      orientedPixelBounds: orientedPixelRes.value,
      rawPixelBounds: rawPixelRes.value,
      summary: `v${detail.version} · 第 ${locator.page} 页（${fileMeta.name}，EXIF ${orientation}）归一化区域`,
    }
  }

  return {
    ok: true,
    precision: 'region',
    pinnedRef: validated.value,
    sourceDetail: detail,
    page: locator.page,
    fileId: receiptSlot.fileId,
    localFileId: receiptSlot.localFileId,
    fileName: fileMeta.name,
    mediaType: fileMeta.mediaType,
    orientedRegion,
    summary: `v${detail.version} · 第 ${locator.page} 页（${fileMeta.name}）归一化区域`,
  }
}

/**
 * Projects a pinned SourceRef onto another version of the same source for display/navigation
 * while ALWAYS preserving pinnedRef immutable at its original version.
 * Handles cross-version file reordering by matching immutable fileId, and refuses to guess
 * coordinates when content was derived or replaced.
 */
export function projectSourceRefToTargetVersion(
  ref: SourceRef,
  sourceVersions: readonly SourceDetail[],
  targetVersion: number,
): CrossVersionProjection {
  if (!isValidPositiveInt(targetVersion)) {
    return {
      ok: false,
      code: 'INVALID_SOURCE_VERSION',
      message: '目标来源版本号须为正整数。',
    }
  }

  const resolvedPinned = resolvePinnedSourceRef(ref, sourceVersions)
  if (!resolvedPinned.ok) {
    return resolvedPinned
  }

  const pinnedRef = resolvedPinned.pinnedRef
  const pinnedDetail = resolvedPinned.sourceDetail

  if (targetVersion === pinnedRef.version) {
    return {
      ok: true,
      status: 'exact',
      pinnedRef,
      targetVersion,
      projectedRef: cloneSourceRef(pinnedRef),
      ...(resolvedPinned.precision === 'page' || resolvedPinned.precision === 'region'
        ? {
            fileId: resolvedPinned.fileId,
            fromPage: resolvedPinned.page,
            toPage: resolvedPinned.page,
          }
        : {}),
      note: `当前即固定引用的原版本 v${pinnedRef.version}。`,
    }
  }

  const targetDetail = findVersionDetail(sourceVersions, pinnedRef.sourceId, targetVersion)
  if (!targetDetail) {
    return {
      ok: true,
      status: 'unmappable',
      reason: 'TARGET_VERSION_MISSING',
      pinnedRef,
      targetVersion,
      projectedRef: null,
      note: `未提供目标版本 v${targetVersion} 的来源详情；引用仍固定在原版本 v${pinnedRef.version}。`,
    }
  }

  const targetIntegrity = validateSourceDetailIntegrity(targetDetail)
  if (!targetIntegrity.ok) {
    return {
      ok: true,
      status: 'unmappable',
      reason: 'SOURCE_CONTENT_CHANGED',
      pinnedRef,
      targetVersion,
      projectedRef: null,
      note: `目标版本 v${targetVersion} 清单与回执存在矛盾（${targetIntegrity.message}），拒绝映射；引用保持固定于 v${pinnedRef.version}。`,
    }
  }

  // Bidirectional cross-version file identity consistency for managed sources:
  // Within the same sourceId, any shared fileId must retain identical (localFileId, sha256),
  // and any shared localFileId must retain identical (fileId, sha256).
  if (pinnedDetail.source.kind === 'managed' && targetDetail.source.kind === 'managed') {
    const pinnedByFileId = new Map<string, { localFileId: string, sha256: string }>()
    const pinnedByLocalId = new Map<string, { fileId: string, sha256: string }>()
    for (let i = 0; i < pinnedDetail.files.length; i += 1) {
      const slot = pinnedDetail.files[i]!
      const meta = pinnedDetail.source.files[i]!
      pinnedByFileId.set(slot.fileId, {
        localFileId: slot.localFileId,
        sha256: meta.sha256,
      })
      pinnedByLocalId.set(slot.localFileId, {
        fileId: slot.fileId,
        sha256: meta.sha256,
      })
    }
    for (let i = 0; i < targetDetail.files.length; i += 1) {
      const slot = targetDetail.files[i]!
      const meta = targetDetail.source.files[i]!
      const prevByFile = pinnedByFileId.get(slot.fileId)
      if (
        prevByFile &&
        (prevByFile.localFileId !== slot.localFileId || prevByFile.sha256 !== meta.sha256)
      ) {
        return {
          ok: true,
          status: 'unmappable',
          reason: 'SOURCE_CONTENT_CHANGED',
          pinnedRef,
          targetVersion,
          projectedRef: null,
          note: `v${targetVersion} 中共享 fileId 的原件槽位与 v${pinnedRef.version} 矛盾，拒绝自动映射；引用保持固定于 v${pinnedRef.version}。`,
        }
      }
      const prevByLocal = pinnedByLocalId.get(slot.localFileId)
      if (
        prevByLocal &&
        (prevByLocal.fileId !== slot.fileId || prevByLocal.sha256 !== meta.sha256)
      ) {
        return {
          ok: true,
          status: 'unmappable',
          reason: 'SOURCE_CONTENT_CHANGED',
          pinnedRef,
          targetVersion,
          projectedRef: null,
          note: `v${targetVersion} 中共享 localFileId 的原件回执与 v${pinnedRef.version} 矛盾，拒绝自动映射；引用保持固定于 v${pinnedRef.version}。`,
        }
      }
    }
  }

  // Whole-source (no precision) NEVER fabricates a locator when projected.
  if (resolvedPinned.precision === 'none') {
    const projected: SourceRef = {
      sourceId: pinnedRef.sourceId,
      version: targetVersion,
    }
    return {
      ok: true,
      status: 'whole_source',
      pinnedRef,
      targetVersion,
      projectedRef: projected,
      note: `该引用无精细选区，跨版本查看 v${targetVersion} 时仍为整件引用（未补造坐标），原始引用保持固定于 v${pinnedRef.version}。`,
    }
  }

  if (resolvedPinned.precision === 'page' || resolvedPinned.precision === 'region') {
    if (targetDetail.source.kind !== 'managed') {
      return {
        ok: true,
        status: 'unmappable',
        reason: 'SOURCE_KIND_CHANGED',
        pinnedRef,
        targetVersion,
        projectedRef: null,
        note: `v${targetVersion} 不再是托管多页来源，无法映射页/区域定位；请回看原始固定版本 v${pinnedRef.version}。`,
      }
    }

    const matchingIndices: number[] = []
    for (let i = 0; i < targetDetail.files.length; i += 1) {
      if (targetDetail.files[i]?.fileId === resolvedPinned.fileId) {
        matchingIndices.push(i)
      }
    }

    if (matchingIndices.length === 0) {
      return {
        ok: true,
        status: 'unmappable',
        reason: 'FILE_NOT_IN_TARGET_VERSION',
        pinnedRef,
        targetVersion,
        projectedRef: null,
        note: `原固定页对应的原件文件在 v${targetVersion} 中不存在（可能为派生版本），拒绝猜测新页码；引用仍固定于 v${pinnedRef.version} 第 ${resolvedPinned.page} 页。`,
      }
    }

    if (matchingIndices.length > 1) {
      return {
        ok: true,
        status: 'unmappable',
        reason: 'AMBIGUOUS_FILE_IN_TARGET_VERSION',
        pinnedRef,
        targetVersion,
        projectedRef: null,
        note: `v${targetVersion} 中存在重复文件标识，无法唯一映射页码；引用保持固定于 v${pinnedRef.version}。`,
      }
    }

    const targetIndex = matchingIndices[0]!
    const targetFileMeta = targetDetail.source.files[targetIndex]
    const targetReceiptSlot = targetDetail.files[targetIndex]!
    const pinnedFileMeta =
      pinnedDetail.source.kind === 'managed'
        ? pinnedDetail.source.files[resolvedPinned.page - 1]
        : undefined
    if (
      !targetFileMeta ||
      !pinnedFileMeta ||
      targetFileMeta.localFileId !== targetReceiptSlot.localFileId ||
      targetFileMeta.localFileId !== pinnedFileMeta.localFileId ||
      targetFileMeta.sha256 !== pinnedFileMeta.sha256
    ) {
      return {
        ok: true,
        status: 'unmappable',
        reason: 'SOURCE_CONTENT_CHANGED',
        pinnedRef,
        targetVersion,
        projectedRef: null,
        note: `v${targetVersion} 对应槽位元数据或摘要不一致，拒绝自动映射；引用保持固定于 v${pinnedRef.version}。`,
      }
    }

    const toPage = targetIndex + 1
    const projectedLocator =
      resolvedPinned.precision === 'page'
        ? ({ kind: 'page', page: toPage } as const)
        : ({
            kind: 'region',
            page: toPage,
            x: resolvedPinned.orientedRegion.x,
            y: resolvedPinned.orientedRegion.y,
            w: resolvedPinned.orientedRegion.w,
            h: resolvedPinned.orientedRegion.h,
          } as const)

    const projectedRef: SourceRef = {
      sourceId: pinnedRef.sourceId,
      version: targetVersion,
      locator: projectedLocator,
    }

    if (toPage === resolvedPinned.page) {
      return {
        ok: true,
        status: 'unchanged_position',
        pinnedRef,
        targetVersion,
        projectedRef,
        fileId: resolvedPinned.fileId,
        fromPage: resolvedPinned.page,
        toPage,
        note: `固定于 v${pinnedRef.version} 第 ${resolvedPinned.page} 页，在 v${targetVersion} 中位置未变（仍为第 ${toPage} 页）。`,
      }
    }

    return {
      ok: true,
      status: 'reordered',
      pinnedRef,
      targetVersion,
      projectedRef,
      fileId: resolvedPinned.fileId,
      fromPage: resolvedPinned.page,
      toPage,
      note: `固定于 v${pinnedRef.version} 第 ${resolvedPinned.page} 页（${resolvedPinned.fileName}）；在 v${targetVersion} 重排后对应第 ${toPage} 页，原引用版本保持不变。`,
    }
  }

  if (resolvedPinned.precision === 'text') {
    if (targetDetail.source.kind !== 'text') {
      return {
        ok: true,
        status: 'unmappable',
        reason: 'SOURCE_KIND_CHANGED',
        pinnedRef,
        targetVersion,
        projectedRef: null,
        note: `v${targetVersion} 不是文本来源，无法映射文本选区；请回看原始固定版本 v${pinnedRef.version}。`,
      }
    }
    if (
      pinnedDetail.source.kind === 'text' &&
      targetDetail.source.text === pinnedDetail.source.text
    ) {
      return {
        ok: true,
        status: 'unchanged_text',
        pinnedRef,
        targetVersion,
        projectedRef: {
          sourceId: pinnedRef.sourceId,
          version: targetVersion,
          locator: { ...resolvedPinned.excerpt.locator },
        },
        note: `v${targetVersion} 原文未变动（如仅补充备注），选区码点位置与 v${pinnedRef.version} 一致；原始引用保持固定于 v${pinnedRef.version}。`,
      }
    }
    return {
      ok: true,
      status: 'unmappable',
      reason: 'TEXT_CHANGED_IN_TARGET_VERSION',
      pinnedRef,
      targetVersion,
      projectedRef: null,
      note: `v${targetVersion} 文本内容已派生变更，严禁沿用旧码点偏移；请回看原始固定版本 v${pinnedRef.version}。`,
    }
  }

  // resolvedPinned.precision === 'cell'
  if (targetDetail.source.kind !== pinnedDetail.source.kind) {
    return {
      ok: true,
      status: 'unmappable',
      reason: 'SOURCE_KIND_CHANGED',
      pinnedRef,
      targetVersion,
      projectedRef: null,
      note: `v${targetVersion} 来源类型已变更，无法映射单元格引用；请回看原版本 v${pinnedRef.version}。`,
    }
  }

  if (pinnedDetail.source.kind === 'external' && targetDetail.source.kind === 'external') {
    const sameExternal =
      pinnedDetail.source.locator === targetDetail.source.locator &&
      (pinnedDetail.source.device ?? null) === (targetDetail.source.device ?? null) &&
      (pinnedDetail.source.details?.device ?? null) ===
        (targetDetail.source.details?.device ?? null) &&
      (pinnedDetail.source.details?.filename ?? null) ===
        (targetDetail.source.details?.filename ?? null)
    if (sameExternal) {
      return {
        ok: true,
        status: 'unchanged_cell',
        pinnedRef,
        targetVersion,
        projectedRef: {
          sourceId: pinnedRef.sourceId,
          version: targetVersion,
          locator: {
            kind: 'cell',
            sheet: resolvedPinned.sheet,
            row: resolvedPinned.row,
            column: resolvedPinned.column,
          },
        },
        note: `外部位置、设备与文件名均未变更，单元格坐标保留用于参考；原始引用保持固定于 v${pinnedRef.version}。`,
      }
    }
    return {
      ok: true,
      status: 'unmappable',
      reason: 'SOURCE_CONTENT_CHANGED',
      pinnedRef,
      targetVersion,
      projectedRef: null,
      note: `v${targetVersion} 外部文件位置、设备或文件名已变更，拒绝沿用旧单元格坐标；请核对原版本 v${pinnedRef.version}。`,
    }
  }

  if (pinnedDetail.source.kind === 'managed' && targetDetail.source.kind === 'managed') {
    const pinnedMetaFiles = pinnedDetail.source.files
    const targetMetaFiles = targetDetail.source.files
    const sameFiles =
      pinnedDetail.files.length === targetDetail.files.length &&
      pinnedMetaFiles.length === pinnedDetail.files.length &&
      targetMetaFiles.length === targetDetail.files.length &&
      pinnedDetail.files.every((slot, idx) => {
        const targetSlot = targetDetail.files[idx]
        const pinnedMeta = pinnedMetaFiles[idx]
        const targetMeta = targetMetaFiles[idx]
        return (
          targetSlot !== undefined &&
          slot.fileId === targetSlot.fileId &&
          slot.localFileId === targetSlot.localFileId &&
          pinnedMeta !== undefined &&
          targetMeta !== undefined &&
          slot.localFileId === pinnedMeta.localFileId &&
          targetSlot.localFileId === targetMeta.localFileId &&
          pinnedMeta.sha256 === targetMeta.sha256 &&
          pinnedMeta.bytes === targetMeta.bytes &&
          pinnedMeta.mediaType === targetMeta.mediaType &&
          pinnedMeta.name === targetMeta.name
        )
      })
    if (sameFiles) {
      return {
        ok: true,
        status: 'unchanged_cell',
        pinnedRef,
        targetVersion,
        projectedRef: {
          sourceId: pinnedRef.sourceId,
          version: targetVersion,
          locator: {
            kind: 'cell',
            sheet: resolvedPinned.sheet,
            row: resolvedPinned.row,
            column: resolvedPinned.column,
          },
        },
        note: `v${targetVersion} 托管文件与摘要未变，单元格坐标与 v${pinnedRef.version} 一致；原始引用保持固定于 v${pinnedRef.version}。`,
      }
    }
  }

  return {
    ok: true,
    status: 'unmappable',
    reason: 'SOURCE_CONTENT_CHANGED',
    pinnedRef,
    targetVersion,
    projectedRef: null,
    note: `v${targetVersion} 托管表格文件已变更或重排，拒绝猜测新单元格坐标；请回看原始固定版本 v${pinnedRef.version}。`,
  }
}
