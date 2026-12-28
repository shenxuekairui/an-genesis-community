import type {
  AppendEventDraft,
  CreateRecord,
  DetailErrorContext,
  DetailValidationIssue,
  Execution,
  FilingState,
  Locator,
  MergeSide,
  Occurred,
  PatchRecord,
  RecordDetail,
  RecordDetailDraft,
  RecordEventKind,
  RecordKind,
  RecordOccurredDraft,
  RecordReceipt,
  RecordSectionKey,
  RecordSections,
  RestoreRecordPayload,
  SourceKind,
  SourceRef,
  VersionConflictAction,
  VersionConflictDiffItem,
  VersionConflictSnapshot,
  VersionConflictState,
} from './types.ts'

export const MAX_REASON_CODE_POINTS = 4096
export const MAX_SAFE_VERSION = 2147483647

export const SECTION_KEYS: readonly RecordSectionKey[] = [
  'purpose',
  'plan',
  'procedure',
  'observation',
  'materials',
  'result',
  'interpretation',
  'todo',
]

export const SECTION_META: readonly {
  key: RecordSectionKey
  label: string
  hint: string
}[] = [
  { key: 'purpose', label: '实验目的', hint: '记录本次实验拟验证的问题或目标' },
  { key: 'plan', label: '实验计划', hint: '记录实验梯度、对照设计与预设参数' },
  { key: 'procedure', label: '实验步骤', hint: '记录实际执行步骤与关键条件变化' },
  { key: 'observation', label: '过程观察', hint: '记录颜色、析气、电位漂移等实时现象' },
  { key: 'materials', label: '材料与样品', hint: '记录试剂批次、样品编号与耗材来源' },
  { key: 'result', label: '实测结果', hint: '记录直接测量数值与初步统计结果' },
  { key: 'interpretation', label: '解释与讨论', hint: '记录机理分析、异常排查与假设讨论' },
  { key: 'todo', label: '后续待办', hint: '记录待补充表征、复测安排或后续验证' },
]

export const RECORD_KIND_LABELS: Readonly<Record<RecordKind, string>> = {
  experiment: '实验记录',
  observation: '观察记录',
  measurement: '测定记录',
  discussion: '讨论记录',
  plan: '实验计划',
  todo: '待办记录',
  note: '随记说明',
  reservation: '仪器预约',
}

export const EXECUTION_OPTIONS: readonly { value: Execution; label: string }[] = [
  { value: 'draft', label: '草稿（未执行）' },
  { value: 'planned', label: '已计划（未执行）' },
  { value: 'running', label: '运行中（计入运行次数）' },
  { value: 'ended', label: '已结束（计入运行次数）' },
  { value: 'aborted', label: '已中止（计入运行次数）' },
  { value: 'cancelled', label: '已取消（不计入运行次数）' },
]

export const FILING_OPTIONS: readonly { value: FilingState; label: string }[] = [
  { value: 'unfiled', label: '待整理' },
  { value: 'partial', label: '部分归档' },
  { value: 'archived', label: '已归档' },
]

export const EVENT_KIND_OPTIONS: readonly { value: RecordEventKind; label: string }[] = [
  { value: 'observation', label: '观察' },
  { value: 'measurement', label: '测定' },
  { value: 'return', label: '回传' },
  { value: 'note', label: '说明' },
]

export const OCCURRED_PRECISION_OPTIONS: readonly {
  value: Occurred['precision']
  label: string
}[] = [
  { value: 'unknown', label: '未知（不推断日期）' },
  { value: 'day', label: '精确到日' },
  { value: 'minute', label: '精确到分' },
  { value: 'second', label: '精确到秒' },
]

export const UNKNOWN_DATE_LABEL = '日期未记录（未知，未推断发生日）'

const VALID_EXECUTIONS: ReadonlySet<string> = new Set(EXECUTION_OPTIONS.map((item) => item.value))
const VALID_FILINGS: ReadonlySet<string> = new Set(FILING_OPTIONS.map((item) => item.value))
const VALID_SECTION_KEY_SET: ReadonlySet<string> = new Set(SECTION_KEYS)
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const GREGORIAN_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const MINUTE_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const SECOND_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/
const NON_WHITESPACE_RE = /\S/
const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/

const DETAIL_ERROR_MESSAGES = {
  VERSION_CONFLICT: '记录已在其他设备或窗口更新，本机未保存修改已保留，请先核对三方差异后再处理。',
  STALE_PREVIEW: '记录状态已变化，请刷新后再试，本机未保存修改已保留。',
  OPERATION_REUSED: '该提交请求标识已被复用，请重新提交最新修改。',
  ATTACHMENT_MISSING: '关联原件尚未全部核验完成，请确认原件状态后再保存。',
  INVALID_INPUT: '提交内容未通过格式、日期或执行状态校验，请核对后重试。',
  NOT_FOUND: '未找到目标记录或历史修订，请刷新后重试。',
  SESSION_EXPIRED: '当前会话已失效，请重新登录原账号后继续，本机修改已保留。',
  FORBIDDEN: '当前账号无权修改或恢复此记录。',
  RATE_LIMITED: '操作过于频繁，请稍后重试。',
  NETWORK_INTERRUPTED: '网络连接中断，本机未保存修改已保留，恢复联网后可重试。',
  TEMPORARY_FAILURE: '服务暂不可用，本机未保存修改已保留，请稍后重试。',
} as const satisfies Record<string, string>

export type DetailErrorCode = keyof typeof DETAIL_ERROR_MESSAGES

const FALLBACK_ERROR_BY_CONTEXT: Readonly<Record<DetailErrorContext, string>> = {
  save: '保存未完成，本机未保存修改已保留，请稍后重试。',
  event: '追加事件未完成，事件输入已保留，请稍后重试。',
  restore: '恢复历史版本未完成，当前记录与本机输入未改动，请稍后重试。',
  save_as_new: '另存为新记录未完成，本机未保存修改已保留，请稍后重试。',
  dispute: '说法争议处理结果尚未保存，各方原文依据仍完整保留，请稍后重试。',
  reload: '重新载入最新记录未完成，本机未保存修改已保留，请稍后重试。',
}

export function buildRecordIdentity(
  recordKey: string | number | undefined,
  recordId: string,
): string {
  const keyType = recordKey === undefined ? 'undefined' : typeof recordKey
  const keyValue =
    recordKey === undefined
      ? null
      : typeof recordKey === 'number'
        ? Object.is(recordKey, -0)
          ? '-0'
          : String(recordKey)
        : recordKey
  return JSON.stringify([keyType, keyValue, recordId])
}

