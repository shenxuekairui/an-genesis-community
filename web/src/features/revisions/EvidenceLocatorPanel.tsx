import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { Locator, SourceRef } from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import {
  EXIF_ORIENTATIONS,
  countCodePoints,
  createCellLocator,
  createRegionLocator,
  createSourceRef,
  createTextLocator,
  createWholeSourceRef,
  extractTextLocatorExcerpt,
  formatA1CellAddress,
  formatLocatorLabel,
  getOrientedImageDimensions,
  orientedRegionToRawRegion,
  parseA1CellAddress,
  regionLocatorToOrientedPixelBounds,
  regionLocatorToRawPixelBounds,
  utf16RangeToTextLocator,
  validateSourceRefForSourceDetail,
  type ExifOrientation,
  type ResolvedPinnedSourceRef,
} from '../../../../modules/evidence/index.ts'
import {
  getExifCssTransform,
  isSafeRasterPreviewUrl,
  resolveEvidenceCards,
} from './revision-controller.ts'
import type { SourcePagePreviewAsset } from './types.ts'
import { catalogImageFormat, maxCatalogImageBytes, singleImageFile } from './single-image.ts'
import styles from './revisions.module.css'

export type EvidenceLocatorPanelProps = {
  readonly sourceRefs: readonly SourceRef[]
  readonly inspectedRef?: SourceRef | undefined
  readonly sourceVersions: readonly SourceDetail[]
  readonly pageAssets: readonly SourcePagePreviewAsset[]
  readonly readOnly?: boolean | undefined
  readonly onCreateSourceRef?: ((ref: SourceRef) => void) | undefined
  readonly onInspectPinnedRef?:
    | ((ref: SourceRef, resolved: ResolvedPinnedSourceRef) => void)
    | undefined
}

type BuilderMode = 'text' | 'region' | 'cell' | 'none'

const BUILDER_MODES: ReadonlyArray<{ readonly id: BuilderMode, readonly label: string }> = [
  { id: 'text', label: '文本码点' },
  { id: 'region', label: '旋转图区域' },
  { id: 'cell', label: '表格单元格' },
  { id: 'none', label: '整件无精度' },
]

function parseStrictNumber(raw: string): number {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return Number.NaN
  return Number(trimmed)
}

function formatPrecisionBadge(resolved: ResolvedPinnedSourceRef): string {
  if (!resolved.ok) return '定位校验失败'
  switch (resolved.precision) {
    case 'none':
      return '整件（无精细选区）'
    case 'text':
      return '文本码点'
    case 'page':
      return '托管整页'
    case 'region':
      return '旋转图归一化区域'
    case 'cell':
      return '工作表单元格'
  }
}

