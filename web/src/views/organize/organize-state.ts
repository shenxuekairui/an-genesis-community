import type { CreateSource } from '../../../../contracts/core.ts'
import type {
  CreateRecord,
  Execution,
  Locator,
  Occurred,
  RecordCommand,
  RecordKind,
  SourceRef,
  Undo,
} from '../../../../contracts/records.ts'
import type { SourceDetail } from '../../../../contracts/sources.ts'
import type {
  EffectiveSourceSegment,
  OccurredPrecision,
  OrganizeActionMode,
  OrganizeCommandBuildResult,
  OrganizeRevisionAction,
  OrganizeRevisionEntry,
  OrganizeTargetSummary,
  OrganizeValidationIssue,
  SegmentStatusCounts,
  SourceSegment,
  SourceSegmentStatus,
  SplitCountSummary,
  SplitPartDraft,
  UndoBuildResult,
  UndoImpactPreview,
} from './types.ts'

export const MAX_REASON_CODE_POINTS = 4096
const MAX_POSITIVE_INT = 2147483647

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const PREVIEW_HEX_RE = /^[a-f0-9]{64}$/
const GREGORIAN_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const MINUTE_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const SECOND_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/
const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/

export const ACTION_MODE_OPTIONS: readonly { value: OrganizeActionMode, label: string }[] = [
  { value: 'split', label: '拆分新建' },
  { value: 'merge', label: '合并记录' },
  { value: 'reference', label: '多项引用' },
  { value: 'archive', label: '归档处理' },
]

export const RECORD_KIND_OPTIONS: readonly { value: RecordKind, label: string }[] = [
  { value: 'experiment', label: '实验' },
  { value: 'observation', label: '观察' },
  { value: 'measurement', label: '测定' },
  { value: 'discussion', label: '讨论' },
  { value: 'plan', label: '计划' },
  { value: 'todo', label: '待办' },
  { value: 'note', label: '笔记' },
  { value: 'reservation', label: '预约' },
]

export const EXECUTION_OPTIONS: readonly { value: Execution, label: string }[] = [
  { value: 'draft', label: '草稿' },
  { value: 'planned', label: '计划中' },
  { value: 'running', label: '进行中' },
  { value: 'ended', label: '已结束' },
  { value: 'aborted', label: '已中止' },
  { value: 'cancelled', label: '已取消' },
]

export const OCCURRED_PRECISION_OPTIONS: readonly { value: OccurredPrecision, label: string }[] = [
  { value: 'unknown', label: '未知（不编造日期）' },
  { value: 'day', label: '精确到日' },
  { value: 'minute', label: '精确到分' },
  { value: 'second', label: '精确到秒' },
]

export const DEFAULT_ORGANIZE_ERROR_MESSAGE = '执行整理操作失败，请稍后重试。'
export const DEFAULT_UNDO_ERROR_MESSAGE = '执行撤销操作失败，请稍后重试。'
export const DEFAULT_UNDO_IMPACT_ERROR_MESSAGE = '获取撤销影响预览失败，请稍后重试。'
export const DEFAULT_UNDO_BLOCK_REASON_MESSAGE =
  '存在不可直接撤销的阻塞条件，请核对后续变更记录。'

const ORGANIZE_ERROR_MESSAGES = {
  VERSION_CONFLICT: '目标记录或原件版本已更新，请刷新核对最新状态后再操作。',
  STALE_VERSION: '记录基线版本已过期，请刷新后重试。',
  CONFLICT: '操作存在版本或状态冲突，当前内容已保留，请先核对差异。',
  SESSION_EXPIRED: '登录会话已失效，请重新登录后再继续整理。',
  FORBIDDEN: '当前账号无权执行此整理操作。',
  NOT_FOUND: '未找到对应的原件、记录或修订版本，请刷新后重试。',
  INVALID_INPUT: '整理参数未通过校验，请检查输入内容后重试。',
  NETWORK_INTERRUPTED: '网络连接中断，恢复后可重试提交。',
  TEMPORARY_FAILURE: '服务暂不可用，请稍后重试。',
  RATE_LIMITED: '操作过于频繁，请稍后再试。',
  UNDO_BLOCKED: '当前修订存在阻塞条件，暂不支持直接撤销。',
  COMPENSATION_REQUIRED: '存在后续依赖记录，请核对影响并确认补偿撤销后再提交。',
  PREVIEW_MISMATCH: '撤销影响预览已过期，请重新获取影响预览后再确认。',
  OPERATION_REUSED: '该操作请求已处理，请刷新确认最新结果。',
} as const satisfies Record<string, string>

export type SafeOrganizeErrorCode = keyof typeof ORGANIZE_ERROR_MESSAGES

export const ALLOWED_ORGANIZE_ERROR_CODES: readonly SafeOrganizeErrorCode[] = Object.keys(
  ORGANIZE_ERROR_MESSAGES,
) as SafeOrganizeErrorCode[]