export function buildRecordSignature(record: RecordDetail): string {
  return JSON.stringify(record)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isValidUuidV4(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4_RE.test(value)
}

function isUnitNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
}

function isValidLocator(value: unknown): value is Locator {
  if (!isPlainObject(value)) return false
  switch (value.kind) {
    case 'page':
      return isValidPositiveVersion(value.page)
    case 'region':
      return (
        isValidPositiveVersion(value.page) &&
        isUnitNumber(value.x) &&
        isUnitNumber(value.y) &&
        isUnitNumber(value.w) &&
        isUnitNumber(value.h)
      )
    case 'text':
      return (
        typeof value.start === 'number' &&
        Number.isSafeInteger(value.start) &&
        value.start >= 0 &&
        value.start <= MAX_SAFE_VERSION &&
        isValidPositiveVersion(value.end)
      )
    case 'cell':
      return (
        typeof value.sheet === 'string' &&
        value.sheet.length >= 1 &&
        findForbiddenUnicode(value.sheet) === null &&
        isValidPositiveVersion(value.row) &&
        isValidPositiveVersion(value.column)
      )
    default:
      return false
  }
}

function isValidSourceRef(value: unknown): value is SourceRef {
  if (!isPlainObject(value)) return false
  if (!isValidUuidV4(value.sourceId)) return false
  if (!isValidPositiveVersion(value.version)) return false
  if (value.locator !== undefined && !isValidLocator(value.locator)) return false
  return true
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

function cloneLocator(locator: Locator): Locator {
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

function canonicalOccurredKey(occ: Occurred): string {
  return JSON.stringify([occ.precision, occ.localDate, occ.localTime ?? null, occ.zone ?? null])
}

export function sourceRefKey(ref: SourceRef): string {
  return JSON.stringify([ref.sourceId, ref.version, canonicalLocatorKey(ref.locator)])
}

export function isValidPositiveVersion(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_SAFE_VERSION
  )
}

// Reject NUL (U+0000) and unpaired UTF-16 surrogates while permitting valid astral surrogate pairs.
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

export function validateAuditReason(
  value: string,
  required: boolean,
):
  | { ok: true; value: string | undefined }
  | { ok: false; code: string; message: string } {
  const unicodeIssue = findForbiddenUnicode(value)
  if (unicodeIssue !== null) {
    return {
      ok: false,
      code: 'FORBIDDEN_UNICODE',
      message: '说明文本包含不可存储的空字符或孤立代理字符，请删除后再提交。',
    }
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    if (required) {
      return {
        ok: false,
        code: 'REASON_REQUIRED',
        message: '请填写明确的处理或恢复说明（1 至 4096 个字符）。',
      }
    }
    return { ok: true, value: undefined }
  }
  const cpCount = countCodePoints(trimmed)
  if (cpCount < 1 || cpCount > MAX_REASON_CODE_POINTS) {
    return {
      ok: false,
      code: 'REASON_LENGTH',
      message: `说明长度须在 1 至 ${MAX_REASON_CODE_POINTS} 个字符之间。`,
    }
  }
  return { ok: true, value: trimmed }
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
  if (!NON_WHITESPACE_RE.test(zone)) return false
  if (findForbiddenUnicode(zone) !== null) return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

export function isValidOccurred(occurred: unknown): occurred is Occurred {
  if (!occurred || typeof occurred !== 'object' || Array.isArray(occurred)) return false
  const candidate = occurred as Record<string, unknown>
  const precision = candidate.precision
  const localDate = candidate.localDate
  const localTime = candidate.localTime
  const zone = candidate.zone

  if (zone !== undefined) {
    if (typeof zone !== 'string' || !isValidTimeZone(zone)) return false
  }

  if (precision === 'unknown') {
    return localDate === null && localTime === undefined
  }
  if (typeof localDate !== 'string' || !isValidGregorianDate(localDate)) {
    return false
  }
  if (precision === 'day') {
    return localTime === undefined
  }
  if (typeof localTime !== 'string') return false
  if (precision === 'minute') {
    return MINUTE_TIME_RE.test(localTime)
  }
  if (precision === 'second') {
    return SECOND_TIME_RE.test(localTime)
  }
  return false
}

export function occurredToDraft(occurred: Occurred): RecordOccurredDraft {
  return {
    precision: occurred.precision,
    localDate: occurred.precision === 'unknown' ? '' : (occurred.localDate ?? ''),
    localTime:
      occurred.precision === 'unknown' || occurred.precision === 'day'
        ? ''
        : (occurred.localTime ?? ''),
    zone: occurred.precision === 'unknown' ? '' : (occurred.zone ?? ''),
  }
}

export function draftToOccurred(
  draft: RecordOccurredDraft,
):
  | { ok: true; occurred: Occurred }
  | { ok: false; code: string; message: string } {
  if (draft.precision === 'unknown') {
    return {
      ok: true,
      occurred: {
        localDate: null,
        precision: 'unknown',
      },
    }
  }

  const rawZone = draft.zone
  if (findForbiddenUnicode(rawZone) !== null) {
    return {
      ok: false,
      code: 'FORBIDDEN_UNICODE',
      message: '时区字段包含无效字符，请删除后再提交。',
    }
  }
  const trimmedZone = rawZone.trim()
  if (trimmedZone.length > 0 && !isValidTimeZone(trimmedZone)) {
    return {
      ok: false,
      code: 'INVALID_TIME_ZONE',
      message: '时区名称无效，请输入标准 IANA 时区（例如 Asia/Shanghai 或 UTC），或留空。',
    }
  }
  const zoneProp = trimmedZone.length > 0 ? { zone: trimmedZone } : {}

  const trimmedDate = draft.localDate.trim()
  if (!isValidGregorianDate(trimmedDate)) {
    return {
      ok: false,
      code: 'INVALID_LOCAL_DATE',
      message: '请填写有效的公历日期（YYYY-MM-DD），或将发生时间精度设为「未知」。',
    }
  }

  if (draft.precision === 'day') {
    return {
      ok: true,
      occurred: {
        precision: 'day',
        localDate: trimmedDate,
        ...zoneProp,
      },
    }
  }

  const trimmedTime = draft.localTime.trim()
  if (draft.precision === 'minute') {
    if (!MINUTE_TIME_RE.test(trimmedTime)) {
      return {
        ok: false,
        code: 'INVALID_LOCAL_TIME',
        message: '精确到分时请填写 24 小时制时间（HH:MM，例如 14:30）。',
      }
    }
    return {
      ok: true,
      occurred: {
        precision: 'minute',
        localDate: trimmedDate,
        localTime: trimmedTime,
        ...zoneProp,
      },
    }
  }

  if (draft.precision === 'second') {
    if (!SECOND_TIME_RE.test(trimmedTime)) {
      return {
        ok: false,
        code: 'INVALID_LOCAL_TIME',
        message: '精确到秒时请填写 24 小时制时间（HH:MM:SS，例如 14:30:05）。',
      }
    }
    return {
      ok: true,
      occurred: {
        precision: 'second',
        localDate: trimmedDate,
        localTime: trimmedTime,
        ...zoneProp,
      },
    }
  }

  return {
    ok: false,
    code: 'INVALID_PRECISION',
    message: '发生时间精度不受支持，请重新选择。',
  }
}

export function areOccurredEqual(a: Occurred, b: Occurred): boolean {
  if (a.precision !== b.precision) return false
  if (a.precision === 'unknown') {
    return a.localDate === b.localDate
  }
  return (
    a.localDate === b.localDate &&
    (a.localTime ?? undefined) === (b.localTime ?? undefined) &&
    (a.zone ?? undefined) === (b.zone ?? undefined)
  )
}

export function formatOccurred(occurred: Occurred): string {
  const zoneSuffix = occurred.zone ? `（${occurred.zone}）` : ''
  if (occurred.precision === 'unknown') {
    return `${UNKNOWN_DATE_LABEL}${zoneSuffix}`
  }
  if (occurred.precision === 'day') {
    return `${occurred.localDate ?? '—'}${zoneSuffix}`
  }
  return `${occurred.localDate ?? '—'} ${occurred.localTime ?? ''}`.trim() + zoneSuffix
}

export function formatRecordKind(kind: RecordKind): string {
  return RECORD_KIND_LABELS[kind]
}

export function formatExecution(execution: Execution): string {
  const match = EXECUTION_OPTIONS.find((item) => item.value === execution)
  return match ? match.label : execution
}

export function formatFiling(filing: FilingState): string {
  const match = FILING_OPTIONS.find((item) => item.value === filing)
  return match ? match.label : filing
}

export function formatEventKind(kind: RecordEventKind): string {
  const match = EVENT_KIND_OPTIONS.find((item) => item.value === kind)
  return match ? match.label : kind
}

export function formatSourceKind(kind: SourceKind): string {
  switch (kind) {
    case 'text':
      return '文本原件'
    case 'managed':
      return '托管原件'
    case 'external':
      return '仅外部位置引用（未随附字节）'
  }
}

export function formatSectionLabel(key: RecordSectionKey): string {
  const match = SECTION_META.find((item) => item.key === key)
  return match ? match.label : key
}

export function formatLocator(locator: Locator): string {
  switch (locator.kind) {
    case 'page':
      return `第 ${locator.page} 页`
    case 'region':
      return `第 ${locator.page} 页区域 (${Math.round(locator.x * 100)}%, ${Math.round(locator.y * 100)}%)`
    case 'text':
      return `字符区间 ${locator.start}–${locator.end}`
    case 'cell':
      return `表格 ${locator.sheet} 第 ${locator.row} 行第 ${locator.column} 列`
  }
}

export function isRunnableKind(kind: RecordKind): boolean {
  return kind === 'experiment' || kind === 'plan'
}

export function isCountedExecution(execution: Execution): boolean {
  return execution === 'running' || execution === 'ended' || execution === 'aborted'
}

export function isTerminalExecution(execution: Execution): boolean {
  return execution === 'ended' || execution === 'aborted' || execution === 'cancelled'
}

export function getAllowedNextExecutions(
  kind: RecordKind,
  baseline: Execution,
): readonly Execution[] {
  if (!isRunnableKind(kind)) return ['draft']
  if (isTerminalExecution(baseline)) return [baseline]
  if (baseline === 'running') return ['running', 'ended', 'aborted']
  return ['draft', 'planned', 'running', 'ended', 'aborted', 'cancelled']
}

export function needsExecutionConfirmation(
  kind: RecordKind,
  baseline: Execution,
  next: Execution,
): boolean {
  return (
    isRunnableKind(kind) &&
    (baseline === 'draft' || baseline === 'planned') &&
    isCountedExecution(next)
  )
}

export function createEmptySectionsRecord(): Record<RecordSectionKey, string> {
  return {
    purpose: '',
    plan: '',
    procedure: '',
    observation: '',
    materials: '',
    result: '',
    interpretation: '',
    todo: '',
  }
}

export function normalizeSectionsRecord(
  sections: RecordSections | undefined,
): Record<RecordSectionKey, string> {
  const result = createEmptySectionsRecord()
  if (!sections) return result
  for (const key of SECTION_KEYS) {
    const value = sections[key]
    result[key] = typeof value === 'string' ? value : ''
  }
  return result
}

export function getInitialExpandedSections(
  sections: RecordSections | undefined,
): RecordSectionKey[] {
  const expanded: RecordSectionKey[] = []
  for (const key of SECTION_KEYS) {
    const value = sections?.[key]
    if (typeof value === 'string' && value.length > 0) {
      expanded.push(key)
    }
  }
  return expanded
}

export function createRecordDraft(
  record: Pick<RecordDetail, 'body' | 'sections' | 'execution' | 'occurred' | 'filing'>,
): RecordDetailDraft {
  return {
    body: record.body,
    sections: normalizeSectionsRecord(record.sections),
    execution: record.execution,
    confirmExecution: false,
    occurred: occurredToDraft(record.occurred),
    filing: record.filing,
  }
}

export function createEmptyEventDraft(): AppendEventDraft {
  return {
    kind: 'observation',
    occurred: {
      precision: 'unknown',
      localDate: '',
      localTime: '',
      zone: '',
    },
    body: '',
    reason: '',
    selectedSourceKeys: [],
  }
}

export function moveVisibleSection(
  sectionOrder: readonly RecordSectionKey[],
  expandedSections: readonly RecordSectionKey[],
  key: RecordSectionKey,
  direction: 'up' | 'down',
): RecordSectionKey[] {
  const expandedSet = new Set(expandedSections)
  const visible = sectionOrder.filter((item) => expandedSet.has(item))
  const visibleIndex = visible.indexOf(key)
  if (visibleIndex < 0) return [...sectionOrder]

  const neighborVisibleIndex = direction === 'up' ? visibleIndex - 1 : visibleIndex + 1
  const neighborKey = visible[neighborVisibleIndex]
  if (!neighborKey) return [...sectionOrder]

  const next = [...sectionOrder]
  const indexA = next.indexOf(key)
  const indexB = next.indexOf(neighborKey)
  if (indexA < 0 || indexB < 0) return next

  next[indexA] = neighborKey
  next[indexB] = key
  return next
}

export function isRecordDraftDirty(
  baseline: Pick<RecordDetail, 'body' | 'sections' | 'execution' | 'occurred' | 'filing'>,
  draft: RecordDetailDraft,
): boolean {
  if (draft.body !== baseline.body) return true
  if (draft.execution !== baseline.execution) return true
  if (draft.filing !== baseline.filing) return true
  for (const key of SECTION_KEYS) {
    const baseVal = baseline.sections[key] ?? ''
    if (draft.sections[key] !== baseVal) return true
  }
  const parsedOccurred = draftToOccurred(draft.occurred)
  if (!parsedOccurred.ok) return true
  if (!areOccurredEqual(baseline.occurred, parsedOccurred.occurred)) return true
  return false
}

export function cloneSourceRef(ref: SourceRef): SourceRef {
  return {
    sourceId: ref.sourceId,
    version: ref.version,
    ...(ref.locator ? { locator: cloneLocator(ref.locator) } : {}),
  }
}

export function dedupeSourceRefs(refs: readonly SourceRef[]): SourceRef[] {
  const seen = new Set<string>()
  const result: SourceRef[] = []
  for (const ref of refs) {
    const key = sourceRefKey(ref)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(cloneSourceRef(ref))
  }
  return result
}

export function buildRecordPatch(
  record: RecordDetail,
  draft: RecordDetailDraft,
  options?: {
    baseVersion?: number | undefined
    reason?: string | undefined
    baselineSnapshot?: VersionConflictSnapshot | undefined
  },
):
  | { ok: true; patch: PatchRecord | null; changedFields: readonly string[] }
  | { ok: false; issues: readonly DetailValidationIssue[] } {
  const issues: DetailValidationIssue[] = []
  const baseVersion = options?.baseVersion ?? record.version
  const compareBase: VersionConflictSnapshot = options?.baselineSnapshot ?? {
    body: record.body,
    sections: record.sections,
    execution: record.execution,
    occurred: record.occurred,
    filing: record.filing,
  }

  if (!isValidPositiveVersion(baseVersion)) {
    issues.push({
      field: 'general',
      code: 'INVALID_BASE_VERSION',
      message: '当前记录基线版本号无效，请重新载入后再保存。',
    })
  }

  if (findForbiddenUnicode(draft.body) !== null) {
    issues.push({
      field: 'body',
      code: 'FORBIDDEN_UNICODE',
      message: '自由正文包含不可存储的空字符或孤立代理字符，请移除后再保存。',
    })
  }

  for (const key of SECTION_KEYS) {
    if (findForbiddenUnicode(draft.sections[key]) !== null) {
      issues.push({
        field: `section:${key}`,
        code: 'FORBIDDEN_UNICODE',
        message: `模块「${formatSectionLabel(key)}」包含不可存储的空字符或孤立代理字符，请移除后再保存。`,
      })
    }
  }

  const parsedOccurred = draftToOccurred(draft.occurred)
  if (!parsedOccurred.ok) {
    issues.push({
      field: 'occurred',
      code: parsedOccurred.code,
      message: parsedOccurred.message,
    })
  }

  const allowedExecutions = getAllowedNextExecutions(record.kind, compareBase.execution)
  if (!allowedExecutions.includes(draft.execution)) {
    issues.push({
      field: 'execution',
      code: 'INVALID_EXECUTION_TRANSITION',
      message: isRunnableKind(record.kind)
        ? '当前执行状态不允许切换为所选目标状态。'
        : '此记录类型不计入独立运行次数，执行状态须保持为「草稿」。',
    })
  }

  const executionChanged = draft.execution !== compareBase.execution
  const requiresConfirm =
    executionChanged &&
    needsExecutionConfirmation(record.kind, compareBase.execution, draft.execution)

  if (requiresConfirm && !draft.confirmExecution) {
    issues.push({
      field: 'confirmExecution',
      code: 'CONFIRM_EXECUTION_REQUIRED',
      message: '首次将实验/计划记录置为实际执行状态前，请勾选确认计入独立运行次数。',
    })
  }

  const reasonValidation = validateAuditReason(options?.reason ?? '', false)
  if (!reasonValidation.ok) {
    issues.push({
      field: 'reason',
      code: reasonValidation.code,
      message: reasonValidation.message,
    })
  }

  if (issues.length > 0 || !parsedOccurred.ok || !reasonValidation.ok) {
    return { ok: false, issues }
  }

  const changes: PatchRecord['changes'] = {}
  const changedFields: string[] = []

  if (draft.body !== compareBase.body) {
    changes.body = draft.body
    changedFields.push('body')
  }

  const sectionChanges: RecordSections = {}
  let hasSectionChange = false
  for (const key of SECTION_KEYS) {
    const baseVal = compareBase.sections[key] ?? ''
    const nextVal = draft.sections[key]
    if (nextVal !== baseVal) {
      sectionChanges[key] = nextVal
      hasSectionChange = true
      changedFields.push(`section:${key}`)
    }
  }
  if (hasSectionChange) {
    changes.sections = sectionChanges
  }

  if (executionChanged) {
    changes.execution = draft.execution
    changedFields.push('execution')
    if (requiresConfirm && draft.confirmExecution) {
      changes.confirmExecution = true
    }
  }

  if (!areOccurredEqual(compareBase.occurred, parsedOccurred.occurred)) {
    changes.occurred = parsedOccurred.occurred
    changedFields.push('occurred')
  }

  const baselineFiling = compareBase.filing ?? record.filing
  if (draft.filing !== baselineFiling) {
    changes.filing = draft.filing
    changedFields.push('filing')
  }

  if (changedFields.length === 0) {
    return { ok: true, patch: null, changedFields }
  }

  const patch: PatchRecord = {
    baseVersion,
    ...(reasonValidation.value !== undefined ? { reason: reasonValidation.value } : {}),
    changes,
  }

  return { ok: true, patch, changedFields }
}

export function buildAppendEventPatch(
  baseVersion: number,
  eventDraft: AppendEventDraft,
  availableRefs: readonly SourceRef[],
):
  | { ok: true; patch: PatchRecord }
  | { ok: false; issues: readonly DetailValidationIssue[] } {
  const issues: DetailValidationIssue[] = []

  if (!isValidPositiveVersion(baseVersion)) {
    issues.push({
      field: 'general',
      code: 'INVALID_BASE_VERSION',
      message: '当前记录版本号无效，无法追加事件。',
    })
  }

  if (findForbiddenUnicode(eventDraft.body) !== null) {
    issues.push({
      field: 'eventBody',
      code: 'FORBIDDEN_UNICODE',
      message: '事件内容包含不可存储的空字符或孤立代理字符，请删除后再提交。',
    })
  } else if (eventDraft.body.trim().length === 0) {
    issues.push({
      field: 'eventBody',
      code: 'EVENT_BODY_REQUIRED',
      message: '请填写追加事件的说明或回传内容。',
    })
  }

  const parsedOccurred = draftToOccurred(eventDraft.occurred)
  if (!parsedOccurred.ok) {
    issues.push({
      field: 'eventOccurred',
      code: parsedOccurred.code,
      message: parsedOccurred.message,
    })
  }

  const reasonValidation = validateAuditReason(eventDraft.reason, false)
  if (!reasonValidation.ok) {
    issues.push({
      field: 'eventReason',
      code: reasonValidation.code,
      message: reasonValidation.message,
    })
  }

  if (issues.length > 0 || !parsedOccurred.ok || !reasonValidation.ok) {
    return { ok: false, issues }
  }

  const selectedSet = new Set(eventDraft.selectedSourceKeys)
  const chosenRefs = dedupeSourceRefs(
    availableRefs.filter((ref) => selectedSet.has(sourceRefKey(ref))),
  )

  const patch: PatchRecord = {
    baseVersion,
    ...(reasonValidation.value !== undefined ? { reason: reasonValidation.value } : {}),
    changes: {
      event: {
        kind: eventDraft.kind,
        occurred: parsedOccurred.occurred,
        body: eventDraft.body,
        ...(chosenRefs.length > 0 ? { sourceRefs: chosenRefs } : {}),
      },
    },
  }

  return { ok: true, patch }
}

export function buildCreateRecordFromDraft(
  record: RecordDetail,
  draft: RecordDetailDraft,
):
  | { ok: true; payload: CreateRecord }
  | { ok: false; issues: readonly DetailValidationIssue[] } {
  const issues: DetailValidationIssue[] = []

  if (findForbiddenUnicode(draft.body) !== null) {
    issues.push({
      field: 'body',
      code: 'FORBIDDEN_UNICODE',
      message: '自由正文包含不可存储的空字符或孤立代理字符，请移除后再另存为新记录。',
    })
  }

  const nonEmptySections: RecordSections = {}
  for (const key of SECTION_KEYS) {
    const val = draft.sections[key]
    if (findForbiddenUnicode(val) !== null) {
      issues.push({
        field: `section:${key}`,
        code: 'FORBIDDEN_UNICODE',
        message: `模块「${formatSectionLabel(key)}」包含不可存储的空字符或孤立代理字符。`,
      })
    } else if (val.length > 0) {
      nonEmptySections[key] = val
    }
  }

  const parsedOccurred = draftToOccurred(draft.occurred)
  if (!parsedOccurred.ok) {
    issues.push({
      field: 'occurred',
      code: parsedOccurred.code,
      message: parsedOccurred.message,
    })
  }

  const executionForNew: Execution = isRunnableKind(record.kind) ? draft.execution : 'draft'
  const isNewCountedRun = isRunnableKind(record.kind) && isCountedExecution(executionForNew)
  const originalAlreadyCountedRun =
    isRunnableKind(record.kind) && isCountedExecution(record.execution)

  if (isNewCountedRun && draft.confirmExecution !== true && !originalAlreadyCountedRun) {
    issues.push({
      field: 'confirmExecution',
      code: 'CONFIRM_EXECUTION_REQUIRED',
      message: '另存为已进入实际执行的新记录前，请先勾选确认计入独立运行次数。',
    })
  }

  if (
    !Array.isArray(record.sourceRefs) ||
    !record.sourceRefs.every((ref) => isValidSourceRef(ref))
  ) {
    issues.push({
      field: 'general',
      code: 'INVALID_SOURCE_REF',
      message: '记录关联的原件引用标识、版本号或定位信息无效，无法另存为新记录。',
    })
  }

  if (!Array.isArray(record.relatedIds) || !record.relatedIds.every((id) => isValidUuidV4(id))) {
    issues.push({
      field: 'general',
      code: 'INVALID_RELATED_ID',
      message: '记录关联的记录标识格式无效，无法另存为新记录。',
    })
  }

  if (issues.length > 0 || !parsedOccurred.ok) {
    return { ok: false, issues }
  }

  const uniqueRelatedIds = Array.from(new Set(record.relatedIds))
  const uniqueSourceRefs = dedupeSourceRefs(record.sourceRefs)

  const payload: CreateRecord = {
    kind: record.kind,
    body: draft.body,
    sections: nonEmptySections,
    occurred: parsedOccurred.occurred,
    execution: executionForNew,
    filing: draft.filing,
    sourceRefs: uniqueSourceRefs,
    relatedIds: uniqueRelatedIds,
    ...(isNewCountedRun ? { confirmExecution: true } : {}),
  }

  return { ok: true, payload }
}

export function buildRestorePayload(
  baseVersion: number,
  reason: string,
):
  | { ok: true; payload: RestoreRecordPayload }
  | { ok: false; message: string } {
  if (!isValidPositiveVersion(baseVersion)) {
    return { ok: false, message: '当前记录版本号无效，请刷新后再尝试恢复。' }
  }
  const checkedReason = validateAuditReason(reason, true)
  if (!checkedReason.ok || checkedReason.value === undefined) {
    return {
      ok: false,
      message: checkedReason.ok ? '请填写恢复原因。' : checkedReason.message,
    }
  }
  return {
    ok: true,
    payload: {
      baseVersion,
      reason: checkedReason.value,
    },
  }
}

export function isValidConflictSnapshot(value: unknown): value is VersionConflictSnapshot {
  if (!isPlainObject(value)) return false
  const obj = value

  if (typeof obj.body !== 'string' || findForbiddenUnicode(obj.body) !== null) return false
  if (typeof obj.execution !== 'string' || !VALID_EXECUTIONS.has(obj.execution)) return false
  if (!isValidOccurred(obj.occurred)) return false
  if (obj.filing !== undefined && (typeof obj.filing !== 'string' || !VALID_FILINGS.has(obj.filing))) {
    return false
  }
  if (!isPlainObject(obj.sections)) {
    return false
  }
  for (const [k, v] of Object.entries(obj.sections)) {
    if (!VALID_SECTION_KEY_SET.has(k)) return false
    if (v !== undefined && (typeof v !== 'string' || findForbiddenUnicode(v) !== null)) {
      return false
    }
  }
  if (obj.sourceRefs !== undefined) {
    if (!Array.isArray(obj.sourceRefs) || !obj.sourceRefs.every((item) => isValidSourceRef(item))) {
      return false
    }
  }
  if (obj.relatedIds !== undefined) {
    if (!Array.isArray(obj.relatedIds) || !obj.relatedIds.every((item) => isValidUuidV4(item))) {
      return false
    }
  }
  if (
    obj.modifiedAt !== undefined &&
    (typeof obj.modifiedAt !== 'string' || findForbiddenUnicode(obj.modifiedAt) !== null)
  ) {
    return false
  }
  if (
    obj.authorLabel !== undefined &&
    (typeof obj.authorLabel !== 'string' || findForbiddenUnicode(obj.authorLabel) !== null)
  ) {
    return false
  }
  return true
}

export type InspectedVersionConflict =
  | {
      valid: true
      targetId: string
      baseVersion: number
      currentVersion: number
      base: VersionConflictSnapshot | null
      current: VersionConflictSnapshot
      actions: readonly VersionConflictAction[]
    }
  | {
      valid: false
      targetId: string
      baseVersion: number | null
      message: string
    }

const DEFAULT_CONFLICT_ACTIONS: readonly VersionConflictAction[] = [
  'adopt_server',
  'keep_local',
  'merge_fields',
  'save_as_new',
]

function normalizeConflictActions(raw: unknown): readonly VersionConflictAction[] {
  if (!Array.isArray(raw) || raw.length === 0) return DEFAULT_CONFLICT_ACTIONS
  const allowed = new Set<VersionConflictAction>()
  for (const item of raw) {
    if (
      item === 'adopt_server' ||
      item === 'keep_local' ||
      item === 'merge_fields' ||
      item === 'save_as_new'
    ) {
      allowed.add(item)
    } else if (item === 'compare' || item === 'reload') {
      allowed.add('adopt_server')
    } else if (item === 'merge') {
      allowed.add('merge_fields')
      allowed.add('keep_local')
    } else if (item === 'save-as') {
      allowed.add('save_as_new')
    }
  }
  return allowed.size > 0 ? Array.from(allowed) : DEFAULT_CONFLICT_ACTIONS
}

export function inspectVersionConflict(
  conflict: VersionConflictState | null | undefined,
): InspectedVersionConflict | null {
  if (!conflict) return null

  const targetId = typeof conflict.targetId === 'string' ? conflict.targetId : ''
  const validBaseVersion = isValidPositiveVersion(conflict.baseVersion)
    ? conflict.baseVersion
    : null
  const validCurrentVersion =
    validBaseVersion !== null &&
    isValidPositiveVersion(conflict.currentVersion) &&
    conflict.currentVersion >= validBaseVersion
      ? conflict.currentVersion
      : null

  if (validBaseVersion === null || validCurrentVersion === null || !isValidConflictSnapshot(conflict.current)) {
    return {
      valid: false,
      targetId,
      baseVersion: validBaseVersion,
      message:
        '服务器返回的版本冲突信息不完整（缺少有效的最新版本号或服务器最新版快照），系统不会猜测或伪造版本号；您的全部本机修改已完整保留，请重新载入最新记录或另存为新记录。',
    }
  }

  return {
    valid: true,
    targetId,
    baseVersion: validBaseVersion,
    currentVersion: validCurrentVersion,
    base: isValidConflictSnapshot(conflict.base) ? conflict.base : null,
    current: conflict.current,
    actions: normalizeConflictActions(conflict.actions),
  }
}

export function extractAllowlistedErrorCode(error: unknown): DetailErrorCode | null {
  const check = (value: unknown): DetailErrorCode | null => {
    if (typeof value !== 'string' || !SAFE_ERROR_CODE_RE.test(value)) return null
    if (Object.prototype.hasOwnProperty.call(DETAIL_ERROR_MESSAGES, value)) {
      return value as DetailErrorCode
    }
    return null
  }

  if (error !== null && typeof error === 'object') {
    const candidate = error as { code?: unknown; error?: unknown }
    const direct = check(candidate.code)
    if (direct !== null) return direct
    if (candidate.error !== null && typeof candidate.error === 'object') {
      const nested = check((candidate.error as { code?: unknown }).code)
      if (nested !== null) return nested
    }
  }

  if (error instanceof Error) {
    return check(error.message)
  }

  return null
}

export function mapDetailError(
  error: unknown,
  context: DetailErrorContext,
): { code: string; message: string } {
  const code = extractAllowlistedErrorCode(error)
  if (code !== null) {
    return { code, message: DETAIL_ERROR_MESSAGES[code] }
  }
  return { code: 'UNKNOWN_ERROR', message: FALLBACK_ERROR_BY_CONTEXT[context] }
}

export function extractVersionConflictFromError(
  error: unknown,
  fallbackTargetId: string,
  fallbackBaseVersion: number,
): VersionConflictState | null {
  if (extractAllowlistedErrorCode(error) !== 'VERSION_CONFLICT') return null

  if (!error || typeof error !== 'object') {
    return {
      targetId: fallbackTargetId,
      baseVersion: fallbackBaseVersion,
      currentVersion: null,
      base: null,
      current: null,
    }
  }

  const raw = error as {
    details?: unknown
    error?: { details?: unknown } | undefined
    targetId?: unknown
    baseVersion?: unknown
    currentVersion?: unknown
    base?: unknown
    current?: unknown
    actions?: unknown
  }

  const detailsObj =
    raw.details && typeof raw.details === 'object' && !Array.isArray(raw.details)
      ? (raw.details as Record<string, unknown>)
      : raw.error &&
          typeof raw.error === 'object' &&
          raw.error.details &&
          typeof raw.error.details === 'object' &&
          !Array.isArray(raw.error.details)
        ? (raw.error.details as Record<string, unknown>)
        : (raw as Record<string, unknown>)

  if (detailsObj.targetId !== undefined) {
    if (typeof detailsObj.targetId !== 'string' || detailsObj.targetId !== fallbackTargetId) {
      return {
        targetId: fallbackTargetId,
        baseVersion: fallbackBaseVersion,
        currentVersion: null,
        base: null,
        current: null,
        actions: DEFAULT_CONFLICT_ACTIONS,
      }
    }
  }

  const targetId = fallbackTargetId
  const baseVersion = isValidPositiveVersion(detailsObj.baseVersion)
    ? detailsObj.baseVersion
    : fallbackBaseVersion

  // NEVER fabricate baseVersion + 1 if currentVersion is absent or invalid!
  const currentVersion =
    isValidPositiveVersion(detailsObj.currentVersion) && detailsObj.currentVersion >= baseVersion
      ? detailsObj.currentVersion
      : null

  const base = isValidConflictSnapshot(detailsObj.base) ? detailsObj.base : null
  const current = isValidConflictSnapshot(detailsObj.current) ? detailsObj.current : null
  const actions = normalizeConflictActions(detailsObj.actions)

  return {
    targetId,
    baseVersion,
    currentVersion,
    base,
    current,
    actions,
  }
}

function formatTextDisplay(value: string): string {
  return value.length === 0 ? '（空）' : value
}

export function computeThreeWayDiff(
  base: VersionConflictSnapshot | null,
  localDraft: RecordDetailDraft,
  current: VersionConflictSnapshot,
): readonly VersionConflictDiffItem[] {
  const diffs: VersionConflictDiffItem[] = []

  const pushDiff = (item: {
    key: VersionConflictDiffItem['key']
    label: string
    isText: boolean
    baseValue: string
    localValue: string
    currentValue: string
    baseDisplay: string
    localDisplay: string
    currentDisplay: string
  }) => {
    const localDiffersFromCurrent = item.localValue !== item.currentValue
    const localChangedFromBase = base !== null ? item.localValue !== item.baseValue : localDiffersFromCurrent
    const currentChangedFromBase = base !== null ? item.currentValue !== item.baseValue : localDiffersFromCurrent

    if (localDiffersFromCurrent || localChangedFromBase || currentChangedFromBase) {
      diffs.push({
        ...item,
        localChangedFromBase,
        currentChangedFromBase,
        localDiffersFromCurrent,
      })
    }
  }

  pushDiff({
    key: 'body',
    label: '自由正文',
    isText: true,
    baseValue: base?.body ?? '',
    localValue: localDraft.body,
    currentValue: current.body,
    baseDisplay: base ? formatTextDisplay(base.body) : '（未提供基线快照）',
    localDisplay: formatTextDisplay(localDraft.body),
    currentDisplay: formatTextDisplay(current.body),
  })

  for (const key of SECTION_KEYS) {
    const baseVal = base?.sections[key] ?? ''
    const localVal = localDraft.sections[key]
    const currentVal = current.sections[key] ?? ''
    pushDiff({
      key: `section:${key}`,
      label: `模块：${formatSectionLabel(key)}`,
      isText: true,
      baseValue: baseVal,
      localValue: localVal,
      currentValue: currentVal,
      baseDisplay: base ? formatTextDisplay(baseVal) : '（未提供基线快照）',
      localDisplay: formatTextDisplay(localVal),
      currentDisplay: formatTextDisplay(currentVal),
    })
  }

  pushDiff({
    key: 'execution',
    label: '执行状态',
    isText: false,
    baseValue: base?.execution ?? '',
    localValue: localDraft.execution,
    currentValue: current.execution,
    baseDisplay: base ? formatExecution(base.execution) : '（未提供基线快照）',
    localDisplay: formatExecution(localDraft.execution),
    currentDisplay: formatExecution(current.execution),
  })

  const parsedLocalOccurred = draftToOccurred(localDraft.occurred)
  const localOccurredCanonical = parsedLocalOccurred.ok
    ? canonicalOccurredKey(parsedLocalOccurred.occurred)
    : JSON.stringify([
        'invalid',
        localDraft.occurred.precision,
        localDraft.occurred.localDate,
        localDraft.occurred.localTime,
        localDraft.occurred.zone,
      ])
  const localOccurredDisplay = parsedLocalOccurred.ok
    ? formatOccurred(parsedLocalOccurred.occurred)
    : `未完成输入（${localDraft.occurred.localDate || '未填日期'} ${localDraft.occurred.localTime}）`.trim()

  pushDiff({
    key: 'occurred',
    label: '发生日期与时间',
    isText: false,
    baseValue: base ? canonicalOccurredKey(base.occurred) : '',
    localValue: localOccurredCanonical,
    currentValue: canonicalOccurredKey(current.occurred),
    baseDisplay: base ? formatOccurred(base.occurred) : '（未提供基线快照）',
    localDisplay: localOccurredDisplay,
    currentDisplay: formatOccurred(current.occurred),
  })

  if (current.filing !== undefined) {
    const baseFiling = base?.filing
    pushDiff({
      key: 'filing',
      label: '归档状态',
      isText: false,
      baseValue: baseFiling ?? '',
      localValue: localDraft.filing,
      currentValue: current.filing,
      baseDisplay: baseFiling ? formatFiling(baseFiling) : '（未提供基线快照）',
      localDisplay: formatFiling(localDraft.filing),
      currentDisplay: formatFiling(current.filing),
    })
  }

  return diffs
}

export function buildDefaultMergeChoices(
  diffs: readonly VersionConflictDiffItem[],
): Record<string, MergeSide> {
  const choices: Record<string, MergeSide> = {}
  for (const diff of diffs) {
    if (!diff.localChangedFromBase && diff.currentChangedFromBase) {
      choices[diff.key] = 'server'
    } else {
      choices[diff.key] = 'local'
    }
  }
  return choices
}

export function buildDefaultMergePreviewTexts(
  diffs: readonly VersionConflictDiffItem[],
  choices: Readonly<Record<string, MergeSide>>,
): Record<string, string> {
  const texts: Record<string, string> = {}
  for (const diff of diffs) {
    if (!diff.isText) continue
    const side = choices[diff.key] ?? 'local'
    texts[diff.key] = side === 'server' ? diff.currentValue : diff.localValue
  }
  return texts
}

export function buildMergedDraft(
  localDraft: RecordDetailDraft,
  current: VersionConflictSnapshot,
  diffs: readonly VersionConflictDiffItem[],
  choices: Readonly<Record<string, MergeSide>>,
  customTexts: Readonly<Record<string, string>>,
): RecordDetailDraft {
  const merged: RecordDetailDraft = {
    body: current.body,
    sections: normalizeSectionsRecord(current.sections),
    execution: current.execution,
    confirmExecution: localDraft.confirmExecution,
    occurred: occurredToDraft(current.occurred),
    filing: current.filing ?? localDraft.filing,
  }

  for (const diff of diffs) {
    const side = choices[diff.key] ?? 'local'
    if (diff.key === 'body') {
      const custom = customTexts[diff.key]
      merged.body = custom !== undefined ? custom : side === 'local' ? localDraft.body : current.body
    } else if (diff.key.startsWith('section:')) {
      const sectionKey = diff.key.slice('section:'.length) as RecordSectionKey
      const custom = customTexts[diff.key]
      merged.sections[sectionKey] =
        custom !== undefined
          ? custom
          : side === 'local'
            ? localDraft.sections[sectionKey]
            : (current.sections[sectionKey] ?? '')
    } else if (diff.key === 'execution') {
      merged.execution = side === 'local' ? localDraft.execution : current.execution
    } else if (diff.key === 'occurred') {
      merged.occurred = side === 'local' ? { ...localDraft.occurred } : occurredToDraft(current.occurred)
    } else if (diff.key === 'filing') {
      merged.filing = side === 'local' ? localDraft.filing : (current.filing ?? localDraft.filing)
    }
  }

  return merged
}

export function isRecordDetailLike(value: unknown): value is RecordDetail {
  if (!isPlainObject(value)) return false
  const obj = value
  if (typeof obj.recordId !== 'string' || obj.recordId.trim().length === 0) return false
  if (!isValidPositiveVersion(obj.version)) return false
  if (typeof obj.revisionId !== 'string' || obj.revisionId.trim().length === 0) return false
  if (
    typeof obj.kind !== 'string' ||
    !Object.prototype.hasOwnProperty.call(RECORD_KIND_LABELS, obj.kind)
  ) {
    return false
  }
  if (typeof obj.body !== 'string' || findForbiddenUnicode(obj.body) !== null) return false
  if (!isPlainObject(obj.sections)) return false
  for (const [k, v] of Object.entries(obj.sections)) {
    if (!VALID_SECTION_KEY_SET.has(k)) return false
    if (v !== undefined && (typeof v !== 'string' || findForbiddenUnicode(v) !== null)) {
      return false
    }
  }
  if (!isValidOccurred(obj.occurred)) return false
  if (typeof obj.execution !== 'string' || !VALID_EXECUTIONS.has(obj.execution)) return false
  if (typeof obj.filing !== 'string' || !VALID_FILINGS.has(obj.filing)) return false
  if (!Array.isArray(obj.events)) return false
  if (!Array.isArray(obj.sourceRefs)) return false
  if (!Array.isArray(obj.relatedIds)) return false
  if (typeof obj.createdAt !== 'string' || typeof obj.modifiedAt !== 'string') return false
  if (
    obj.runId !== undefined &&
    (typeof obj.runId !== 'string' || obj.runId.trim().length === 0)
  ) {
    return false
  }
  return true
}

export function isRecordReceiptLike(value: unknown): value is RecordReceipt {
  if (!isPlainObject(value)) return false
  const obj = value
  if (
    'body' in obj ||
    'sections' in obj ||
    'events' in obj ||
    'occurred' in obj ||
    'sourceRefs' in obj
  ) {
    return false
  }
  return (
    typeof obj.recordId === 'string' &&
    obj.recordId.trim().length > 0 &&
    isValidPositiveVersion(obj.version) &&
    typeof obj.revisionId === 'string' &&
    obj.revisionId.trim().length > 0 &&
    (obj.runId === undefined || (typeof obj.runId === 'string' && obj.runId.trim().length > 0))
  )
}

export type MutationResultValidation =
  | { ok: true; kind: 'void' }
  | { ok: true; kind: 'detail'; value: RecordDetail }
  | { ok: true; kind: 'receipt'; value: RecordReceipt }
  | {
      ok: false
      code: 'INVALID_MUTATION_RESULT' | 'MISMATCHED_RECORD_ID' | 'UNEXPECTED_VERSION'
      message: string
    }

export function validateMutationResult(
  result: unknown,
  expectedRecordId: string,
  expectedVersion: number,
  context: 'save' | 'event' | 'restore',
): MutationResultValidation {
  if (result === undefined) {
    return { ok: true, kind: 'void' }
  }

  const label =
    context === 'event' ? '追加事件' : context === 'restore' ? '恢复历史版本' : '保存'
  const preservedHint =
    context === 'event'
      ? '事件输入已保留'
      : context === 'restore'
        ? '当前记录内容未改动'
        : '本机未保存修改已保留'

  if (isRecordDetailLike(result)) {
    if (result.recordId !== expectedRecordId) {
      return {
        ok: false,
        code: 'MISMATCHED_RECORD_ID',
        message: `${label}响应对应的记录标识与当前记录不一致，${preservedHint}，请核对后重试。`,
      }
    }
    if (result.version !== expectedVersion) {
      return {
        ok: false,
        code: 'UNEXPECTED_VERSION',
        message: `${label}响应版本号与预期版本（v${expectedVersion}）不一致，${preservedHint}，请刷新核对后重试。`,
      }
    }
    return { ok: true, kind: 'detail', value: result }
  }

  if (isRecordReceiptLike(result)) {
    if (result.recordId !== expectedRecordId) {
      return {
        ok: false,
        code: 'MISMATCHED_RECORD_ID',
        message: `${label}回执对应的记录标识与当前记录不一致，${preservedHint}，请核对后重试。`,
      }
    }
    if (result.version !== expectedVersion) {
      return {
        ok: false,
        code: 'UNEXPECTED_VERSION',
        message: `${label}回执版本号与预期版本（v${expectedVersion}）不一致，${preservedHint}，请刷新核对后重试。`,
      }
    }
    return { ok: true, kind: 'receipt', value: result }
  }

  return {
    ok: false,
    code: 'INVALID_MUTATION_RESULT',
    message: `${label}返回结果格式不完整，${preservedHint}，请刷新核对后重试。`,
  }
}

function canonicalizeUnknown(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '-0'
    if (!Number.isFinite(value)) return String(value)
    return value
  }
  if (typeof value === 'bigint') return `bigint:${value.toString()}`
  if (typeof value !== 'object') return `[${typeof value}]`
  if (seen.has(value)) return '[circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalizeUnknown(item, seen))
    }
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    const out: Record<string, unknown> = {}
    for (const key of keys) {
      const propVal = record[key]
      if (propVal !== undefined) {
        out[key] = canonicalizeUnknown(propVal, seen)
      }
    }
    return out
  } finally {
    seen.delete(value)
  }
}

export function buildVersionConflictSignature(
  conflict: VersionConflictState | null | undefined,
): string | null {
  if (!conflict) return null
  return JSON.stringify({
    targetId: canonicalizeUnknown(conflict.targetId),
    baseVersion: canonicalizeUnknown(conflict.baseVersion),
    currentVersion: canonicalizeUnknown(conflict.currentVersion ?? null),
    base: canonicalizeUnknown(conflict.base ?? null),
    current: canonicalizeUnknown(conflict.current ?? null),
    actions: [...normalizeConflictActions(conflict.actions)].sort(),
  })
}

export function areRecordDraftsEqual(a: RecordDetailDraft, b: RecordDetailDraft): boolean {
  if (a.body !== b.body) return false
  if (a.execution !== b.execution) return false
  if (a.filing !== b.filing) return false
  if (a.occurred.precision !== b.occurred.precision) return false
  if (a.occurred.localDate !== b.occurred.localDate) return false
  if (a.occurred.localTime !== b.occurred.localTime) return false
  if (a.occurred.zone !== b.occurred.zone) return false
  for (const key of SECTION_KEYS) {
    if (a.sections[key] !== b.sections[key]) return false
  }
  return true
}
