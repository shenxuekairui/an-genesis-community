import { Check } from '@sinclair/typebox/value'
import type { Folder } from '../../../../contracts/catalog.ts'
import {
  recordReceipt as recordReceiptSchema,
  type Occurred,
  type RecordCommand,
  type RecordDetail,
  type RecordReceipt,
  type SourceRef,
} from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import type {
  RecordRevisionSnapshot,
  SubsequentRevisionSummary,
} from '../../../../modules/evidence/index.ts'
import type { NavId } from '../../ui/index.ts'
import type { DetailSourceSummary, VersionConflictState } from '../../views/detail/index.ts'
import type { LibraryRecordItem, LibraryReturnState } from '../../views/library/index.ts'
import type {
  OrganizeRevisionEntry,
  OrganizeSourceInput,
  OrganizeTargetSummary,
  SourceSegment,
  UndoImpactPreview,
} from '../../views/organize/index.ts'
import type {
  ActiveRevisionConflict,
  SourcePagePreviewAsset,
} from '../revisions/index.ts'
import {
  extractConflictFromError,
  isRecordDetailReceipt,
} from '../revisions/index.ts'
import { selectOrganizePagePreviewAsset } from './multi-image-locator.ts'
import type { CatalogRevisionRecord, CatalogWorkspaceTab } from './types.ts'

const LEADING_DISPLAY_CODE_RE =
  /^(?:[【\[（(]\s*|编号\s*[:：]\s*)?([A-Za-z]{1,6}-\d{1,6})(?=$|[\s）)】\]」·,:;：；。，])/

const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
const IMAGE_MEDIA_RE = /^image\//i

const ALLOWED_CATALOG_ERRORS: Readonly<Record<string, string>> = {
  SESSION_EXPIRED: '登录会话已失效，请重新登录原账号后继续操作。',
  STALE_SESSION: '账号或页面会话已切换，旧操作已自动作废。',
  FORBIDDEN: '当前账号无权访问该目录或记录。',
  NOT_FOUND: '未找到目标记录、目录或固定来源版本。',
  VERSION_CONFLICT: '服务器已有更新版本，已保留您的输入，请核对最新差异后再提交。',
  STALE_PREVIEW: '对象状态或关联影响已变化，请刷新预览后重新确认。',
  ATTACHMENT_MISSING: '部分托管原件尚未核验完成或已缺失，暂无法关联。',
  INVALID_INPUT: '输入或筛选条件未通过校验，请检查后重试。',
  INVALID_RECEIPT: '服务器返回的回执与目标不匹配，已拦截并保留当前输入。',
  NETWORK_INTERRUPTED: '网络连接中断，当前筛选与输入已保留，恢复后可重试。',
  RATE_LIMITED: '请求过于频繁，请稍后重试。',
  TEMPORARY_FAILURE: '服务暂不可用，请稍后重试。',
}

/**
 * Unambiguous identity key distinguishing 0 vs -0, NaN, Infinity, numbers, and strings.
 */
export function buildCatalogScopeIdentity(scopeKey: string | number): string {
  if (typeof scopeKey === 'number') {
    if (Number.isNaN(scopeKey)) return JSON.stringify(['number', 'NaN'])
    if (Object.is(scopeKey, -0)) return JSON.stringify(['number', '-0'])
    if (!Number.isFinite(scopeKey)) {
      return JSON.stringify(['number', scopeKey > 0 ? '+Infinity' : '-Infinity'])
    }
    return JSON.stringify(['number', scopeKey])
  }
  return JSON.stringify(['string', scopeKey])
}