const UNDO_BLOCK_CODE_MESSAGES = {
  ALREADY_REVERSED: '该修订已被撤销或补偿，不能重复撤销。',
  MEMBERSHIP_CHANGED: '合并分组关系已被后续操作变更，无法直接撤销。',
  EXECUTION_RECORDED: '该记录已产生正式运行记录，不可直接撤销。',
  DEPENDENT_CREATION: '拆分创建的新记录已被后续引用或修改，不可直接撤销。',
  EXECUTION_CHANGED: '执行状态已在修订后发生变更，不可直接撤销。',
  EVENT_RECORDED: '该记录已追加后续事件，不可直接撤销。',
  FIELD_CHANGED: '相关字段已被后续修订覆盖，不可直接撤销。',
} as const satisfies Record<string, string>

function normalizeNumericKey(value: number): string {
  return Object.is(value, -0) ? '-0' : String(value)
}

export function buildOrganizeIdentity(
  organizeKey: string | number | undefined,
  sourceId: string,
  version: number,
): string {
  const keyType = organizeKey === undefined ? 'undefined' : typeof organizeKey
  const keyValue =
    organizeKey === undefined
      ? null
      : typeof organizeKey === 'number'
        ? normalizeNumericKey(organizeKey)
        : organizeKey
  return JSON.stringify([keyType, keyValue, sourceId, normalizeNumericKey(version)])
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

export function isUuidV4(value: string): boolean {
  return UUID_V4_RE.test(value)
}

export function isPositiveInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_POSITIVE_INT
}

export function isValidPreviewDigest(value: string): boolean {
  return PREVIEW_HEX_RE.test(value)
}

export function isValidGregorianDate(date: string): boolean {
  const match = GREGORIAN_DATE_RE.exec(date)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 1 || month < 1 || month > 12 || day < 1) return false
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  const maxDay = daysInMonth[month - 1]
  return maxDay !== undefined && day <= maxDay
}

export function isValidTimeZone(zone: string): boolean {
  if (findForbiddenUnicode(zone) !== null) return false
  if (zone.trim().length === 0) return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

const SAFE_RASTER_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,[A-Za-z0-9+/=\r\n]+$/i

function resolveWindowOrigin(): string | null {
  if (
    typeof window !== 'undefined' &&
    typeof window.location?.origin === 'string' &&
    window.location.origin.length > 0 &&
    window.location.origin !== 'null'
  ) {
    return window.location.origin
  }
  return null
}

export function isSafePreviewImageUrl(url: string | undefined): url is string {
  if (typeof url !== 'string') return false
  // Reject empty strings, leading/trailing whitespace padding, backslashes, and forbidden Unicode.
  if (url.length === 0 || url !== url.trim()) return false
  if (findForbiddenUnicode(url) !== null) return false
  if (url.includes('\\')) return false

  // Branch 1: Strict raster data:image/...;base64,... (never SVG or other MIME types).
  if (/^data:/i.test(url)) {
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(url)) return false
    if (!SAFE_RASTER_DATA_IMAGE_RE.test(url)) return false
    const commaIndex = url.indexOf(',')
    if (commaIndex < 0) return false
    const payload = url.slice(commaIndex + 1).replace(/[\r\n]/g, '')
    return payload.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(payload)
  }

  // Reject any ASCII control characters (0x00-0x1F, 0x7F) or whitespace inside non-data URLs.
  if (/[\u0000-\u0020\u007f]/.test(url)) return false

  // Reject protocol-relative paths immediately.
  if (url.startsWith('//')) return false

  const windowOrigin = resolveWindowOrigin()
  const baseOrigin = windowOrigin ?? 'https://local.invalid'

  let parsed: URL
  try {
    parsed = new URL(url, baseOrigin)
  } catch {
    return false
  }

  // Branch 2: Same-origin blob: URLs only (or blob:null/<id> ONLY when jsdom/opaque origin is null).
  if (parsed.protocol === 'blob:') {
    if (!/^blob:/i.test(url)) return false
    if (windowOrigin !== null) {
      return (
        parsed.origin === windowOrigin &&
        parsed.pathname.startsWith(`${windowOrigin}/`) &&
        parsed.pathname.length > windowOrigin.length + 1
      )
    }
    return (
      parsed.origin === 'null' &&
      parsed.pathname.startsWith('null/') &&
      parsed.pathname.length > 'null/'.length
    )
  }

  // Only http:/https: parsed schemes are permitted beyond blob: and strict raster data:.
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false
  }

  // Never allow userinfo credentials in URLs.
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return false
  }

  // Branch 3a: Genuine single-slash same-origin relative path.
  if (url.startsWith('/')) {
    return !url.startsWith('//') && parsed.origin === baseOrigin
  }

  // Branch 3b: Genuine same-origin http:/https: URL ONLY when window.location.origin is real.
  if (windowOrigin !== null && /^https?:\/\//i.test(url)) {
    return parsed.origin === windowOrigin
  }

  return false
}

export function buildUndoImpactValueSignature(
  impact: UndoImpactPreview | null | undefined,
): string {
  if (!impact) return 'null'
  return JSON.stringify([
    impact.revisionId,
    impact.preview,
    normalizeNumericKey(impact.baseVersion),
    impact.targets.map((target) => [
      target.id,
      normalizeNumericKey(target.baseVersion),
      target.label ?? null,
    ]),
    impact.references,
    impact.later,
    impact.blocked,
    impact.compensationRequired,
  ])
}

