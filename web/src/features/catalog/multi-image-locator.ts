import { Check } from '@sinclair/typebox/value'
import {
  sourceRef as sourceRefSchema,
  type Locator,
  type SourceRef,
} from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import type { FindResultItem } from '../../views/find/index.ts'
import type { SourcePagePreviewAsset } from '../revisions/index.ts'
import { catalogImageFormat, singleImageFile } from '../revisions/single-image.ts'

const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/**
 * Optional server-supplied exact locator extension on FindResultItem.
 * When present and schema-valid, server-supplied exact locators always take precedence
 * over client-side inspection and are never overridden by filename matching.
 */
export type FindResultItemWithServerLocators = FindResultItem & {
  readonly matchedSourceRef?: SourceRef | undefined
  readonly matchedSourceRefs?: readonly SourceRef[] | undefined
  readonly version?: number | undefined
}

export type OrganizePagePreviewResolution =
  | {
      readonly status: 'ready'
      readonly page: number
      readonly asset: SourcePagePreviewAsset
      readonly fileName?: string | undefined
    }
  | {
      readonly status: 'missing'
      readonly page: number
      readonly asset: undefined
      readonly fileName?: string | undefined
    }
  | {
      readonly status: 'conflicting'
      readonly page: number
      readonly asset: undefined
      readonly fileName?: string | undefined
    }
  | {
      readonly status: 'out_of_range'
      readonly page: null
      readonly asset: undefined
      readonly requestedPage: number
      readonly pageCount: number
    }

export type FindOrganizeTargetResolution =
  | {
      readonly status: 'resolved'
      readonly sourceKey: string
      readonly sourceId: string
      readonly version: number
      readonly activePage: number | null
      readonly inspectRef: SourceRef | null
      readonly exactLoaded: boolean
      readonly notice: string | null
    }
  | {
      readonly status: 'ambiguous'
      readonly sourceKey: string | null
      readonly sourceId: string | null
      readonly version: number | null
      readonly activePage: null
      readonly inspectRef: null
      readonly reason:
        | 'multiple_server_matches'
        | 'multiple_source_targets'
        | 'multiple_file_matches'
        | 'multiple_source_versions'
        | 'duplicate_filename'
        | 'unmatched_filename'
      readonly notice: string
    }
  | {
      readonly status: 'missing'
      readonly sourceKey: null
      readonly sourceId: null
      readonly version: null
      readonly activePage: null
      readonly inspectRef: null
      readonly notice: string
    }

export type FindRecordInspectResolution =
  | {
      readonly status: 'resolved'
      readonly ref: SourceRef
      readonly source: 'server_exact' | 'unique_filename_match' | 'primary_ref'
      readonly notice: null
    }
  | {
      readonly status: 'ambiguous'
      readonly ref: null
      readonly reason:
        | 'multiple_server_matches'
        | 'duplicate_filename'
        | 'unverified_source_metadata'
        | 'unmatched_filename'
        | 'missing_server_locator'
      readonly candidates: readonly SourceRef[]
      readonly notice: string
    }
  | {
      readonly status: 'none'
      readonly ref: null
      readonly notice: null
    }

export function makePinnedSourceKey(sourceId: string, version: number): string {
  return `${sourceId}@${version}`
}

function canonicalSourceRefKey(ref: SourceRef): string {
  return `${ref.sourceId}@${ref.version}#${ref.locator ? JSON.stringify(ref.locator) : 'whole'}`
}

function isValidSourceRefValue(value: unknown): value is SourceRef {
  try {
    return typeof value === 'object' && value !== null && Check(sourceRefSchema, value)
  } catch {
    return false
  }
}