export function normalizeCatalogError(error: unknown): {
  readonly code: string
  readonly message: string
} {
  let code = 'TEMPORARY_FAILURE'
  try {
    if (error && typeof error === 'object') {
      const obj = error as { status?: unknown, code?: unknown, message?: unknown }
      const rawStatus = typeof obj.status === 'number' && Number.isSafeInteger(obj.status) ? obj.status : undefined
      const hasExplicitCode = obj.code !== undefined
      const rawCode = hasExplicitCode
        ? typeof obj.code === 'string' && Object.hasOwn(ALLOWED_CATALOG_ERRORS, obj.code)
          ? obj.code
          : undefined
        : typeof obj.message === 'string' && Object.hasOwn(ALLOWED_CATALOG_ERRORS, obj.message)
          ? obj.message
          : undefined

      // Auth HTTP status ALWAYS wins over spoofed messages/codes.
      if (rawStatus === 401) {
        code = rawCode === 'STALE_SESSION' ? 'STALE_SESSION' : 'SESSION_EXPIRED'
      } else if (rawStatus === 403) {
        code = 'FORBIDDEN'
      } else if (rawCode !== undefined) {
        code = rawCode
      }
    }
  } catch {
    code = 'TEMPORARY_FAILURE'
  }
  return {
    code,
    message: ALLOWED_CATALOG_ERRORS[code] ?? ALLOWED_CATALOG_ERRORS.TEMPORARY_FAILURE!,
  }
}

export function isAbortError(error: unknown): boolean {
  try {
    if (error instanceof DOMException && error.name === 'AbortError') return true
    if (error instanceof Error && error.name === 'AbortError') return true
    if (
      typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      (error as { name?: unknown }).name === 'AbortError'
    ) {
      return true
    }
    return false
  } catch {
    return false
  }
}

function sanitizeLine(input: string): string {
  return input.replace(CONTROL_CHAR_RE, ' ').replace(/\s+/g, ' ').trim()
}

export function truncateCodePoints(input: string, max: number): string {
  const cps = Array.from(input)
  if (cps.length <= max) return input
  return `${cps.slice(0, Math.max(1, max - 1)).join('')}…`
}

function sliceCodePoints(input: string, max: number): string {
  return truncateCodePoints(input, max)
}

export function canonicalCatalogSourceRefKey(ref: SourceRef): string {
  return `${ref.sourceId}@${ref.version}#${ref.locator ? JSON.stringify(ref.locator) : 'whole'}`
}

/**
 * Returns deduplicated union of top-level record.sourceRefs and all record.events[].sourceRefs.
 */
export function deduplicateRecordAndEventSourceRefs(record: RecordDetail): readonly SourceRef[] {
  const seen = new Set<string>()
  const out: SourceRef[] = []
  const pushRef = (ref: SourceRef) => {
    const key = canonicalCatalogSourceRefKey(ref)
    if (seen.has(key)) return
    seen.add(key)
    out.push(ref)
  }
  for (const ref of record.sourceRefs) pushRef(ref)
  for (const ev of record.events) {
    if (!ev.sourceRefs) continue
    for (const ref of ev.sourceRefs) pushRef(ref)
  }
  return out
}