export function EvidenceLocatorPanel({
  sourceRefs,
  inspectedRef,
  sourceVersions,
  pageAssets,
  readOnly = false,
  onCreateSourceRef,
  onInspectPinnedRef,
}: EvidenceLocatorPanelProps) {
  const baseId = useId()
  const [compareVersionByKey, setCompareVersionByKey] = useState<Record<string, number>>({})
  const [builderMode, setBuilderMode] = useState<BuilderMode>('text')
  const [builderError, setBuilderError] = useState<string | null>(null)
  const [builderNotice, setBuilderNotice] = useState<string | null>(null)

  const textSources = useMemo(
    () => sourceVersions.filter((item) => item.source.kind === 'text'),
    [sourceVersions],
  )
  const managedSources = useMemo(
    () => sourceVersions.filter((item) => item.source.kind === 'managed'),
    [sourceVersions],
  )
  const cellSources = useMemo(
    () => sourceVersions.filter((item) => item.source.kind !== 'text'),
    [sourceVersions],
  )

  const [selectedTextSourceKey, setSelectedTextSourceKey] = useState<string>('')
  const [textStartInput, setTextStartInput] = useState<string>('0')
  const [textEndInput, setTextEndInput] = useState<string>('6')
  const textAreaRef = useRef<HTMLTextAreaElement>(null)

  const [selectedManagedSourceKey, setSelectedManagedSourceKey] = useState<string>('')
  const [regionPageInput, setRegionPageInput] = useState<string>('1')
  const [regionOrientation, setRegionOrientation] = useState<ExifOrientation>(6)
  const [regionXInput, setRegionXInput] = useState<string>('0.1')
  const [regionYInput, setRegionYInput] = useState<string>('0.15')
  const [regionWInput, setRegionWInput] = useState<string>('0.45')
  const [regionHInput, setRegionHInput] = useState<string>('0.35')

  const [selectedCellSourceKey, setSelectedCellSourceKey] = useState<string>('')
  const [cellSheetInput, setCellSheetInput] = useState<string>('电化学汇总')
  const [cellRowInput, setCellRowInput] = useState<string>('5')
  const [cellColInput, setCellColInput] = useState<string>('3')
  const [cellA1Input, setCellA1Input] = useState<string>('C5')

  const [selectedWholeSourceKey, setSelectedWholeSourceKey] = useState<string>('')

  const cards = useMemo(
    () => resolveEvidenceCards(sourceRefs, sourceVersions, pageAssets, compareVersionByKey),
    [sourceRefs, sourceVersions, pageAssets, compareVersionByKey],
  )

  // A filename hit may identify the only image in a whole-source citation.
  // Resolve it only for display. Keep the citation, badge and comparison unchanged.
  const image = useMemo(() => {
    if (inspectedRef?.locator?.kind !== 'page' || inspectedRef.locator.page !== 1) return
    const [page] = resolveEvidenceCards([inspectedRef], sourceVersions, pageAssets, {})
    if (!page?.resolved.ok || page.resolved.precision !== 'page') return
    const file = singleImageFile(page.resolved.sourceDetail, inspectedRef)
    if (!file) return
    // Reflect catalog-previews.ts limits without loading the file again or guessing a decode failure.
    const unsupported = !catalogImageFormat(file.mediaType)
    const reason = unsupported ? '这里不支持预览这种图片格式。'
      : file.bytes > maxCatalogImageBytes ? `图片超过这里的 ${maxCatalogImageBytes / 1024 / 1024} MiB 预览上限。`
      : !page.previewAsset ? '未取得可安全显示的原图预览。' : null
    const action = file.bytes > 0 && (!unsupported || file.mediaType === 'image/webp') ? '查看原图' : '下载附件'
    return { page, file, reason, action }
  }, [inspectedRef, sourceVersions, pageAssets])

  const activeTextDetail = useMemo(() => {
    const picked = textSources.find(
      (item) => `${item.sourceId}@${item.version}` === selectedTextSourceKey,
    )
    return picked ?? textSources[0] ?? null
  }, [textSources, selectedTextSourceKey])

  const activeManagedDetail = useMemo(() => {
    const picked = managedSources.find(
      (item) => `${item.sourceId}@${item.version}` === selectedManagedSourceKey,
    )
    return picked ?? managedSources[0] ?? null
  }, [managedSources, selectedManagedSourceKey])

  const activeCellDetail = useMemo(() => {
    const picked = cellSources.find(
      (item) => `${item.sourceId}@${item.version}` === selectedCellSourceKey,
    )
    return picked ?? cellSources[0] ?? null
  }, [cellSources, selectedCellSourceKey])

  const activeWholeDetail = useMemo(() => {
    const picked = sourceVersions.find(
      (item) => `${item.sourceId}@${item.version}` === selectedWholeSourceKey,
    )
    return picked ?? sourceVersions[0] ?? null
  }, [sourceVersions, selectedWholeSourceKey])

  const activeManagedPage = Number.parseInt(regionPageInput, 10)
  const activeManagedAssetLookup = useMemo((): {
    readonly asset: SourcePagePreviewAsset | null
    readonly conflictError: string | null
  } => {
    if (!activeManagedDetail || !Number.isSafeInteger(activeManagedPage)) {
      return { asset: null, conflictError: null }
    }
    const matches = pageAssets.filter(
      (asset) =>
        asset.sourceId === activeManagedDetail.sourceId &&
        asset.version === activeManagedDetail.version &&
        asset.page === activeManagedPage,
    )
    if (matches.length === 0) return { asset: null, conflictError: null }
    const first = matches[0]!
    for (let i = 1; i < matches.length; i += 1) {
      const next = matches[i]!
      if (next.rawWidth !== first.rawWidth || next.rawHeight !== first.rawHeight) {
        return {
          asset: null,
          conflictError: `第 ${activeManagedPage} 页上报了相互矛盾的图像宽高，拒绝取首个推导原像素。`,
        }
      }
      if (next.orientation !== first.orientation) {
        return {
          asset: null,
          conflictError: `第 ${activeManagedPage} 页上报了相互矛盾的 EXIF 方向（${first.orientation} 与 ${next.orientation}），拒绝取首个推导原像素。`,
        }
      }
    }
    return { asset: first, conflictError: null }
  }, [activeManagedDetail, activeManagedPage, pageAssets])

  const activeManagedAsset = activeManagedAssetLookup.asset
  const activeManagedAssetConflictError = activeManagedAssetLookup.conflictError

  const effectiveOrientation: ExifOrientation = activeManagedAsset?.orientation ?? regionOrientation

  const liveTextPreview = useMemo(() => {
    if (!activeTextDetail || activeTextDetail.source.kind !== 'text') return null
    const start = parseStrictNumber(textStartInput)
    const end = parseStrictNumber(textEndInput)
    const locRes = createTextLocator(start, end)
    if (!locRes.ok) return locRes
    return extractTextLocatorExcerpt(activeTextDetail.source.text, locRes.value, 12)
  }, [activeTextDetail, textStartInput, textEndInput])

  const liveRegionPreview = useMemo(() => {
    if (activeManagedAssetConflictError !== null) {
      return {
        ok: false as const,
        code: 'INVALID_ORIENTATION' as const,
        message: activeManagedAssetConflictError,
      }
    }
    const page = parseStrictNumber(regionPageInput)
    const x = parseStrictNumber(regionXInput)
    const y = parseStrictNumber(regionYInput)
    const w = parseStrictNumber(regionWInput)
    const h = parseStrictNumber(regionHInput)
    const locRes = createRegionLocator(page, x, y, w, h)
    if (!locRes.ok) return locRes
    const rawRectRes = orientedRegionToRawRegion(
      { x: locRes.value.x, y: locRes.value.y, w: locRes.value.w, h: locRes.value.h },
      effectiveOrientation,
    )
    if (!rawRectRes.ok) return rawRectRes
    if (!activeManagedAsset) {
      return {
        ok: true as const,
        value: {
          locator: locRes.value,
          rawRegion: rawRectRes.value,
          orientedDims: null,
          orientedPx: null,
          rawPx: null,
        },
      }
    }
    const dimsRes = getOrientedImageDimensions(
      activeManagedAsset.rawWidth,
      activeManagedAsset.rawHeight,
      effectiveOrientation,
    )
    if (!dimsRes.ok) return dimsRes
    const orientedPx = regionLocatorToOrientedPixelBounds(
      locRes.value,
      dimsRes.value.width,
      dimsRes.value.height,
    )
    if (!orientedPx.ok) return orientedPx
    const rawPx = regionLocatorToRawPixelBounds(
      locRes.value,
      activeManagedAsset.rawWidth,
      activeManagedAsset.rawHeight,
      effectiveOrientation,
    )
    if (!rawPx.ok) return rawPx
    return {
      ok: true as const,
      value: {
        locator: locRes.value,
        orientedDims: dimsRes.value,
        rawRegion: rawRectRes.value,
        orientedPx: orientedPx.value,
        rawPx: rawPx.value,
      },
    }
  }, [
    regionPageInput,
    regionXInput,
    regionYInput,
    regionWInput,
    regionHInput,
    activeManagedAsset,
    activeManagedAssetConflictError,
    effectiveOrientation,
  ])

  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([])

  const handleBuilderTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    event.preventDefault()
    const delta = event.key === 'ArrowRight' ? 1 : -1
    const nextIdx = (index + delta + BUILDER_MODES.length) % BUILDER_MODES.length
    const nextMode = BUILDER_MODES[nextIdx]
    if (!nextMode) return
    setBuilderMode(nextMode.id)
    setBuilderError(null)
    setBuilderNotice(null)
    tabButtonRefs.current[nextIdx]?.focus()
  }

  const handleConvertTextareaSelection = () => {
    setBuilderError(null)
    setBuilderNotice(null)
    if (!activeTextDetail || activeTextDetail.source.kind !== 'text') {
      setBuilderError('当前未提供可定位的文本来源。')
      return
    }
    const el = textAreaRef.current
    if (!el) return
    const selStart = el.selectionStart ?? 0
    const selEnd = el.selectionEnd ?? 0
    const res = utf16RangeToTextLocator(activeTextDetail.source.text, selStart, selEnd)
    if (!res.ok) {
      setBuilderError(res.message)
      return
    }
    setTextStartInput(String(res.value.start))
    setTextEndInput(String(res.value.end))
    setBuilderNotice(
      `已按 UTF-16 [${selStart}, ${selEnd}) 换算为精确 Unicode 码点区间 [${res.value.start}, ${res.value.end})。`,
    )
  }

  const handleApplyA1Address = () => {
    setBuilderError(null)
    const parsed = parseA1CellAddress(cellA1Input)
    if (!parsed.ok) {
      setBuilderError(parsed.message)
      return
    }
    setCellRowInput(String(parsed.value.row))
    setCellColInput(String(parsed.value.column))
    setBuilderNotice(`已解析 ${cellA1Input.trim().toUpperCase()} 为第 ${parsed.value.row} 行第 ${parsed.value.column} 列。`)
  }

  const handleCreateLocatorRef = () => {
    setBuilderError(null)
    setBuilderNotice(null)

    let targetDetail: SourceDetail | null = null
    let locator: Locator | undefined

    if (builderMode === 'text') {
      targetDetail = activeTextDetail
      if (!targetDetail) {
        setBuilderError('未找到可用的文本来源版本。')
        return
      }
      const res = createTextLocator(parseStrictNumber(textStartInput), parseStrictNumber(textEndInput))
      if (!res.ok) {
        setBuilderError(res.message)
        return
      }
      locator = res.value
    } else if (builderMode === 'region') {
      targetDetail = activeManagedDetail
      if (!targetDetail) {
        setBuilderError('未找到可用的托管图像来源版本。')
        return
      }
      if (!liveRegionPreview.ok) {
        setBuilderError(liveRegionPreview.message)
        return
      }
      locator = liveRegionPreview.value.locator
    } else if (builderMode === 'cell') {
      targetDetail = activeCellDetail
      if (!targetDetail) {
        setBuilderError('未找到可用的表格或外部位置来源版本。')
        return
      }
      const res = createCellLocator(
        cellSheetInput,
        parseStrictNumber(cellRowInput),
        parseStrictNumber(cellColInput),
      )
      if (!res.ok) {
        setBuilderError(res.message)
        return
      }
      locator = res.value
    } else {
      targetDetail = activeWholeDetail
      if (!targetDetail) {
        setBuilderError('未找到可用的来源版本。')
        return
      }
      locator = undefined
    }

    const refRes =
      locator === undefined
        ? createWholeSourceRef(targetDetail.sourceId, targetDetail.version)
        : createSourceRef(targetDetail.sourceId, targetDetail.version, locator)
    if (!refRes.ok) {
      setBuilderError(refRes.message)
      return
    }

    const verified = validateSourceRefForSourceDetail(refRes.value, targetDetail)
    if (!verified.ok) {
      setBuilderError(verified.message)
      return
    }

    if (readOnly || !onCreateSourceRef) {
      setBuilderNotice(
        `已完成 K3 定位校验（只读预览，未写入）：v${verified.value.version} · ${formatLocatorLabel(verified.value.locator)}`,
      )
      return
    }

    onCreateSourceRef(verified.value)
    setBuilderNotice(
      `已固定至来源 v${verified.value.version}：${formatLocatorLabel(verified.value.locator)}`,
    )
  }

  return (
    <div className={styles.panelStack} data-panel="evidence-locators">
      <section className={styles.card} aria-labelledby={`${baseId}-pinned-heading`}>
        <h2 id={`${baseId}-pinned-heading`} className={styles.sectionHeading}>
          已固定原件片段引用（共 {cards.length} 项）
        </h2>
        <p className={styles.helperText}>
          每条引用严格绑定创建时的来源版本；来源重排或派生新版本时可对照查看映射位置，但原引用版本号绝不漂移，无精细定位时绝不补造坐标。
        </p>

        {cards.length === 0 ? (
          <div className={styles.noticeInfo} data-testid="evidence-empty-state">
            当前记录尚未关联原件片段引用，可在下方新建并校验定位。
          </div>
        ) : (
          <div className={styles.evidenceGrid}>
            {cards.map((card, idx) => {
              const { resolved: pinned, projection } = card
              const match = pinned.ok && pinned.precision === 'none' && image &&
                image.page.ref.sourceId === card.ref.sourceId && image.page.ref.version === card.ref.version ? image : null
              const { resolved, previewAsset } = match && !match.reason ? match.page : card
              const canRenderImg =
                previewAsset !== null && isSafeRasterPreviewUrl(previewAsset.imageUrl)
              const exifMeta =
                previewAsset !== null ? getExifCssTransform(previewAsset.orientation) : null

              return (
                <article
                  key={card.key}
                  className={styles.evidenceCard}
                  data-evidence-card={idx}
                  data-pinned-version={card.ref.version}
                  data-precision={pinned.ok ? pinned.precision : 'error'}
                >
                  <div className={styles.evidenceCardHeader}>
                    <div className={styles.badgeRow}>
                      <span className={`${styles.badge} ${styles.badgeRef}`}>
                        固定 v{card.ref.version}
                      </span>
                      <span className={styles.badge}>{formatPrecisionBadge(pinned)}</span>
                    </div>
                    <button
                      type="button"
                      className={styles.secondaryBtn}
                      onClick={() => onInspectPinnedRef?.(card.ref, pinned)}
                    >
                      核验原件
                    </button>
                  </div>

                  {!resolved.ok ? (
                    <div className={styles.alert} role="alert" data-testid={`evidence-error-${idx}`}>
                      <strong>固定定位校验失败（{resolved.code}）</strong>
                      <span>{resolved.message}</span>
                    </div>
                  ) : (
                    <>
                      <p className={styles.monoMeta}>{pinned.ok && pinned.summary}</p>

                      {pinned.ok && pinned.precision === 'none' && (
                        <div className={styles.noticeInfo} data-testid={`evidence-none-${idx}`}>
                          无精细选区：仅整件指向 v{pinned.pinnedRef.version}（已确认未补造页/区域/码点/单元格坐标）。
                        </div>
                      )}
                      {match?.reason && (
                        <p className={styles.noticeInfo} role="status">
                          {match.reason}请在「来源库」核对 <bdi>{match.file.name}</bdi> 的第 {card.ref.version} 版，
                          选择「{match.action}」。
                        </p>
                      )}

                      {resolved.precision === 'text' && (
                        <>
                          <div className={styles.excerptBox} data-testid={`evidence-text-excerpt-${idx}`}>
                            <span>{resolved.excerpt.beforeContext}</span>
                            <mark className={styles.excerptMark}>{resolved.excerpt.text}</mark>
                            <span>{resolved.excerpt.afterContext}</span>
                          </div>
                          <p className={styles.monoMeta}>
                            Unicode 码点 [{resolved.excerpt.locator.start}, {resolved.excerpt.locator.end})（共{' '}
                            {resolved.excerpt.codePointCount} 码点）· UTF-16 [{resolved.excerpt.utf16Range.start},{' '}
                            {resolved.excerpt.utf16Range.end})
                          </p>
                        </>
                      )}

                      {resolved.precision === 'cell' && (
                        <div className={styles.excerptBox} data-testid={`evidence-cell-${idx}`}>
                          工作表「{resolved.sheet}」· {resolved.a1Address}（第 {resolved.row} 行，第{' '}
                          {resolved.column} 列）
                          {resolved.sourceDetail.source.kind === 'external'
                            ? ' · 外部文件仅登记位置与单元格坐标，不读取外部字节'
                            : ''}
                        </div>
                      )}

                      {(resolved.precision === 'page' || resolved.precision === 'region') && (
                        <>
                          <p className={styles.monoMeta}>
                            原件页：第 {resolved.page} 页 · {resolved.fileName} · fileId{' '}
                            {resolved.fileId.slice(0, 8)}…
                          </p>

                          {previewAsset !== null && !canRenderImg && (
                            <div className={styles.alert} role="alert" data-testid={`unsafe-preview-${idx}`}>
                              预览地址未通过同源光栅图像校验，已阻断挂载图片元素。
                            </div>
                          )}

                          {previewAsset !== null && canRenderImg && exifMeta && (
                            <div
                              className={styles.imageStage}
                              style={{
                                aspectRatio: exifMeta.swapsAxes
                                  ? `${previewAsset.rawHeight} / ${previewAsset.rawWidth}`
                                  : `${previewAsset.rawWidth} / ${previewAsset.rawHeight}`,
                              }}
                              data-testid={`evidence-image-stage-${idx}`}
                            >
                              <div className={styles.imageInner}>
                                <img
                                  src={previewAsset.imageUrl}
                                  alt={previewAsset.alt ?? `${resolved.fileName} 第 ${resolved.page} 页`}
                                  className={styles.previewImg}
                                  style={
                                    exifMeta.swapsAxes
                                      ? {
                                          width: `${(previewAsset.rawWidth / previewAsset.rawHeight) * 100}%`,
                                          height: `${(previewAsset.rawHeight / previewAsset.rawWidth) * 100}%`,
                                          maxWidth: 'none',
                                          maxHeight: 'none',
                                          transform: exifMeta.transform,
                                        }
                                      : { transform: exifMeta.transform }
                                  }
                                />
                              </div>
                              {resolved.precision === 'region' && (
                                <div
                                  className={styles.regionOverlay}
                                  data-testid={`evidence-region-overlay-${idx}`}
                                  style={{
                                    left: `${resolved.orientedRegion.x * 100}%`,
                                    top: `${resolved.orientedRegion.y * 100}%`,
                                    width: `${resolved.orientedRegion.w * 100}%`,
                                    height: `${resolved.orientedRegion.h * 100}%`,
                                  }}
                                />
                              )}
                            </div>
                          )}

                          {resolved.precision === 'region' && (
                            <p className={styles.monoMeta} data-testid={`evidence-region-meta-${idx}`}>
                              定向区域 ({resolved.orientedRegion.x.toFixed(3)},{' '}
                              {resolved.orientedRegion.y.toFixed(3)},{' '}
                              {resolved.orientedRegion.w.toFixed(3)}×
                              {resolved.orientedRegion.h.toFixed(3)})
                              {resolved.orientation !== undefined ? ` · EXIF ${resolved.orientation}` : ''}
                              {resolved.orientedPixelBounds
                                ? ` · 定向像素 [${resolved.orientedPixelBounds.left},${resolved.orientedPixelBounds.top} ${resolved.orientedPixelBounds.width}×${resolved.orientedPixelBounds.height}]`
                                : ''}
                              {resolved.rawPixelBounds
                                ? ` · 原始像素 [${resolved.rawPixelBounds.left},${resolved.rawPixelBounds.top} ${resolved.rawPixelBounds.width}×${resolved.rawPixelBounds.height}]`
                                : ''}
                            </p>
                          )}
                        </>
                      )}

                      {card.availableVersions.length > 1 && (
                        <div className={styles.fieldGroup}>
                          <label
                            htmlFor={`${baseId}-ver-${idx}`}
                            className={styles.label}
                          >
                            跨版本对照查看（原引用保持固定于 v{card.ref.version}）
                          </label>
                          <select
                            id={`${baseId}-ver-${idx}`}
                            className={styles.select}
                            value={String(card.compareVersion)}
                            onChange={(event) => {
                              const nextVer = Number.parseInt(event.target.value, 10)
                              if (Number.isSafeInteger(nextVer)) {
                                setCompareVersionByKey((prev) => ({
                                  ...prev,
                                  [card.key]: nextVer,
                                }))
                              }
                            }}
                          >
                            {card.availableVersions.map((ver) => (
                              <option key={ver} value={String(ver)}>
                                对照来源 v{ver}
                                {ver === card.ref.version ? '（原固定版本）' : ''}
                              </option>
                            ))}
                          </select>
                          {projection && projection.ok && (
                            <div
                              className={
                                projection.status === 'unmappable'
                                  ? styles.noticeAmber
                                  : styles.noticeInfo
                              }
                              data-testid={`evidence-projection-${idx}`}
                              data-projection-status={projection.status}
                            >
                              <span>{projection.note}</span>
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </article>
              )
            })}
          </div>
        )}
      </section>

      <section className={styles.card} aria-labelledby={`${baseId}-builder-heading`}>
        <h2 id={`${baseId}-builder-heading`} className={styles.sectionHeading}>
          新建与回环核验片段定位
        </h2>

        <div className={styles.tabBar} role="tablist" aria-label="片段定位模式">
          {BUILDER_MODES.map((mode, idx) => (
            <button
              key={mode.id}
              ref={(node) => {
                tabButtonRefs.current[idx] = node
              }}
              type="button"
              role="tab"
              aria-selected={builderMode === mode.id}
              tabIndex={builderMode === mode.id ? 0 : -1}
              className={styles.tabBtn}
              data-locator-mode-tab={mode.id}
              onClick={() => {
                setBuilderMode(mode.id)
                setBuilderError(null)
                setBuilderNotice(null)
              }}
              onKeyDown={(event) => handleBuilderTabKeyDown(event, idx)}
            >
              {mode.label}
            </button>
          ))}
        </div>

        {builderMode === 'text' && (
          <div className={styles.panelStack} role="tabpanel" aria-label="文本码点定位">
            {activeTextDetail && activeTextDetail.source.kind === 'text' ? (
              <>
                <div className={styles.fieldGroup}>
                  <label htmlFor={`${baseId}-text-src`} className={styles.label}>
                    目标文本来源版本
                  </label>
                  <select
                    id={`${baseId}-text-src`}
                    className={styles.select}
                    value={`${activeTextDetail.sourceId}@${activeTextDetail.version}`}
                    onChange={(event) => setSelectedTextSourceKey(event.target.value)}
                  >
                    {textSources.map((src) => (
                      <option
                        key={`${src.sourceId}@${src.version}`}
                        value={`${src.sourceId}@${src.version}`}
                      >
                        {src.sourceId.slice(0, 8)}… · v{src.version}（共{' '}
                        {src.source.kind === 'text' ? countCodePoints(src.source.text) : 0} 码点）
                      </option>
                    ))}
                  </select>
                </div>

                <div className={styles.fieldGroup}>
                  <label htmlFor={`${baseId}-text-body`} className={styles.label}>
                    原文（可拖选含中文与表情符号文本后换算码点）
                  </label>
                  <textarea
                    id={`${baseId}-text-body`}
                    ref={textAreaRef}
                    className={styles.textarea}
                    value={activeTextDetail.source.text}
                    readOnly
                    rows={3}
                  />
                </div>

                <div className={styles.formGrid}>
                  <div className={styles.fieldGroup}>
                    <label htmlFor={`${baseId}-cp-start`} className={styles.label}>
                      起始码点（含，0 基）
                    </label>
                    <input
                      id={`${baseId}-cp-start`}
                      type="number"
                      min={0}
                      className={styles.input}
                      value={textStartInput}
                      onChange={(event) => setTextStartInput(event.target.value)}
                    />
                  </div>
                  <div className={styles.fieldGroup}>
                    <label htmlFor={`${baseId}-cp-end`} className={styles.label}>
                      结束码点（不含）
                    </label>
                    <input
                      id={`${baseId}-cp-end`}
                      type="number"
                      min={1}
                      className={styles.input}
                      value={textEndInput}
                      onChange={(event) => setTextEndInput(event.target.value)}
                    />
                  </div>
                </div>

                <div className={styles.actionRow}>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={handleConvertTextareaSelection}
                  >
                    按当前选区换算码点
                  </button>
                </div>

                {liveTextPreview && liveTextPreview.ok ? (
                  <div className={styles.excerptBox} data-testid="builder-text-preview">
                    <span>{liveTextPreview.value.beforeContext}</span>
                    <mark className={styles.excerptMark}>{liveTextPreview.value.text}</mark>
                    <span>{liveTextPreview.value.afterContext}</span>
                  </div>
                ) : liveTextPreview ? (
                  <div className={styles.alert} role="alert">
                    {liveTextPreview.message}
                  </div>
                ) : null}
              </>
            ) : (
              <p className={styles.helperText}>当前上下文暂无文本类型来源。</p>
            )}
          </div>
        )}

        {builderMode === 'region' && (
          <div className={styles.panelStack} role="tabpanel" aria-label="旋转图归一化区域定位">
            {activeManagedDetail && activeManagedDetail.source.kind === 'managed' ? (
              <>
                <div className={styles.formGrid}>
                  <div className={styles.fieldGroup}>
                    <label htmlFor={`${baseId}-reg-src`} className={styles.label}>
                      托管多页/图像来源版本
                    </label>
                    <select
                      id={`${baseId}-reg-src`}
                      className={styles.select}
                      value={`${activeManagedDetail.sourceId}@${activeManagedDetail.version}`}
                      onChange={(event) => setSelectedManagedSourceKey(event.target.value)}
                    >
                      {managedSources.map((src) => (
                        <option
                          key={`${src.sourceId}@${src.version}`}
                          value={`${src.sourceId}@${src.version}`}
                        >
                          {src.sourceId.slice(0, 8)}… · v{src.version}（共 {src.files.length} 页）
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className={styles.fieldGroup}>
                    <label htmlFor={`${baseId}-reg-page`} className={styles.label}>
                      页码（1 基，共 {activeManagedDetail.files.length} 页）
                    </label>
                    <input
                      id={`${baseId}-reg-page`}
                      type="number"
                      min={1}
                      max={activeManagedDetail.files.length}
                      className={styles.input}
                      value={regionPageInput}
                      onChange={(event) => setRegionPageInput(event.target.value)}
                    />
                  </div>

                  <div className={styles.fieldGroup}>
                    <label htmlFor={`${baseId}-reg-exif`} className={styles.label}>
                      EXIF 方向（1–8，定向左上归一化坐标）
                    </label>
                    <select
                      id={`${baseId}-reg-exif`}
                      className={styles.select}
                      value={String(effectiveOrientation)}
                      disabled={activeManagedAsset !== null}
                      onChange={(event) => {
                        const val = Number(event.target.value) as ExifOrientation
                        if (EXIF_ORIENTATIONS.includes(val)) {
                          setRegionOrientation(val)
                        }
                      }}
                    >
                      {EXIF_ORIENTATIONS.map((orient) => (
                        <option key={orient} value={String(orient)}>
                          {getExifCssTransform(orient).label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className={styles.fieldGroup}>
                    <span className={styles.label}>快捷区域预设</span>
                    <div className={styles.actionRow}>
                      <button
                        type="button"
                        className={styles.secondaryBtn}
                        onClick={() => {
                          setRegionXInput('0')
                          setRegionYInput('0')
                          setRegionWInput('0.5')
                          setRegionHInput('0.5')
                        }}
                      >
                        定向左上象限
                      </button>
                      <button
                        type="button"
                        className={styles.secondaryBtn}
                        onClick={() => {
                          setRegionXInput('0.2')
                          setRegionYInput('0.25')
                          setRegionWInput('0.5')
                          setRegionHInput('0.4')
                        }}
                      >
                        中心主峰区
                      </button>
                    </div>
                  </div>
                </div>

                <div className={styles.formGrid}>
                  <div className={styles.fieldGroup}>
                    <label htmlFor={`${baseId}-reg-x`} className={styles.label}>
                      归一化 X（0 ≤ x &lt; 1）
                    </label>
                    <input
                      id={`${baseId}-reg-x`}
                      type="number"
                      step="0.05"
                      min={0}
                      max={0.99}
                      className={styles.input}
                      value={regionXInput}
                      onChange={(event) => setRegionXInput(event.target.value)}
                    />
                  </div>
                  <div className={styles.fieldGroup}>
                    <label htmlFor={`${baseId}-reg-y`} className={styles.label}>
                      归一化 Y（0 ≤ y &lt; 1）
                    </label>
                    <input
                      id={`${baseId}-reg-y`}
                      type="number"
                      step="0.05"
                      min={0}
                      max={0.99}
                      className={styles.input}
                      value={regionYInput}
                      onChange={(event) => setRegionYInput(event.target.value)}
                    />
                  </div>
                  <div className={styles.fieldGroup}>
                    <label htmlFor={`${baseId}-reg-w`} className={styles.label}>
                      归一化宽度 W（x + w ≤ 1）
                    </label>
                    <input
                      id={`${baseId}-reg-w`}
                      type="number"
                      step="0.05"
                      min={0.01}
                      max={1}
                      className={styles.input}
                      value={regionWInput}
                      onChange={(event) => setRegionWInput(event.target.value)}
                    />
                  </div>
                  <div className={styles.fieldGroup}>
                    <label htmlFor={`${baseId}-reg-h`} className={styles.label}>
                      归一化高度 H（y + h ≤ 1）
                    </label>
                    <input
                      id={`${baseId}-reg-h`}
                      type="number"
                      step="0.05"
                      min={0.01}
                      max={1}
                      className={styles.input}
                      value={regionHInput}
                      onChange={(event) => setRegionHInput(event.target.value)}
                    />
                  </div>
                </div>

                {liveRegionPreview.ok ? (
                  <div className={styles.noticeInfo} data-testid="builder-region-preview">
                    {liveRegionPreview.value.orientedDims &&
                    liveRegionPreview.value.orientedPx &&
                    liveRegionPreview.value.rawPx ? (
                      <span>
                        定向尺寸 {liveRegionPreview.value.orientedDims.width}×
                        {liveRegionPreview.value.orientedDims.height}（EXIF {effectiveOrientation}）· 定向像素 [
                        {liveRegionPreview.value.orientedPx.left},{liveRegionPreview.value.orientedPx.top}{' '}
                        {liveRegionPreview.value.orientedPx.width}×{liveRegionPreview.value.orientedPx.height}] ·
                        原始存储像素 [{liveRegionPreview.value.rawPx.left},{liveRegionPreview.value.rawPx.top}{' '}
                        {liveRegionPreview.value.rawPx.width}×{liveRegionPreview.value.rawPx.height}]
                      </span>
                    ) : (
                      <span>
                        未提供该页图像素尺寸（未补造默认宽高），仅按 EXIF {effectiveOrientation}{' '}
                        校验归一化坐标：定向 ({liveRegionPreview.value.locator.x.toFixed(3)},{' '}
                        {liveRegionPreview.value.locator.y.toFixed(3)},{' '}
                        {liveRegionPreview.value.locator.w.toFixed(3)}×
                        {liveRegionPreview.value.locator.h.toFixed(3)}) → 原始 (
                        {liveRegionPreview.value.rawRegion.x.toFixed(3)},{' '}
                        {liveRegionPreview.value.rawRegion.y.toFixed(3)},{' '}
                        {liveRegionPreview.value.rawRegion.w.toFixed(3)}×
                        {liveRegionPreview.value.rawRegion.h.toFixed(3)})
                      </span>
                    )}
                  </div>
                ) : (
                  <div className={styles.alert} role="alert">
                    {liveRegionPreview.message}
                  </div>
                )}
              </>
            ) : (
              <p className={styles.helperText}>当前上下文暂无托管图像来源。</p>
            )}
          </div>
        )}

        {builderMode === 'cell' && (
          <div className={styles.panelStack} role="tabpanel" aria-label="表格单元格定位">
            {activeCellDetail ? (
              <>
                <div className={styles.formGrid}>
                  <div className={styles.fieldGroup}>
                    <label htmlFor={`${baseId}-cell-src`} className={styles.label}>
                      目标表格/外部位置来源版本
                    </label>
                    <select
                      id={`${baseId}-cell-src`}
                      className={styles.select}
                      value={`${activeCellDetail.sourceId}@${activeCellDetail.version}`}
                      onChange={(event) => setSelectedCellSourceKey(event.target.value)}
                    >
                      {cellSources.map((src) => (
                        <option
                          key={`${src.sourceId}@${src.version}`}
                          value={`${src.sourceId}@${src.version}`}
                        >
                          {src.sourceId.slice(0, 8)}… · v{src.version}（
                          {src.source.kind === 'external' ? '仅登记位置' : '托管文件'}）
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className={styles.fieldGroup}>
                    <label htmlFor={`${baseId}-cell-sheet`} className={styles.label}>
                      工作表名称（必填）
                    </label>
                    <input
                      id={`${baseId}-cell-sheet`}
                      type="text"
                      className={styles.input}
                      value={cellSheetInput}
                      onChange={(event) => setCellSheetInput(event.target.value)}
                    />
                  </div>

                  <div className={styles.fieldGroup}>
                    <label htmlFor={`${baseId}-cell-row`} className={styles.label}>
                      行号（从 1 开始）
                    </label>
                    <input
                      id={`${baseId}-cell-row`}
                      type="number"
                      min={1}
                      className={styles.input}
                      value={cellRowInput}
                      onChange={(event) => {
                        setCellRowInput(event.target.value)
                        const a1 = formatA1CellAddress(
                          parseStrictNumber(event.target.value),
                          parseStrictNumber(cellColInput),
                        )
                        if (a1.ok) setCellA1Input(a1.value)
                      }}
                    />
                  </div>

                  <div className={styles.fieldGroup}>
                    <label htmlFor={`${baseId}-cell-col`} className={styles.label}>
                      列号（从 1 开始）
                    </label>
                    <input
                      id={`${baseId}-cell-col`}
                      type="number"
                      min={1}
                      className={styles.input}
                      value={cellColInput}
                      onChange={(event) => {
                        setCellColInput(event.target.value)
                        const a1 = formatA1CellAddress(
                          parseStrictNumber(cellRowInput),
                          parseStrictNumber(event.target.value),
                        )
                        if (a1.ok) setCellA1Input(a1.value)
                      }}
                    />
                  </div>
                </div>

                <div className={styles.actionRow}>
                  <div className={styles.fieldGroup}>
                    <label htmlFor={`${baseId}-cell-a1`} className={styles.label}>
                      按 A1 地址换算（如 AB12）
                    </label>
                    <input
                      id={`${baseId}-cell-a1`}
                      type="text"
                      className={styles.input}
                      value={cellA1Input}
                      onChange={(event) => setCellA1Input(event.target.value)}
                    />
                  </div>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={handleApplyA1Address}
                  >
                    解析 A1 坐标
                  </button>
                </div>
              </>
            ) : (
              <p className={styles.helperText}>当前上下文暂无表格或外部位置来源。</p>
            )}
          </div>
        )}

        {builderMode === 'none' && (
          <div className={styles.panelStack} role="tabpanel" aria-label="整件无精细定位引用">
            {activeWholeDetail ? (
              <>
                <div className={styles.fieldGroup}>
                  <label htmlFor={`${baseId}-whole-src`} className={styles.label}>
                    目标来源版本（仅整件引用，省略 locator）
                  </label>
                  <select
                    id={`${baseId}-whole-src`}
                    className={styles.select}
                    value={`${activeWholeDetail.sourceId}@${activeWholeDetail.version}`}
                    onChange={(event) => setSelectedWholeSourceKey(event.target.value)}
                  >
                    {sourceVersions.map((src) => (
                      <option
                        key={`${src.sourceId}@${src.version}`}
                        value={`${src.sourceId}@${src.version}`}
                      >
                        {src.sourceId.slice(0, 8)}… · v{src.version}（{src.source.kind}）
                      </option>
                    ))}
                  </select>
                </div>
                <div className={styles.noticeInfo}>
                  无精细选区引用严格省略 <code>locator</code> 字段，绝不补造页码、归一化区域或文本码点坐标。
                </div>
              </>
            ) : (
              <p className={styles.helperText}>当前上下文暂无可引用的来源版本。</p>
            )}
          </div>
        )}

        {builderError && (
          <div className={styles.alert} role="alert" data-testid="locator-builder-error">
            {builderError}
          </div>
        )}
        {builderNotice && (
          <div className={styles.noticeSuccess} role="status" data-testid="locator-builder-notice">
            {builderNotice}
          </div>
        )}

        <div className={styles.actionRow}>
          <button
            type="button"
            className={styles.primaryBtn}
            data-testid="create-source-ref-btn"
            onClick={handleCreateLocatorRef}
          >
            {readOnly || !onCreateSourceRef ? '校验片段定位（只读预览）' : '生成并添加片段引用'}
          </button>
        </div>
      </section>
    </div>
  )
}