export function buildActiveUndoStateSignature(
  revisionId: string | null,
  liveRevision: OrganizeRevisionEntry | null,
  effectiveImpact: UndoImpactPreview | null,
): string {
  return JSON.stringify([
    revisionId,
    liveRevision !== null,
    liveRevision ? normalizeNumericKey(liveRevision.baseVersion) : null,
    liveRevision ? liveRevision.canUndo : false,
    effectiveImpact ? buildUndoImpactValueSignature(effectiveImpact) : null,
  ])
}

export function inferRecordKindFromSegment(
  segment: Pick<SourceSegment, 'id' | 'label' | 'topicHint' | 'excerpt'>,
): RecordKind {
  const matchText = (text: string): RecordKind | null => {
    if (/预约|reservation|booking/.test(text)) return 'reservation'
    if (/讨论|组会|discussion|meeting/.test(text)) return 'discussion'
    if (/待办|todo/.test(text)) return 'todo'
    if (/计划|plan/.test(text)) return 'plan'
    if (/测定|measurement/.test(text)) return 'measurement'
    if (/观察|observation/.test(text)) return 'observation'
    if (/笔记|note/.test(text)) return 'note'
    if (/实验|experiment/.test(text)) return 'experiment'
    return null
  }

  const fromHeader = matchText(`${segment.label} ${segment.topicHint ?? ''}`.toLowerCase())
  if (fromHeader !== null) return fromHeader

  const idLower = segment.id.toLowerCase()
  if (/(?:^|[-_])res(?:$|[-_])|reservation/.test(idLower)) return 'reservation'
  if (/(?:^|[-_])disc(?:$|[-_])|discussion/.test(idLower)) return 'discussion'
  if (/(?:^|[-_])todo(?:$|[-_])/.test(idLower)) return 'todo'
  if (/(?:^|[-_])plan(?:$|[-_])/.test(idLower)) return 'plan'
  if (/(?:^|[-_])meas(?:$|[-_])|measurement/.test(idLower)) return 'measurement'
  if (/(?:^|[-_])obs(?:$|[-_])|observation/.test(idLower)) return 'observation'
  if (/(?:^|[-_])note(?:$|[-_])/.test(idLower)) return 'note'
  if (/(?:^|[-_])exp(?:$|[-_])|experiment/.test(idLower)) return 'experiment'

  const fromExcerpt = matchText(segment.excerpt.toLowerCase())
  return fromExcerpt ?? 'experiment'
}

export function isExecutableKind(kind: RecordKind): boolean {
  return kind === 'experiment' || kind === 'plan'
}

export function isCountedExecution(execution: Execution): boolean {
  return execution === 'running' || execution === 'ended' || execution === 'aborted'
}

export function isCountedRun(kind: RecordKind, execution: Execution): boolean {
  return isExecutableKind(kind) && isCountedExecution(execution)
}

export function requiresExecutionConfirmation(kind: RecordKind, execution: Execution): boolean {
  return isCountedRun(kind, execution)
}

export function summarizeSplitCounts(
  parts: readonly Pick<SplitPartDraft, 'kind' | 'execution'>[],
): SplitCountSummary {
  let countedRunCount = 0
  for (const part of parts) {
    if (isCountedRun(part.kind, part.execution)) {
      countedRunCount += 1
    }
  }
  return {
    totalCount: parts.length,
    countedRunCount,
    nonRunCount: parts.length - countedRunCount,
  }
}

export function formatRecordKind(kind: RecordKind): string {
  const match = RECORD_KIND_OPTIONS.find((item) => item.value === kind)
  return match ? match.label : kind
}

export function formatExecution(execution: Execution): string {
  const match = EXECUTION_OPTIONS.find((item) => item.value === execution)
  return match ? match.label : execution
}

export function formatRevisionAction(action: OrganizeRevisionAction): string {
  switch (action) {
    case 'split':
      return '拆分'
    case 'merge':
      return '合并'
    case 'reference':
      return '引用'
    case 'archive':
      return '归档'
    case 'edit':
      return '编辑'
  }
}

export function formatSegmentStatus(status: SourceSegmentStatus): string {
  switch (status) {
    case 'unfiled':
      return '未处理'
    case 'handled':
      return '已处理'
    case 'deferred':
      return '稍后处理'
  }
}

export function formatSourceKind(kind: CreateSource['kind']): string {
  switch (kind) {
    case 'text':
      return '文字原件'
    case 'managed':
      return '托管原件'
    case 'external':
      return '外部位置引用'
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function formatLocator(locator: Locator | undefined): string {
  if (!locator) return '整份原件'
  switch (locator.kind) {
    case 'page':
      return `第 ${locator.page} 页`
    case 'region': {
      const xPct = Math.round(locator.x * 100)
      const yPct = Math.round(locator.y * 100)
      const wPct = Math.round(locator.w * 100)
      const hPct = Math.round(locator.h * 100)
      return `第 ${locator.page} 页区域 (${xPct}%, ${yPct}%, ${wPct}%×${hPct}%)`
    }
    case 'text':
      return `文本片段 ${locator.start}–${locator.end}`
    case 'cell':
      return `${locator.sheet} 第 ${locator.row} 行第 ${locator.column} 列`
  }
}

export function formatUndoBlockReason(reason: string): string {
  if (typeof reason !== 'string') {
    return DEFAULT_UNDO_BLOCK_REASON_MESSAGE
  }
  const trimmed = reason.trim()
  if (
    SAFE_ERROR_CODE_RE.test(trimmed) &&
    Object.prototype.hasOwnProperty.call(UNDO_BLOCK_CODE_MESSAGES, trimmed)
  ) {
    return UNDO_BLOCK_CODE_MESSAGES[trimmed as keyof typeof UNDO_BLOCK_CODE_MESSAGES]
  }
  return DEFAULT_UNDO_BLOCK_REASON_MESSAGE
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) return false
  }
  return true
}

function isUnitNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
}

export function isValidLocator(value: unknown): value is Locator {
  if (!isPlainRecord(value)) return false
  switch (value.kind) {
    case 'page':
      return (
        hasOnlyAllowedKeys(value, ['kind', 'page']) &&
        typeof value.page === 'number' &&
        isPositiveInt(value.page)
      )
    case 'region':
      return (
        hasOnlyAllowedKeys(value, ['kind', 'page', 'x', 'y', 'w', 'h']) &&
        typeof value.page === 'number' &&
        isPositiveInt(value.page) &&
        isUnitNumber(value.x) &&
        isUnitNumber(value.y) &&
        isUnitNumber(value.w) &&
        isUnitNumber(value.h)
      )
    case 'text':
      return (
        hasOnlyAllowedKeys(value, ['kind', 'start', 'end']) &&
        typeof value.start === 'number' &&
        Number.isSafeInteger(value.start) &&
        value.start >= 0 &&
        typeof value.end === 'number' &&
        isPositiveInt(value.end) &&
        value.start <= value.end
      )
    case 'cell':
      return (
        hasOnlyAllowedKeys(value, ['kind', 'sheet', 'row', 'column']) &&
        typeof value.sheet === 'string' &&
        value.sheet.length >= 1 &&
        findForbiddenUnicode(value.sheet) === null &&
        typeof value.row === 'number' &&
        isPositiveInt(value.row) &&
        typeof value.column === 'number' &&
        isPositiveInt(value.column)
      )
    default:
      return false
  }
}

function cloneClosedLocator(locator: Locator): Locator {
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
      return { kind: 'cell', sheet: locator.sheet, row: locator.row, column: locator.column }
  }
}

export function isValidSourceRef(value: unknown): value is SourceRef {
  if (!isPlainRecord(value)) return false
  if (!hasOnlyAllowedKeys(value, ['sourceId', 'version', 'locator'])) return false
  if (typeof value.sourceId !== 'string' || !isUuidV4(value.sourceId)) return false
  if (typeof value.version !== 'number' || !isPositiveInt(value.version)) return false
  if (value.locator !== undefined && !isValidLocator(value.locator)) return false
  return true
}

export function buildSourceRef(
  sourceId: string,
  version: number,
  locator?: Locator | undefined,
): SourceRef {
  if (locator !== undefined) {
    return { sourceId, version, locator: cloneClosedLocator(locator) }
  }
  return { sourceId, version }
}

function canonicalLocatorKey(locator: Locator | undefined): string {
  if (!locator) return 'whole'
  switch (locator.kind) {
    case 'page':
      return JSON.stringify(['page', locator.page])
    case 'region':
      return JSON.stringify(['region', locator.page, locator.x, locator.y, locator.w, locator.h])
    case 'text':
      return JSON.stringify(['text', locator.start, locator.end])
    case 'cell':
      return JSON.stringify(['cell', locator.sheet, locator.row, locator.column])
  }
}

export function buildSourceRefKey(ref: SourceRef): string {
  return JSON.stringify([ref.sourceId, ref.version, canonicalLocatorKey(ref.locator)])
}

export function dedupeSourceRefs(refs: readonly SourceRef[]): SourceRef[] {
  const seen = new Set<string>()
  const unique: SourceRef[] = []
  for (const ref of refs) {
    const key = buildSourceRefKey(ref)
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(ref)
    }
  }
  return unique
}

export function buildOccurredFromDraft(
  precision: OccurredPrecision,
  date: string,
  time: string,
  zone: string,
): { ok: true, occurred: Occurred } | { ok: false, message: string } {
  if (precision === 'unknown') {
    return {
      ok: true,
      occurred: {
        localDate: null,
        precision: 'unknown',
      },
    }
  }

  const trimmedZone = zone.trim()
  if (trimmedZone.length > 0 && !isValidTimeZone(trimmedZone)) {
    return { ok: false, message: '时区格式无效，请填写有效的 IANA 时区（例如 Asia/Shanghai）或留空。' }
  }
  const zonePart = trimmedZone.length > 0 ? { zone: trimmedZone } : {}

  const trimmedDate = date.trim()
  if (!isValidGregorianDate(trimmedDate)) {
    return { ok: false, message: '请填写有效的公历日期（YYYY-MM-DD），若未知请改为“未知（不编造日期）”。' }
  }

  if (precision === 'day') {
    return {
      ok: true,
      occurred: {
        localDate: trimmedDate,
        precision: 'day',
        ...zonePart,
      },
    }
  }

  const trimmedTime = time.trim()
  if (precision === 'minute') {
    if (!MINUTE_TIME_RE.test(trimmedTime)) {
      return { ok: false, message: '精确到分时请填写有效时间（HH:mm，24 小时制）。' }
    }
    return {
      ok: true,
      occurred: {
        localDate: trimmedDate,
        localTime: trimmedTime,
        precision: 'minute',
        ...zonePart,
      },
    }
  }

  if (!SECOND_TIME_RE.test(trimmedTime)) {
    return { ok: false, message: '精确到秒时请填写有效时间（HH:mm:ss，24 小时制）。' }
  }
  return {
    ok: true,
    occurred: {
      localDate: trimmedDate,
      localTime: trimmedTime,
      precision: 'second',
      ...zonePart,
    },
  }
}