function isPlainObjectLike(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function parseValidatedReceiptsArray(raw: unknown): readonly RecordReceipt[] | null {
  try {
    if (!isPlainObjectLike(raw) || !Array.isArray(raw.items) || raw.items.length === 0) {
      return null
    }
    const items: RecordReceipt[] = []
    for (const entry of raw.items) {
      if (!isPlainObjectLike(entry) || !Check(recordReceiptSchema, entry)) {
        return null
      }
      items.push(entry)
    }
    return items
  } catch {
    return null
  }
}

export function validateRecordCommandReceipts(
  cmd: RecordCommand,
  res: unknown,
): { readonly ok: true, readonly items: readonly RecordReceipt[] } | { readonly ok: false } {
  const items = parseValidatedReceiptsArray(res)
  if (!items) return { ok: false }

  const byId = new Map<string, RecordReceipt>()
  for (const item of items) {
    if (byId.has(item.recordId)) return { ok: false }
    byId.set(item.recordId, item)
  }

  const targetIds = new Set<string>()
  for (const target of cmd.targets) {
    targetIds.add(target.id)
    const receipt = byId.get(target.id)
    if (!receipt || receipt.version !== target.baseVersion + 1) {
      return { ok: false }
    }
  }

  if (cmd.action === 'split') {
    const expectedParts = cmd.parts?.length ?? 0
    if (expectedParts < 1 || items.length !== cmd.targets.length + expectedParts) {
      return { ok: false }
    }
    let createdCount = 0
    for (const item of items) {
      if (targetIds.has(item.recordId)) continue
      if (item.version !== 1) return { ok: false }
      createdCount += 1
    }
    if (createdCount !== expectedParts) return { ok: false }
  } else if (items.length < cmd.targets.length) {
    return { ok: false }
  }

  return { ok: true, items }
}

export function validateUndoCommandReceipts(
  res: unknown,
  expectedImpact: UndoImpactPreview | null,
): { readonly ok: true, readonly items: readonly RecordReceipt[] } | { readonly ok: false } {
  const items = parseValidatedReceiptsArray(res)
  if (!items) return { ok: false }

  const byId = new Map<string, RecordReceipt>()
  for (const item of items) {
    if (byId.has(item.recordId)) return { ok: false }
    byId.set(item.recordId, item)
  }

  if (expectedImpact && expectedImpact.targets.length > 0) {
    for (const target of expectedImpact.targets) {
      const receipt = byId.get(target.id)
      if (!receipt || receipt.version !== target.baseVersion + 1) {
        return { ok: false }
      }
    }
  }
  return { ok: true, items }
}

export function extractDisplayCode(record: RecordDetail): string | undefined {
  const firstLine = (record.body.split(/\r?\n/, 1)[0] ?? '').trim()
  const match = LEADING_DISPLAY_CODE_RE.exec(firstLine)
  if (match?.[1]) return match[1]
  for (const field of [record.sections.purpose, record.sections.plan, record.sections.procedure]) {
    if (!field) continue
    const m = LEADING_DISPLAY_CODE_RE.exec((field.split(/\r?\n/, 1)[0] ?? '').trim())
    if (m?.[1]) return m[1]
  }
  return undefined
}

export function extractRecordTitle(record: RecordDetail, code?: string | undefined): string {
  const firstLine = sanitizeLine(record.body.split(/\r?\n/, 1)[0] ?? '')
  if (firstLine.length > 0) return sliceCodePoints(firstLine, 80)
  const fallback =
    record.sections.purpose ??
    record.sections.plan ??
    record.sections.observation ??
    record.sections.result ??
    record.sections.todo
  if (fallback) {
    const clean = sanitizeLine(fallback.split(/\r?\n/, 1)[0] ?? '')
    if (clean.length > 0) return sliceCodePoints(clean, 80)
  }
  return code ? `${code}（无正文）` : `记录 ${record.recordId.slice(0, 8)}`
}

export function extractRecordSummary(record: RecordDetail): string {
  const combined = [
    record.body,
    record.sections.observation,
    record.sections.result,
    record.sections.interpretation,
    record.sections.todo,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' · ')
  return sliceCodePoints(sanitizeLine(combined), 120)
}

export function recordDetailToLibraryItem(
  record: RecordDetail,
  activeFolders: readonly Folder[],
  sourceByKey: ReadonlyMap<string, SourceDetail>,
): LibraryRecordItem {
  const code = extractDisplayCode(record)
  const recFolders = activeFolders.filter(
    (f) => !f.removed && f.recordIds.includes(record.recordId),
  )

  let hasImage = false
  let hasManaged = false
  let hasText = false
  let hasExternal = false
  for (const ref of record.sourceRefs) {
    const src = sourceByKey.get(`${ref.sourceId}@${ref.version}`)
    if (!src) continue
    if (src.source.kind === 'managed') {
      hasManaged = true
      if (src.source.files.some((f) => IMAGE_MEDIA_RE.test(f.mediaType))) hasImage = true
    } else if (src.source.kind === 'text') {
      hasText = true
    } else if (src.source.kind === 'external') {
      hasExternal = true
    }
  }
  const hasRecordText =
    record.body.trim().length > 0 ||
    Object.values(record.sections).some((v) => typeof v === 'string' && v.trim().length > 0)

  return {
    id: record.recordId,
    ...(code ? { code } : {}),
    title: extractRecordTitle(record, code),
    summary: extractRecordSummary(record),
    kind: record.kind,
    execution: record.execution,
    filing: record.filing,
    occurred: record.occurred,
    folderIds: recFolders.map((f) => f.id),
    folderLabels: recFolders.map((f) => f.label),
    ...(record.runId ? { runId: record.runId } : {}),
    updatedAt: record.modifiedAt,
    sourceCount: record.sourceRefs.length,
    hasUntranscribedImage: hasImage && !hasText && !hasRecordText,
    hasExternalOnly: hasExternal && !hasManaged && !hasText,
  }
}

export function recordDetailToOrganizeTarget(
  record: RecordDetail,
  activeFolders: readonly Folder[],
): OrganizeTargetSummary {
  const code = extractDisplayCode(record) ?? record.recordId.slice(0, 8)
  const topic = activeFolders.find(
    (f) => !f.removed && (f.kind === 'project' || f.kind === 'folder') && f.recordIds.includes(record.recordId),
  )?.label
  return {
    id: record.recordId,
    code,
    title: extractRecordTitle(record, code),
    kind: record.kind,
    execution: record.execution,
    version: record.version,
    ...(topic ? { topicLabel: topic } : {}),
    bodyExcerpt: extractRecordSummary(record),
  }
}

export function recordDetailToRevisionSnapshot(record: RecordDetail): RecordRevisionSnapshot {
  return {
    body: record.body,
    sections: { ...record.sections },
    occurred: structuredClone(record.occurred),
    execution: record.execution,
    filing: record.filing,
    sourceRefs: structuredClone(record.sourceRefs),
    relatedIds: [...record.relatedIds],
    ...(record.runId ? { runId: record.runId } : {}),
    events: structuredClone(record.events),
  }
}

/**
 * Splits a text or managed source into Unicode code-point-accurate segments for OrganizeView.
 */
export function buildOrganizeSourceInput(
  sourceDetail: SourceDetail,
  previewAssets: readonly SourcePagePreviewAsset[] = [],
  activePage?: number | 'ambiguous' | undefined,
): OrganizeSourceInput {
  const sourceTitle =
    typeof sourceDetail.source.title === 'string'
      ? sliceCodePoints(sanitizeLine(sourceDetail.source.title), 64)
      : ''

  if (sourceDetail.source.kind === 'text') {
    const rawText = sourceDetail.source.text
    const segments: SourceSegment[] = []
    // Split on newlines or Chinese/ASCII semicolons while keeping exact Unicode code-point offsets
    const cps = Array.from(rawText)
    let segStart = 0
    let segIndex = 0
    for (let i = 0; i <= cps.length; i += 1) {
      const ch = cps[i]
      const isBreak = i === cps.length || ch === '\n' || ch === '；' || ch === ';'
      if (!isBreak) continue
      const end = i === cps.length ? cps.length : i + 1
      const slice = cps.slice(segStart, end).join('').trim()
      if (slice.length > 0) {
        segIndex += 1
        // Compute exact trimmed code-point bounds within rawText
        let trimStart = segStart
        while (trimStart < end && /\s/.test(cps[trimStart] ?? '')) trimStart += 1
        let trimEnd = end
        while (trimEnd > trimStart && /\s/.test(cps[trimEnd - 1] ?? '')) trimEnd -= 1
        if (trimEnd > trimStart) {
          segments.push({
            id: `seg-${sourceDetail.sourceId.slice(0, 6)}-${segIndex}`,
            label: `片段 ${segIndex}`,
            excerpt: sliceCodePoints(cps.slice(trimStart, trimEnd).join(''), 96),
            locator: { kind: 'text', start: trimStart, end: trimEnd },
            status: 'unfiled',
          })
        }
      }
      segStart = end
    }
    return {
      sourceDetail,
      displayLabel: sourceTitle
        ? `文本来源 v${sourceDetail.version} · ${sourceTitle}`
        : `文本来源 v${sourceDetail.version}（${sliceCodePoints(sanitizeLine(rawText), 32) || sourceDetail.sourceId.slice(0, 8)}）`,
      textExcerpt: rawText,
      segments,
    }
  }

  if (sourceDetail.source.kind === 'managed') {
    const segments: SourceSegment[] = sourceDetail.source.files.map((file, idx) => ({
      id: `page-${file.localFileId.slice(0, 8)}-${idx + 1}`,
      label: `第 ${idx + 1} 页 · ${file.name}`,
      excerpt: `${file.name}（${file.mediaType}，${file.bytes} B）`,
      locator: { kind: 'page', page: idx + 1 },
      status: 'unfiled',
    }))
    const fileCount = sourceDetail.source.files.length
    const titlePrefix = sourceTitle ? ` · ${sourceTitle}` : ''
    if (activePage === 'ambiguous' && fileCount > 1) {
      return {
        sourceDetail,
        displayLabel: `原件来源 v${sourceDetail.version}${titlePrefix} · 共 ${fileCount} 页（同名歧义，请手动选择页码）`,
        ...(sourceDetail.note ? { textExcerpt: sourceDetail.note } : {}),
        segments,
      }
    }
    const preview = selectOrganizePagePreviewAsset(
      sourceDetail,
      previewAssets,
      activePage === 'ambiguous' ? undefined : activePage,
    )
    const activePageLabel =
      preview.page !== null && fileCount > 1
        ? `第 ${preview.page}/${fileCount} 页 · ${preview.fileName ?? sourceDetail.sourceId.slice(0, 8)}`
        : sourceDetail.source.files[0]?.name ?? sourceDetail.sourceId.slice(0, 8)
    return {
      sourceDetail,
      displayLabel: `原件来源 v${sourceDetail.version}${titlePrefix} · ${activePageLabel}`,
      ...(preview.asset ? { previewImageUrl: preview.asset.imageUrl } : {}),
      ...(sourceDetail.note ? { textExcerpt: sourceDetail.note } : {}),
      segments,
    }
  }

  // External source: zero byte reads, display metadata only
  return {
    sourceDetail,
    displayLabel: sourceTitle
      ? `外部位置 v${sourceDetail.version} · ${sourceTitle} · ${sourceDetail.source.locator}`
      : `外部位置 v${sourceDetail.version} · ${sourceDetail.source.locator}`,
    externalNote: [
      sourceDetail.source.details?.device ?? sourceDetail.source.device,
      sourceDetail.source.details?.note ?? sourceDetail.note,
    ]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .join(' · '),
    segments: [
      {
        id: `ext-${sourceDetail.sourceId.slice(0, 8)}`,
        label: `外部引用 · ${sourceDetail.source.details?.filename ?? sourceDetail.source.locator}`,
        excerpt: `${sourceDetail.source.locator}${sourceDetail.note ? `（${sourceDetail.note}）` : ''}`,
        status: 'unfiled',
      },
    ],
  }
}

export function buildDetailSourceSummaries(
  record: RecordDetail,
  sources: readonly SourceDetail[],
): readonly DetailSourceSummary[] {
  const byKey = new Map<string, SourceDetail>()
  for (const s of sources) {
    byKey.set(`${s.sourceId}@${s.version}`, s)
  }
  const seen = new Set<string>()
  const out: DetailSourceSummary[] = []
  const refs: SourceRef[] = [...record.sourceRefs]
  for (const ev of record.events) {
    if (ev.sourceRefs) refs.push(...ev.sourceRefs)
  }
  for (const ref of refs) {
    const key = `${ref.sourceId}@${ref.version}`
    if (seen.has(key)) continue
    seen.add(key)
    const detail = byKey.get(key)
    if (!detail) {
      // Emit an explicit exact-version placeholder so RecordDetailView.findSourceSummary
      // never falls back by bare sourceId onto another version (e.g. v2 masquerading as missing v1)!
      const missingKind: DetailSourceSummary['kind'] =
        ref.locator?.kind === 'page' || ref.locator?.kind === 'region'
          ? 'managed'
          : 'text'
      out.push({
        sourceId: ref.sourceId,
        version: ref.version,
        kind: missingKind,
        title: `原件版本 v${ref.version}（未载入或暂不可用）`,
        note: null,
      })
      continue
    }
    const detailTitle =
      typeof detail.source.title === 'string'
        ? sliceCodePoints(sanitizeLine(detail.source.title), 64)
        : ''
    if (detail.source.kind === 'text') {
      out.push({
        sourceId: detail.sourceId,
        version: detail.version,
        kind: 'text',
        title: detailTitle ? `文本来源 v${detail.version} · ${detailTitle}` : `文本来源 v${detail.version}`,
        excerpt: sliceCodePoints(sanitizeLine(detail.source.text), 140),
        note: detail.note,
        createdAt: detail.createdAt,
      })
    } else if (detail.source.kind === 'managed') {
      out.push({
        sourceId: detail.sourceId,
        version: detail.version,
        kind: 'managed',
        title: detailTitle
          ? `托管原件 v${detail.version} · ${detailTitle}（${detail.source.files.length} 个文件）`
          : `托管原件 v${detail.version}（${detail.source.files.length} 个文件）`,
        fileNames: detail.source.files.map((f) => f.name),
        note: detail.note,
        createdAt: detail.createdAt,
      })
    } else {
      out.push({
        sourceId: detail.sourceId,
        version: detail.version,
        kind: 'external',
        title: detailTitle ? `外部位置 v${detail.version} · ${detailTitle}` : `外部位置 v${detail.version}`,
        locator: detail.source.locator,
        device: detail.source.details?.device ?? detail.source.device,
        note: detail.source.details?.note ?? detail.note,
        checkedAt: detail.source.details?.checkedAt,
        createdAt: detail.createdAt,
      })
    }
  }
  return out
}

export function buildOrganizeRevisions(
  revisions: readonly CatalogRevisionRecord[],
): readonly OrganizeRevisionEntry[] {
  return revisions.map((rev) => ({
    revisionId: rev.revisionId,
    action: rev.action,
    summary: rev.summary ?? rev.reason ?? `v${rev.version} · ${rev.authorLabel}`,
    createdAt: rev.createdAt,
    baseVersion: rev.baseVersion ?? rev.version,
    canUndo: rev.canUndo ?? rev.version > 1,
  }))
}

export function buildSubsequentRevisions(
  revisions: readonly CatalogRevisionRecord[],
): readonly SubsequentRevisionSummary[] {
  return revisions.map((rev) => ({
    revisionId: rev.revisionId,
    version: rev.version,
    action: rev.action,
    authorLabel: rev.authorLabel,
    createdAt: rev.createdAt,
    ...(rev.reason ? { reason: rev.reason } : {}),
  }))
}

/**
 * Bridges an A05 409 VERSION_CONFLICT error (both `{ code, details }` and real A05 Failure
 * `{ status: 409, message: 'VERSION_CONFLICT', details }`) into BOTH A12 ActiveRevisionConflict
 * and G05 VersionConflictState, strictly enforcing targetId === expectedRecordId!
 */
export function extractWorkspaceConflict(
  error: unknown,
  localSnapshot: RecordRevisionSnapshot,
  expectedRecordId: string,
  subsequentRevisions?: readonly SubsequentRevisionSummary[] | undefined,
): {
  readonly a12Conflict: ActiveRevisionConflict
  readonly g05Conflict: VersionConflictState
} | null {
  let adapted: unknown = error
  try {
    if (typeof error === 'object' && error !== null) {
      const obj = error as { status?: unknown, code?: unknown, message?: unknown, details?: unknown }
      if (
        obj.code === undefined &&
        obj.message === 'VERSION_CONFLICT' &&
        (obj.status === undefined || obj.status === 409)
      ) {
        adapted = { code: 'VERSION_CONFLICT', details: obj.details }
      }
    }
  } catch {
    return null
  }
  const parsed = extractConflictFromError(adapted, localSnapshot, expectedRecordId)
  if (!parsed) return null
  const a12Conflict: ActiveRevisionConflict = {
    ...parsed,
    ...(subsequentRevisions && !parsed.subsequentRevisions
      ? { subsequentRevisions }
      : {}),
  }
  const g05Conflict: VersionConflictState = {
    targetId: parsed.recordId,
    baseVersion: parsed.baseVersion,
    currentVersion: parsed.currentVersion,
    base: parsed.base
      ? {
          body: parsed.base.body,
          sections: parsed.base.sections,
          execution: parsed.base.execution,
          occurred: parsed.base.occurred,
          filing: parsed.base.filing,
          sourceRefs: parsed.base.sourceRefs,
          relatedIds: parsed.base.relatedIds,
        }
      : null,
    current: {
      body: parsed.current.body,
      sections: parsed.current.sections,
      execution: parsed.current.execution,
      occurred: parsed.current.occurred,
      filing: parsed.current.filing,
      sourceRefs: parsed.current.sourceRefs,
      relatedIds: parsed.current.relatedIds,
    },
    actions: ['adopt_server', 'merge_fields', 'save_as_new'],
  }
  return { a12Conflict, g05Conflict }
}

/**
 * Detects cross-record VERSION_CONFLICT spoofing explicitly (targetId !== expectedRecordId).
 */
export function isCrossRecordConflictError(error: unknown, expectedRecordId: string): boolean {
  try {
    if (typeof error !== 'object' || error === null) return false
    const errObj = error as { status?: unknown, code?: unknown, message?: unknown, details?: unknown }
    if (errObj.status === 401 || errObj.status === 403) return false
    const errCode =
      errObj.code !== undefined
        ? typeof errObj.code === 'string'
          ? errObj.code
          : undefined
        : typeof errObj.message === 'string' && (errObj.status === undefined || errObj.status === 409)
          ? errObj.message
          : undefined
    if (errCode !== 'VERSION_CONFLICT') return false
    if (typeof errObj.details !== 'object' || errObj.details === null) return false
    const targetId = (errObj.details as { targetId?: unknown }).targetId
    return typeof targetId === 'string' && targetId !== expectedRecordId
  } catch {
    return false
  }
}

/**
 * Validates that a fetched or returned RecordDetail matches expectedRecordId and contract shape.
 */
export function validateCatalogRecordDetail(
  value: unknown,
  expectedRecordId: string,
  minVersion?: number | undefined,
): RecordDetail | null {
  if (!isRecordDetailReceipt(value)) return null
  if (value.recordId !== expectedRecordId) return null
  if (minVersion !== undefined && value.version < minVersion) return null
  return value
}

export function isValidGregorianIsoDate(isoDate: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1) return false
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const maxDay =
    month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31
  return day <= maxDay
}