function collectValidDeduplicatedRefs(raw: unknown): readonly SourceRef[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: SourceRef[] = []
  for (const entry of raw) {
    if (!isValidSourceRefValue(entry)) continue
    const key = canonicalSourceRefKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

function normalizeName(input: string): string {
  return input.replace(CONTROL_CHAR_RE, ' ').trim().toLowerCase()
}

function extractBasename(normalizedPath: string): string {
  const parts = normalizedPath.split(/[\\/]/).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1]! : normalizedPath
}

function matchesTargetFilename(candidateName: string, targetName: string): boolean {
  const normTarget = normalizeName(targetName)
  const normCandidate = normalizeName(candidateName)
  if (!normTarget || !normCandidate) return false
  if (normTarget.includes('/') || normTarget.includes('\\')) {
    return normCandidate === normTarget
  }
  return normCandidate === normTarget || extractBasename(normCandidate) === normTarget
}

export function extractPageFromLocator(locator: Locator | undefined): number | null {
  if (!locator) return null
  if (locator.kind === 'page' || locator.kind === 'region') {
    return Number.isInteger(locator.page) && locator.page >= 1 ? locator.page : null
  }
  return null
}

function formatCellCoord(row: number, column: number): string {
  let col = column
  let letters = ''
  while (col > 0) {
    const rem = (col - 1) % 26
    letters = String.fromCharCode(65 + rem) + letters
    col = Math.floor((col - 1) / 26)
  }
  return `${letters || `C${column}`}${row}`
}

export function formatOrganizeLocatorDescription(
  ref: SourceRef,
  sourceDetail?: SourceDetail | null | undefined,
): string {
  const loc = ref.locator
  if (!loc) return '整件引用'
  if (loc.kind === 'text') {
    return `文本码点 [${loc.start}, ${loc.end})`
  }
  if (loc.kind === 'page' || loc.kind === 'region') {
    const pageFile =
      sourceDetail?.source.kind === 'managed'
        ? sourceDetail.source.files[loc.page - 1]?.name
        : undefined
    const base = loc.kind === 'region' ? `第 ${loc.page} 页区域` : `第 ${loc.page} 页`
    return pageFile ? `${base} · ${pageFile}` : base
  }
  const coord = formatCellCoord(loc.row, loc.column)
  return `表格单元格 ${loc.sheet ? `${loc.sheet}!` : ''}${coord}`
}

export function formatManagedOrganizeOptionLabel(src: SourceDetail): string {
  if (src.source.kind !== 'managed') {
    return `原件 v${src.version} · ${src.sourceId.slice(0, 8)}`
  }
  const files = src.source.files
  if (files.length === 0) {
    return `原件 v${src.version} · ${src.sourceId.slice(0, 8)}`
  }
  if (files.length === 1) {
    return `原件 v${src.version} · ${files[0]!.name}`
  }
  return `原件 v${src.version} · ${files[0]!.name} 等 ${files.length} 个原件`
}

/**
 * Selects the exact page preview asset for a managed source in OrganizeView.
 * Never falls back to page 1 when a different page is missing/conflicting/out-of-range,
 * and rejects conflicting duplicate pageAssets for the requested page.
 */
export function selectOrganizePagePreviewAsset(
  sourceDetail: SourceDetail,
  previewAssets: readonly SourcePagePreviewAsset[] = [],
  activePage?: number | undefined,
): OrganizePagePreviewResolution {
  const files = sourceDetail.source.kind === 'managed' ? sourceDetail.source.files : []
  const pageCount = files.length

  let targetPage = 1
  if (activePage !== undefined) {
    if (!Number.isInteger(activePage) || activePage < 1 || (pageCount > 0 && activePage > pageCount)) {
      return {
        status: 'out_of_range',
        page: null,
        asset: undefined,
        requestedPage: activePage,
        pageCount,
      }
    }
    targetPage = activePage
  }

  const fileName = files[targetPage - 1]?.name
  const matchingAssets = previewAssets.filter(
    (a) =>
      a.sourceId === sourceDetail.sourceId &&
      a.version === sourceDetail.version &&
      a.page === targetPage,
  )

  if (matchingAssets.length === 0) {
    return {
      status: 'missing',
      page: targetPage,
      asset: undefined,
      ...(fileName ? { fileName } : {}),
    }
  }

  if (matchingAssets.length === 1) {
    return {
      status: 'ready',
      page: targetPage,
      asset: matchingAssets[0]!,
      ...(fileName ? { fileName } : {}),
    }
  }

  const first = matchingAssets[0]!
  const allIdentical = matchingAssets.every(
    (a) =>
      a.imageUrl === first.imageUrl &&
      a.rawWidth === first.rawWidth &&
      a.rawHeight === first.rawHeight &&
      a.orientation === first.orientation,
  )
  if (!allIdentical) {
    return {
      status: 'conflicting',
      page: targetPage,
      asset: undefined,
      ...(fileName ? { fileName } : {}),
    }
  }

  return {
    status: 'ready',
    page: targetPage,
    asset: first,
    ...(fileName ? { fileName } : {}),
  }
}

export function buildOrganizeLocatorStatusNotice(
  ref: SourceRef,
  sourceDetail: SourceDetail | null | undefined,
  previewResolution?: OrganizePagePreviewResolution | null | undefined,
): string {
  const locDesc = formatOrganizeLocatorDescription(ref, sourceDetail)
  const prefix = `已定位来源 ${ref.sourceId.slice(0, 8)}@v${ref.version}（${locDesc}）`
  if (previewResolution?.status === 'out_of_range') {
    return `${prefix}，但请求的页码第 ${previewResolution.requestedPage} 页超出该版本共 ${previewResolution.pageCount} 页范围，未回退显示其他页面；当前未提交拆分/合并草稿已完整保留。`
  }
  if (previewResolution?.status === 'conflicting') {
    return `${prefix}，但该页预览资源存在多份不一致数据，为防错页已拦截显示；当前未提交拆分/合并草稿已完整保留。`
  }
  if (previewResolution?.status === 'missing' && sourceDetail?.source.kind === 'managed') {
    return `${prefix}，当前页面暂无可用预览图（未回退显示第 1 页）；当前未提交拆分/合并草稿已完整保留。`
  }
  return `${prefix}，当前未提交拆分/合并草稿已完整保留。`
}

function extractExplicitServerMatchedRefs(
  item: FindResultItemWithServerLocators,
): { readonly provided: boolean, readonly refs: readonly SourceRef[] } {
  if (item.matchedSourceRef !== undefined) {
    if (isValidSourceRefValue(item.matchedSourceRef)) {
      return { provided: true, refs: [item.matchedSourceRef] }
    }
    return { provided: true, refs: [] }
  }
  if (item.matchedSourceRefs !== undefined) {
    return {
      provided: true,
      refs: collectValidDeduplicatedRefs(item.matchedSourceRefs),
    }
  }
  return { provided: false, refs: [] }
}

function findUniqueManagedFilenamePages(
  sourceDetail: SourceDetail,
  filename: string,
): readonly number[] {
  if (sourceDetail.source.kind !== 'managed') return []
  const pages: number[] = []
  for (let i = 0; i < sourceDetail.source.files.length; i += 1) {
    const file = sourceDetail.source.files[i]!
    if (matchesTargetFilename(file.name, filename)) {
      pages.push(i + 1)
    }
  }
  return pages
}

/**
 * Resolves a Find hit of kind 'file' | 'source' | 'unfiled_source' into an exact Organize target.
 * Rules:
 * - Server-supplied exact SourceRef(s) are authoritative; exact `${sourceId}@${version}` key & page are preserved.
 * - Never falls back to unrelated `sources[0]`.
 * - Never guesses among duplicate same-named files or multiple ambiguous refs; returns a safe ambiguity notice.
 */
export function resolveFindOrganizeTarget(
  rawItem: FindResultItem,
  sources: readonly SourceDetail[],
): FindOrganizeTargetResolution {
  const item = rawItem as FindResultItemWithServerLocators
  const sourceByKey = new Map<string, SourceDetail>()
  for (const s of sources) {
    sourceByKey.set(makePinnedSourceKey(s.sourceId, s.version), s)
  }

  const serverExplicit = extractExplicitServerMatchedRefs(item)
  if (serverExplicit.provided) {
    if (serverExplicit.refs.length > 1) {
      const sameSourceVersion = serverExplicit.refs.every(
        (r) =>
          r.sourceId === serverExplicit.refs[0]!.sourceId &&
          r.version === serverExplicit.refs[0]!.version,
      )
      if (sameSourceVersion) {
        const first = serverExplicit.refs[0]!
        return {
          status: 'ambiguous',
          sourceKey: makePinnedSourceKey(first.sourceId, first.version),
          sourceId: first.sourceId,
          version: first.version,
          activePage: null,
          inspectRef: null,
          reason: 'multiple_server_matches',
          notice: `服务端返回该来源的 ${serverExplicit.refs.length} 处匹配位置，未自动猜测具体页码；请在左侧分页列表中选择确认。`,
        }
      }
      return {
        status: 'ambiguous',
        sourceKey: null,
        sourceId: null,
        version: null,
        activePage: null,
        inspectRef: null,
        reason: 'multiple_server_matches',
        notice: `服务端返回 ${serverExplicit.refs.length} 处不同来源匹配，未自动猜测目标原件；请在来源列表中手动选择。`,
      }
    }
    if (serverExplicit.refs.length === 1) {
      return resolveSingleOrganizeRef(serverExplicit.refs[0]!, item, sourceByKey)
    }
  }

  const itemRefs = collectValidDeduplicatedRefs(item.sourceRefs)
  if (itemRefs.length === 1) {
    return resolveSingleOrganizeRef(itemRefs[0]!, item, sourceByKey)
  }

  if (itemRefs.length > 1) {
    const sameSourceVersion = itemRefs.every(
      (r) => r.sourceId === itemRefs[0]!.sourceId && r.version === itemRefs[0]!.version,
    )
    if (sameSourceVersion) {
      const first = itemRefs[0]!
      return {
        status: 'ambiguous',
        sourceKey: makePinnedSourceKey(first.sourceId, first.version),
        sourceId: first.sourceId,
        version: first.version,
        activePage: null,
        inspectRef: null,
        reason: 'multiple_source_targets',
        notice: `查找命中同一来源下的 ${itemRefs.length} 处位置且缺少服务端单一精确定位，未自动猜测具体页码；请在左侧分页列表中手动确认。`,
      }
    }
    return {
      status: 'ambiguous',
      sourceKey: null,
      sourceId: null,
      version: null,
      activePage: null,
      inspectRef: null,
      reason: 'multiple_source_targets',
      notice: `查找命中 ${itemRefs.length} 个不同来源且缺少服务端单一精确定位，未自动猜测目标原件；请在来源列表中手动选择。`,
    }
  }

  // Zero sourceRefs: resolve strictly by exact ID (fileId / localFileId for 'file', sourceId for 'source'/'unfiled_source') — NEVER by filename!
  if (item.kind === 'file') {
    const matches: { readonly src: SourceDetail, readonly page: number }[] = []
    for (const src of sources) {
      if (src.source.kind !== 'managed') continue
      for (let i = 0; i < src.source.files.length; i += 1) {
        const meta = src.source.files[i]
        const slot =
          (meta ? src.files.find((f) => f.localFileId === meta.localFileId) : undefined) ??
          src.files[i]
        if (slot?.fileId === item.id || meta?.localFileId === item.id || slot?.localFileId === item.id) {
          matches.push({ src, page: i + 1 })
        }
      }
    }
    if (matches.length === 1) {
      const hit = matches[0]!
      const ref: SourceRef = {
        sourceId: hit.src.sourceId,
        version: hit.src.version,
        locator: { kind: 'page', page: hit.page },
      }
      return {
        status: 'resolved',
        sourceKey: makePinnedSourceKey(hit.src.sourceId, hit.src.version),
        sourceId: hit.src.sourceId,
        version: hit.src.version,
        activePage: hit.page,
        inspectRef: ref,
        exactLoaded: true,
        notice: buildOrganizeLocatorStatusNotice(ref, hit.src),
      }
    }
    if (matches.length > 1) {
      return {
        status: 'ambiguous',
        sourceKey: null,
        sourceId: null,
        version: null,
        activePage: null,
        inspectRef: null,
        reason: 'multiple_file_matches',
        notice: `文件标识在多个来源版本中出现（共 ${matches.length} 处）且缺少服务端精确定位，未自动猜测版本与页码；请在来源列表中手动选择。`,
      }
    }
    return {
      status: 'missing',
      sourceKey: null,
      sourceId: null,
      version: null,
      activePage: null,
      inspectRef: null,
      notice: '未能在当前空间来源中匹配该文件对应的精确定位，已避免错误回退到其他无关来源。',
    }
  }

  // kind === 'source' | 'unfiled_source' without sourceRefs: match exact sourceId (+ optional version)
  const bySourceId = sources.filter((s) => s.sourceId === item.id)
  const explicitVersion =
    typeof item.version === 'number' && Number.isInteger(item.version) && item.version >= 1
      ? item.version
      : undefined
  if (explicitVersion !== undefined) {
    const exactRef: SourceRef = { sourceId: item.id, version: explicitVersion }
    return resolveSingleOrganizeRef(exactRef, item, sourceByKey)
  }
  if (bySourceId.length === 1) {
    const only = bySourceId[0]!
    const exactRef: SourceRef = { sourceId: only.sourceId, version: only.version }
    return resolveSingleOrganizeRef(exactRef, item, sourceByKey)
  }
  if (bySourceId.length > 1) {
    return {
      status: 'ambiguous',
      sourceKey: null,
      sourceId: null,
      version: null,
      activePage: null,
      inspectRef: null,
      reason: 'multiple_source_versions',
      notice: `来源 ${item.id.slice(0, 8)} 存在多个版本（共 ${bySourceId.length} 个）且查找结果未指定版本号，未自动猜测；请在来源下拉框中选择对应版本。`,
    }
  }
  return {
    status: 'missing',
    sourceKey: null,
    sourceId: null,
    version: null,
    activePage: null,
    inspectRef: null,
    notice: `未在当前空间找到目标来源 ${item.id.slice(0, 8)}，已避免错误回退到其他无关来源。`,
  }
}

function resolveSingleOrganizeRef(
  ref: SourceRef,
  item: FindResultItemWithServerLocators,
  sourceByKey: ReadonlyMap<string, SourceDetail>,
): FindOrganizeTargetResolution {
  const key = makePinnedSourceKey(ref.sourceId, ref.version)
  const loaded = sourceByKey.get(key)
  const explicitPage = extractPageFromLocator(ref.locator)

  // Server provided an explicit locator (page/region/text/cell) -> strictly authoritative!
  if (ref.locator) {
    return {
      status: 'resolved',
      sourceKey: key,
      sourceId: ref.sourceId,
      version: ref.version,
      activePage: explicitPage,
      inspectRef: ref,
      exactLoaded: Boolean(loaded),
      notice: buildOrganizeLocatorStatusNotice(ref, loaded),
    }
  }

  // Organize defaults to page 1 for a whole ref. Suppress that fallback when
  // the filename / file identity cannot be confirmed on this exact version.
  const isFilenameHit = item.matchKind === 'filename' || item.matchKind === 'thumbnail_visual'
  if (isFilenameHit && loaded?.source.kind === 'managed' &&
      (loaded.source.files.length > 1 || loaded.source.files[0]?.mediaType.startsWith('image/'))) {
    const pages = findUniqueManagedFilenamePages(loaded, item.filename ?? '')
    const slot = loaded.files[0]
    const file = loaded.source.files.length === 1 ? singleImageFile(loaded, ref) : undefined
    if (!pages.length || (loaded.source.files.length === 1 &&
        (!file || !catalogImageFormat(file.mediaType) ||
          (item.kind === 'file' && item.id !== slot?.fileId && item.id !== slot?.localFileId)))) {
      return {
        status: 'ambiguous', sourceKey: key, sourceId: ref.sourceId, version: ref.version,
        activePage: null, inspectRef: null, reason: 'unmatched_filename',
        notice: '无法核对该版本的唯一原图，请从原件列表中选择。',
      }
    }
    if (pages.length > 1) {
      return {
        status: 'ambiguous',
        sourceKey: key,
        sourceId: ref.sourceId,
        version: ref.version,
        activePage: null,
        inspectRef: null,
        reason: 'duplicate_filename',
        notice: `来源 ${ref.sourceId.slice(0, 8)}@v${ref.version} 包含 ${pages.length} 个同名原件「${item.filename}」且服务端未返回具体页码，未按文件名自动猜测；请在左侧分页列表中核对选择。`,
      }
    }
    if (pages.length === 1) {
      const pageRef: SourceRef = {
        sourceId: ref.sourceId,
        version: ref.version,
        locator: { kind: 'page', page: pages[0]! },
      }
      return {
        status: 'resolved',
        sourceKey: key,
        sourceId: ref.sourceId,
        version: ref.version,
        activePage: pages[0]!,
        inspectRef: pageRef,
        exactLoaded: true,
        notice: buildOrganizeLocatorStatusNotice(pageRef, loaded),
      }
    }
  }

  return {
    status: 'resolved',
    sourceKey: key,
    sourceId: ref.sourceId,
    version: ref.version,
    activePage: null,
    inspectRef: ref,
    exactLoaded: Boolean(loaded),
    notice: loaded ? buildOrganizeLocatorStatusNotice(ref, loaded) : null,
  }
}

/**
 * Resolves which exact SourceRef to inspect when a user clicks "查看原件" on a Find record hit.
 *
 * Strict policy ("避免按文件名猜同名原件，以服务端精确定位为准，歧义安全提示"):
 * 1. Explicit server matchedSourceRef / matchedSourceRefs always win (multiple => ambiguous).
 * 2. Single server-narrowed SourceRef with explicit locator always wins (never overridden by filename).
 * 3. For filename / visual hits without a single server locator:
 *    - Require ALL candidate refs' exact pinned (sourceId, version) metadata to be loaded (no latest fallback).
 *    - Resolve ONLY when strictly 1 unique candidate matches `item.filename`.
 *    - If 2+ candidates share the same filename (同名原件), or 0 match, or metadata is incomplete:
 *      return `status: 'ambiguous'` with a safe user notice and NEVER guess `sourceRefs[0]`.
 * 4. For non-filename record hits (e.g., exact_code / body / title), keep the primary ref `sourceRefs[0]`.
 */
export function resolveFindRecordInspectTarget(
  rawItem: FindResultItem,
  sourceByPinnedKey: ReadonlyMap<string, SourceDetail>,
): FindRecordInspectResolution {
  const item = rawItem as FindResultItemWithServerLocators
  const isFilenameHit = item.matchKind === 'filename' || item.matchKind === 'thumbnail_visual'
  const targetFilename = typeof item.filename === 'string' ? item.filename.trim() : ''

  // Priority 1: explicit server exact locator field
  const serverExplicit = extractExplicitServerMatchedRefs(item)
  if (serverExplicit.provided) {
    if (serverExplicit.refs.length === 1) {
      const ref = serverExplicit.refs[0]!
      const detail = sourceByPinnedKey.get(makePinnedSourceKey(ref.sourceId, ref.version))
      const image = !ref.locator && isFilenameHit && targetFilename && singleImageFile(detail, ref)
      return {
        status: 'resolved',
        ref: image && matchesTargetFilename(image.name, targetFilename)
          ? { ...ref, locator: { kind: 'page', page: 1 } } : ref,
        source: 'server_exact',
        notice: null,
      }
    }
    if (serverExplicit.refs.length > 1) {
      return {
        status: 'ambiguous',
        ref: null,
        reason: 'multiple_server_matches',
        candidates: serverExplicit.refs,
        notice: `服务端返回 ${serverExplicit.refs.length} 处匹配原件定位，未自动猜测首项；请在下方「原件片段定位」列表中选择确认。`,
      }
    }
  }

  const refs = collectValidDeduplicatedRefs(item.sourceRefs)
  if (refs.length === 0) {
    return { status: 'none', ref: null, notice: null }
  }

  // Priority 2: single server-narrowed ref
  if (refs.length === 1) {
    const onlyRef = refs[0]!
    if (onlyRef.locator || !isFilenameHit || !targetFilename) {
      return {
        status: 'resolved',
        ref: onlyRef,
        source: onlyRef.locator ? 'server_exact' : 'primary_ref',
        notice: null,
      }
    }
    // Single whole-source ref on a filename hit: inspect exact pinned version for multi-file ambiguity
    const pinned = sourceByPinnedKey.get(makePinnedSourceKey(onlyRef.sourceId, onlyRef.version))
    if (!pinned) {
      return {
        status: 'ambiguous',
        ref: null,
        reason: 'unverified_source_metadata',
        candidates: refs,
        notice: `原件版本元数据尚未完整加载，无法确认「${targetFilename}」对应的唯一页码，未自动猜测；请在下方「原件片段定位」列表中核对选择。`,
      }
    }
    if (pinned.source.kind === 'managed') {
      const matchedPages = findUniqueManagedFilenamePages(pinned, targetFilename)
      if (matchedPages.length === 1) {
        const resolvedRef: SourceRef =
          pinned.source.files.length > 1 || singleImageFile(pinned, onlyRef)
            ? {
                sourceId: onlyRef.sourceId,
                version: onlyRef.version,
                locator: { kind: 'page', page: matchedPages[0]! },
              }
            : onlyRef
        return {
          status: 'resolved',
          ref: resolvedRef,
          source: 'unique_filename_match',
          notice: null,
        }
      }
      if (matchedPages.length > 1) {
        return {
          status: 'ambiguous',
          ref: null,
          reason: 'duplicate_filename',
          candidates: matchedPages.map((page) => ({
            sourceId: onlyRef.sourceId,
            version: onlyRef.version,
            locator: { kind: 'page', page },
          })),
          notice: `检测到来源内包含 ${matchedPages.length} 处同名原件「${targetFilename}」且缺少服务端精确页码，未按文件名自动猜测；请在下方「原件片段定位」列表中核对选择。`,
        }
      }
      return {
        status: 'ambiguous',
        ref: null,
        reason: 'unmatched_filename',
        candidates: refs,
        notice: `未能将「${targetFilename}」唯一对应到该来源的页码，未自动猜测首项；请在下方「原件片段定位」列表中核对选择。`,
      }
    }
    return {
      status: 'resolved',
      ref: onlyRef,
      source: 'primary_ref',
      notice: null,
    }
  }

  // Priority 3: non-filename record hit with multiple refs -> preserve record's primary ref
  if (!isFilenameHit) {
    return {
      status: 'resolved',
      ref: refs[0]!,
      source: 'primary_ref',
      notice: null,
    }
  }

  // Priority 4: filename / visual hit with multiple unnarrowed refs and no server matchedSourceRef
  if (!targetFilename) {
    return {
      status: 'ambiguous',
      ref: null,
      reason: 'missing_server_locator',
      candidates: refs,
      notice: `查找结果包含 ${refs.length} 处原件引用且缺少服务端精确定位，未自动猜测首项；请在下方「原件片段定位」列表中核对选择。`,
    }
  }

  const matchedCandidates: SourceRef[] = []
  let hasUnverifiedRef = false

  for (const ref of refs) {
    const pinned = sourceByPinnedKey.get(makePinnedSourceKey(ref.sourceId, ref.version))
    if (!pinned) {
      hasUnverifiedRef = true
      continue
    }

    if (pinned.source.kind === 'managed') {
      const page = extractPageFromLocator(ref.locator)
      if (page !== null) {
        const pageFile = pinned.source.files[page - 1]
        if (pageFile && matchesTargetFilename(pageFile.name, targetFilename)) {
          matchedCandidates.push(ref)
        }
      } else {
        const pages = findUniqueManagedFilenamePages(pinned, targetFilename)
        for (const p of pages) {
          matchedCandidates.push({
            sourceId: ref.sourceId,
            version: ref.version,
            locator: { kind: 'page', page: p },
          })
        }
      }
    } else if (pinned.source.kind === 'external') {
      const extNames: string[] = [pinned.source.locator]
      if (pinned.source.details?.filename) {
        extNames.push(pinned.source.details.filename)
      }
      if (extNames.some((n) => matchesTargetFilename(n, targetFilename))) {
        matchedCandidates.push(ref)
      }
    }
  }

  if (matchedCandidates.length > 1) {
    return {
      status: 'ambiguous',
      ref: null,
      reason: 'duplicate_filename',
      candidates: matchedCandidates,
      notice: `检测到多处同名原件「${targetFilename}」（共 ${matchedCandidates.length} 处定位）且缺少服务端精确定位，未按文件名自动猜测；请在下方「原件片段定位」列表中核对选择。`,
    }
  }

  if (hasUnverifiedRef) {
    return {
      status: 'ambiguous',
      ref: null,
      reason: 'unverified_source_metadata',
      candidates: refs,
      notice: `部分原件版本元数据尚未完整加载，无法排除「${targetFilename}」的同名歧义，未自动猜测首项；请在下方「原件片段定位」列表中核对选择。`,
    }
  }

  if (matchedCandidates.length === 1) {
    return {
      status: 'resolved',
      ref: matchedCandidates[0]!,
      source: 'unique_filename_match',
      notice: null,
    }
  }

  return {
    status: 'ambiguous',
    ref: null,
    reason: 'unmatched_filename',
    candidates: refs,
    notice: `未能在当前记录的 ${refs.length} 处原件引用中唯一匹配「${targetFilename}」，未自动猜测首项；请在下方「原件片段定位」列表中核对选择。`,
  }
}