export function createSplitPartDraft(
  clientId: string,
  seed?: Partial<Omit<SplitPartDraft, 'clientId'>>,
): SplitPartDraft {
  const kind: RecordKind = seed?.kind ?? 'experiment'
  const rawExecution: Execution = seed?.execution ?? 'draft'
  const execution: Execution = isExecutableKind(kind) ? rawExecution : 'draft'
  const confirmExecution =
    requiresExecutionConfirmation(kind, execution) && (seed?.confirmExecution ?? false)

  return {
    clientId,
    kind,
    execution,
    confirmExecution,
    body: seed?.body ?? '',
    occurredPrecision: seed?.occurredPrecision ?? 'unknown',
    occurredDate: seed?.occurredDate ?? '',
    occurredTime: seed?.occurredTime ?? '',
    occurredZone: seed?.occurredZone ?? '',
    segmentIds: seed?.segmentIds ? [...seed.segmentIds] : [],
    topicTag: seed?.topicTag ?? '',
    touched: seed?.touched ?? false,
  }
}

export function createInitialSplitParts(
  segments: readonly SourceSegment[] | undefined,
): SplitPartDraft[] {
  const firstUnfiled = segments?.find((seg) => seg.status === 'unfiled')
  if (firstUnfiled) {
    return [
      createSplitPartDraft('part-1', {
        kind: inferRecordKindFromSegment(firstUnfiled),
        segmentIds: [firstUnfiled.id],
        topicTag: firstUnfiled.topicHint ?? '',
        touched: false,
      }),
    ]
  }
  return [createSplitPartDraft('part-1', { touched: false })]
}

export function computeEffectiveSegments(
  segments: readonly SourceSegment[] | undefined,
  localHandledIds: ReadonlySet<string>,
  localDeferredIds: ReadonlySet<string>,
): {
  items: readonly EffectiveSourceSegment[]
  counts: SegmentStatusCounts
  unfiled: readonly EffectiveSourceSegment[]
} {
  const items: EffectiveSourceSegment[] = []
  let unfiledCount = 0
  let handledCount = 0
  let deferredCount = 0

  for (const seg of segments ?? []) {
    let effectiveStatus: SourceSegmentStatus = seg.status
    if (localHandledIds.has(seg.id)) {
      effectiveStatus = 'handled'
    } else if (localDeferredIds.has(seg.id) && seg.status === 'unfiled') {
      effectiveStatus = 'deferred'
    }
    const item: EffectiveSourceSegment = { ...seg, effectiveStatus }
    items.push(item)
    if (effectiveStatus === 'unfiled') unfiledCount += 1
    else if (effectiveStatus === 'handled') handledCount += 1
    else deferredCount += 1
  }

  return {
    items,
    counts: {
      total: items.length,
      unfiled: unfiledCount,
      handled: handledCount,
      deferred: deferredCount,
    },
    unfiled: items.filter((seg) => seg.effectiveStatus === 'unfiled'),
  }
}

export function moveItem<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex < 0 ||
    fromIndex >= items.length ||
    toIndex < 0 ||
    toIndex >= items.length ||
    fromIndex === toIndex
  ) {
    return [...items]
  }
  const next = [...items]
  const [moved] = next.splice(fromIndex, 1)
  if (moved !== undefined) {
    next.splice(toIndex, 0, moved)
  }
  return next
}

export function makePrimaryItem<T>(items: readonly T[], index: number): T[] {
  return moveItem(items, index, 0)
}

function validateOptionalReason(
  reason: string,
  field: string,
  issues: OrganizeValidationIssue[],
): string | undefined {
  const trimmed = reason.trim()
  if (trimmed.length === 0) return undefined
  const forbidden = findForbiddenUnicode(trimmed)
  if (forbidden !== null) {
    issues.push({
      field,
      code: 'FORBIDDEN_UNICODE',
      message: '说明中包含非法控制字符或未配对代理字符，请删除后再提交。',
    })
    return undefined
  }
  if (countCodePoints(trimmed) > MAX_REASON_CODE_POINTS) {
    issues.push({
      field,
      code: 'REASON_TOO_LONG',
      message: `说明不能超过 ${MAX_REASON_CODE_POINTS} 个字符。`,
    })
    return undefined
  }
  return trimmed
}