/**
 * Computes exact YYYY-MM-01 .. YYYY-MM-<lastDay> month range using pure Gregorian arithmetic.
 */
export function monthRangeForYearMonth(yearMonth: string): { readonly from: string, readonly to: string } {
  const match = /^(\d{4})-(\d{2})$/.exec(yearMonth)
  if (!match) {
    return { from: '2026-12-01', to: '2026-12-31' }
  }
  const year = Number(match[1])
  const month = Number(match[2])
  if (!Number.isInteger(year) || year < 1 || month < 1 || month > 12) {
    return { from: '2026-12-01', to: '2026-12-31' }
  }
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const days =
    month === 2
      ? leap
        ? 29
        : 28
      : [4, 6, 9, 11].includes(month)
        ? 30
        : 31
  return {
    from: `${yearMonth}-01`,
    to: `${yearMonth}-${String(days).padStart(2, '0')}`,
  }
}

export function buildDateAssignmentOccurred(isoDate: string, existing?: Occurred | undefined): Occurred {
  return {
    precision: 'day',
    localDate: isoDate,
    ...(existing?.zone ? { zone: existing.zone } : {}),
  }
}

// Return snapshots also carry scrolling and row selection, which do not change the list.
export function libraryFiltersChanged(previous: LibraryReturnState | null, next: LibraryReturnState) {
  return next.searchText !== (previous?.searchText ?? '') ||
    next.kindFilter !== (previous?.kindFilter ?? 'all')
}

export function catalogTabForNavigation(nav: NavId): CatalogWorkspaceTab | undefined {
  if (nav === 'daily') return 'calendar'
  if (nav === 'inbox') return 'organize'
  if (nav === 'library' || nav === 'workbench' || nav === 'files') return 'library'
  return undefined
}

export function nextTabIndex(key: string, current: number, count: number): number {
  if (key === 'ArrowRight') return (current + 1) % count
  if (key === 'ArrowLeft') return (current - 1 + count) % count
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  return -1
}

// A previously rendered record stays readable while that same record refreshes.
// Leaving it cancels the pending open, not the editing session or a write.
export function cancelDetailRead(
  controller: { current: AbortController | null },
  generation: { current: number },
) {
  generation.current += 1
  const pending = controller.current
  controller.current = null
  pending?.abort()
}