function validateRequiredReason(
  reason: string,
  field: string,
  label: string,
  issues: OrganizeValidationIssue[],
): string | null {
  const trimmed = reason.trim()
  if (trimmed.length === 0) {
    issues.push({
      field,
      code: 'REASON_REQUIRED',
      message: `请填写${label}（不能为空）。`,
    })
    return null
  }
  const forbidden = findForbiddenUnicode(trimmed)
  if (forbidden !== null) {
    issues.push({
      field,
      code: 'FORBIDDEN_UNICODE',
      message: `${label}包含非法控制字符或未配对代理字符，请删除后再提交。`,
    })
    return null
  }
  if (countCodePoints(trimmed) > MAX_REASON_CODE_POINTS) {
    issues.push({
      field,
      code: 'REASON_TOO_LONG',
      message: `${label}不能超过 ${MAX_REASON_CODE_POINTS} 个字符。`,
    })
    return null
  }
  return trimmed
}

function validateTargetEntry(
  target: OrganizeTargetSummary,
  field: string,
  issues: OrganizeValidationIssue[],
): { id: string, baseVersion: number } | null {
  if (!isUuidV4(target.id) || !isPositiveInt(target.version)) {
    issues.push({
      field,
      code: 'INVALID_TARGET',
      message: `目标记录 ${target.code} 的标识或基线版本无效。`,
    })
    return null
  }
  return { id: target.id, baseVersion: target.version }
}

export function buildSplitCommand(input: {
  sourceDetail: SourceDetail
  parentTarget: OrganizeTargetSummary | undefined
  staleParentTarget?: boolean | undefined
  parts: readonly SplitPartDraft[]
  reason: string
  segments?: readonly SourceSegment[] | undefined
}): OrganizeCommandBuildResult {
  const issues: OrganizeValidationIssue[] = []

  if (!isUuidV4(input.sourceDetail.sourceId) || !isPositiveInt(input.sourceDetail.version)) {
    issues.push({
      field: 'source',
      code: 'INVALID_SOURCE',
      message: '原件标识或版本号无效，无法生成拆分命令。',
    })
  }

  let validatedParent: { id: string, baseVersion: number } | null = null
  if (!input.parentTarget) {
    issues.push(
      input.staleParentTarget
        ? {
            field: 'parentTarget',
            code: 'STALE_TARGET',
            message: '原选择的来源母记录已不存在，请重新选择有效的目标记录后再执行拆分。',
          }
        : {
            field: 'parentTarget',
            code: 'TARGET_REQUIRED',
            message: '请先选择要拆分的来源目标记录。',
          },
    )
  } else {
    validatedParent = validateTargetEntry(input.parentTarget, 'parentTarget', issues)
  }

  if (input.parts.length === 0) {
    issues.push({
      field: 'parts',
      code: 'PARTS_REQUIRED',
      message: '请至少保留 1 个拆分条目。',
    })
  }

  const validReason = validateOptionalReason(input.reason, 'splitReason', issues)
  const segmentMap = new Map<string, SourceSegment>()
  for (const seg of input.segments ?? []) {
    segmentMap.set(seg.id, seg)
  }

  const builtParts: CreateRecord[] = []

  input.parts.forEach((part, index) => {
    const num = index + 1
    const trimmedBody = part.body.trim()
    if (trimmedBody.length === 0) {
      issues.push({
        field: `part-${index}-body`,
        code: 'PART_BODY_REQUIRED',
        message: `拆分条目 #${num} 的正文内容不能为空。`,
        partIndex: index,
      })
    } else if (findForbiddenUnicode(trimmedBody) !== null) {
      issues.push({
        field: `part-${index}-body`,
        code: 'FORBIDDEN_UNICODE',
        message: `拆分条目 #${num} 正文包含非法控制字符或未配对代理字符。`,
        partIndex: index,
      })
    }

    const effectiveExecution: Execution = isExecutableKind(part.kind) ? part.execution : 'draft'
    if (!isExecutableKind(part.kind) && part.execution !== 'draft') {
      issues.push({
        field: `part-${index}-execution`,
        code: 'INVALID_EXECUTION_FOR_KIND',
        message: `拆分条目 #${num} 类型为「${formatRecordKind(part.kind)}」，仅实验与计划可设置执行状态。`,
        partIndex: index,
      })
    }

    const needsConfirm = requiresExecutionConfirmation(part.kind, effectiveExecution)
    if (needsConfirm && !part.confirmExecution) {
      issues.push({
        field: `part-${index}-confirmExecution`,
        code: 'CONFIRM_EXECUTION_REQUIRED',
        message: `拆分条目 #${num} 为「${formatExecution(effectiveExecution)}」状态，请勾选确认已实际执行。`,
        partIndex: index,
      })
    }

    const occurredResult = buildOccurredFromDraft(
      part.occurredPrecision,
      part.occurredDate,
      part.occurredTime,
      part.occurredZone,
    )
    if (!occurredResult.ok) {
      issues.push({
        field: `part-${index}-occurred`,
        code: 'INVALID_OCCURRED',
        message: `拆分条目 #${num}：${occurredResult.message}`,
        partIndex: index,
      })
    }

    const rawRefs: SourceRef[] = []
    let missingSegmentCount = 0
    for (const segId of part.segmentIds) {
      const seg = segmentMap.get(segId)
      if (!seg) {
        missingSegmentCount += 1
        continue
      }
      if (seg.locator !== undefined && !isValidLocator(seg.locator)) {
        issues.push({
          field: `part-${index}-segments`,
          code: 'INVALID_LOCATOR',
          message: `拆分条目 #${num} 关联片段的定位信息格式无效。`,
          partIndex: index,
        })
        continue
      }
      rawRefs.push(
        buildSourceRef(input.sourceDetail.sourceId, input.sourceDetail.version, seg.locator),
      )
    }
    if (missingSegmentCount > 0) {
      issues.push({
        field: `part-${index}-segments`,
        code: 'STALE_SEGMENT',
        message: `拆分条目 #${num} 所选原件片段（共 ${missingSegmentCount} 项）已不存在，请清除失效片段并重新选择有效片段后再提交。`,
        partIndex: index,
      })
    }
    if (part.segmentIds.length === 0 && rawRefs.length === 0) {
      rawRefs.push(buildSourceRef(input.sourceDetail.sourceId, input.sourceDetail.version))
    }
    const partRefs = dedupeSourceRefs(rawRefs)

    if (occurredResult.ok) {
      const record: CreateRecord = {
        kind: part.kind,
        body: trimmedBody,
        execution: effectiveExecution,
        occurred: occurredResult.occurred,
        sourceRefs: partRefs,
        ...(needsConfirm && part.confirmExecution ? { confirmExecution: true } : {}),
      }
      builtParts.push(record)
    }
  })

  if (issues.length > 0 || !validatedParent) {
    return { ok: false, issues }
  }

  const command: RecordCommand = {
    action: 'split',
    targets: [validatedParent],
    parts: builtParts,
    ...(validReason !== undefined ? { reason: validReason } : {}),
  }

  return { ok: true, command }
}

export function buildMergeCommand(input: {
  selectedTargets: readonly OrganizeTargetSummary[]
  reason: string
  sourceRefs?: readonly SourceRef[] | undefined
}): OrganizeCommandBuildResult {
  const issues: OrganizeValidationIssue[] = []

  if (input.selectedTargets.length < 2) {
    issues.push({
      field: 'mergeTargets',
      code: 'MIN_TWO_TARGETS',
      message: '合并操作至少需要选择 2 条目标记录，并排定首条为主记录。',
    })
  }

  const targets: { id: string, baseVersion: number }[] = []
  const seenIds = new Set<string>()
  for (const target of input.selectedTargets) {
    if (seenIds.has(target.id)) {
      issues.push({
        field: 'mergeTargets',
        code: 'DUPLICATE_TARGET',
        message: `记录 ${target.code} 被重复选择，请去除重复项。`,
      })
      continue
    }
    seenIds.add(target.id)
    const validated = validateTargetEntry(target, 'mergeTargets', issues)
    if (validated) targets.push(validated)
  }

  const validReason = validateRequiredReason(input.reason, 'mergeReason', '合并原因', issues)

  const validatedRefs: SourceRef[] = []
  if (input.sourceRefs !== undefined) {
    for (let i = 0; i < input.sourceRefs.length; i += 1) {
      const ref = input.sourceRefs[i]
      if (!isValidSourceRef(ref)) {
        issues.push({
          field: 'mergeSourceRefs',
          code: 'INVALID_SOURCE_REF',
          message: `第 ${i + 1} 条原件引用格式无效（需包含有效原件编号、正整数版本号及合法定位信息）。`,
        })
        continue
      }
      validatedRefs.push(buildSourceRef(ref.sourceId, ref.version, ref.locator))
    }
  }
  const dedupedRefs = dedupeSourceRefs(validatedRefs)

  if (issues.length > 0 || validReason === null) {
    return { ok: false, issues }
  }

  const command: RecordCommand = {
    action: 'merge',
    targets,
    reason: validReason,
    ...(dedupedRefs.length > 0 ? { sourceRefs: dedupedRefs } : {}),
  }

  return { ok: true, command }
}

export function buildReferenceCommand(input: {
  sourceDetail: SourceDetail
  selectedTargets: readonly OrganizeTargetSummary[]
  selectedSegmentIds: readonly string[]
  segments?: readonly SourceSegment[] | undefined
  reason: string
}): OrganizeCommandBuildResult {
  const issues: OrganizeValidationIssue[] = []

  if (!isUuidV4(input.sourceDetail.sourceId) || !isPositiveInt(input.sourceDetail.version)) {
    issues.push({
      field: 'source',
      code: 'INVALID_SOURCE',
      message: '原件标识或版本号无效，无法建立引用。',
    })
  }

  if (input.selectedTargets.length < 1) {
    issues.push({
      field: 'refTargets',
      code: 'MIN_ONE_TARGET',
      message: '请至少选择 1 条要关联原件的目标记录。',
    })
  }

  const targets: { id: string, baseVersion: number }[] = []
  const seenIds = new Set<string>()
  for (const target of input.selectedTargets) {
    if (seenIds.has(target.id)) continue
    seenIds.add(target.id)
    const validated = validateTargetEntry(target, 'refTargets', issues)
    if (validated) targets.push(validated)
  }

  const segmentMap = new Map<string, SourceSegment>()
  for (const seg of input.segments ?? []) {
    segmentMap.set(seg.id, seg)
  }

  const rawRefs: SourceRef[] = []
  let missingSegmentCount = 0
  for (const segId of input.selectedSegmentIds) {
    const seg = segmentMap.get(segId)
    if (!seg) {
      missingSegmentCount += 1
      continue
    }
    if (seg.locator !== undefined && !isValidLocator(seg.locator)) {
      issues.push({
        field: 'refSegments',
        code: 'INVALID_LOCATOR',
        message: `原件片段「${seg.label}」的定位信息格式无效。`,
      })
      continue
    }
    rawRefs.push(
      buildSourceRef(input.sourceDetail.sourceId, input.sourceDetail.version, seg.locator),
    )
  }
  if (missingSegmentCount > 0) {
    issues.push({
      field: 'refSegments',
      code: 'STALE_SEGMENT',
      message: `所选原件片段（共 ${missingSegmentCount} 项）已不存在，请清除失效片段并重新选择有效片段后再建立引用。`,
    })
  }
  if (input.selectedSegmentIds.length === 0 && rawRefs.length === 0) {
    rawRefs.push(buildSourceRef(input.sourceDetail.sourceId, input.sourceDetail.version))
  }
  const sourceRefs = dedupeSourceRefs(rawRefs)

  const validReason = validateOptionalReason(input.reason, 'refReason', issues)

  if (issues.length > 0) {
    return { ok: false, issues }
  }

  const command: RecordCommand = {
    action: 'reference',
    targets,
    sourceRefs,
    ...(validReason !== undefined ? { reason: validReason } : {}),
  }

  return { ok: true, command }
}

export function buildArchiveCommand(input: {
  selectedTargets: readonly OrganizeTargetSummary[]
  reason: string
}): OrganizeCommandBuildResult {
  const issues: OrganizeValidationIssue[] = []

  if (input.selectedTargets.length < 1) {
    issues.push({
      field: 'archiveTargets',
      code: 'MIN_ONE_TARGET',
      message: '请至少选择 1 条要归档的目标记录。',
    })
  }

  const targets: { id: string, baseVersion: number }[] = []
  const seenIds = new Set<string>()
  for (const target of input.selectedTargets) {
    if (seenIds.has(target.id)) continue
    seenIds.add(target.id)
    const validated = validateTargetEntry(target, 'archiveTargets', issues)
    if (validated) targets.push(validated)
  }

  const validReason = validateOptionalReason(input.reason, 'archiveReason', issues)

  if (issues.length > 0) {
    return { ok: false, issues }
  }

  const command: RecordCommand = {
    action: 'archive',
    targets,
    ...(validReason !== undefined ? { reason: validReason } : {}),
  }

  return { ok: true, command }
}

export function buildUndoPayload(input: {
  impact: UndoImpactPreview
  reason: string
  confirmCompensation: boolean
}): UndoBuildResult {
  const issues: OrganizeValidationIssue[] = []

  if (input.impact.blocked.length > 0) {
    issues.push({
      field: 'undoBlocked',
      code: 'UNDO_BLOCKED',
      message: '当前修订存在阻塞条件，不能执行撤销。',
    })
  }

  if (!isPositiveInt(input.impact.baseVersion)) {
    issues.push({
      field: 'undoBaseVersion',
      code: 'INVALID_BASE_VERSION',
      message: '撤销基线版本号无效，请重新获取影响预览。',
    })
  }

  if (!isValidPreviewDigest(input.impact.preview)) {
    issues.push({
      field: 'undoPreview',
      code: 'INVALID_PREVIEW_DIGEST',
      message: '撤销影响摘要格式无效，请重新获取影响预览。',
    })
  }

  if (input.impact.compensationRequired && !input.confirmCompensation) {
    issues.push({
      field: 'undoCompensation',
      code: 'COMPENSATION_CONFIRM_REQUIRED',
      message: '请先勾选“我已核对后续影响，确认执行补偿撤销”。',
    })
  }

  const validReason = validateRequiredReason(input.reason, 'undoReason', '撤销原因', issues)

  if (issues.length > 0 || validReason === null) {
    return { ok: false, issues }
  }

  const payload: Undo = {
    baseVersion: input.impact.baseVersion,
    reason: validReason,
    preview: input.impact.preview,
    ...(input.impact.compensationRequired ? { confirmCompensation: true } : {}),
  }

  return { ok: true, payload }
}

function asAllowlistedErrorCode(value: unknown): SafeOrganizeErrorCode | null {
  if (typeof value !== 'string') return null
  if (!SAFE_ERROR_CODE_RE.test(value)) return null
  if (Object.prototype.hasOwnProperty.call(ORGANIZE_ERROR_MESSAGES, value)) {
    return value as SafeOrganizeErrorCode
  }
  return null
}

export function extractSafeOrganizeErrorCode(error: unknown): SafeOrganizeErrorCode | null {
  if (error !== null && typeof error === 'object') {
    const obj = error as { code?: unknown, error?: unknown }
    const direct = asAllowlistedErrorCode(obj.code)
    if (direct !== null) return direct
    if (obj.error !== null && typeof obj.error === 'object') {
      const nested = asAllowlistedErrorCode((obj.error as { code?: unknown }).code)
      if (nested !== null) return nested
    }
  }
  if (error instanceof Error) {
    return asAllowlistedErrorCode(error.message)
  }
  return null
}

export function mapOrganizeError(
  error: unknown,
  fallback: string = DEFAULT_ORGANIZE_ERROR_MESSAGE,
): string {
  const code = extractSafeOrganizeErrorCode(error)
  if (code === null) return fallback
  return ORGANIZE_ERROR_MESSAGES[code]
}
